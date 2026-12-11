<?php

declare(strict_types=1);

namespace Drupal\trashbin;

use Drupal\Component\Utility\UrlHelper;
use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Statement\FetchAs;
use Drupal\Core\Entity\ContentEntityInterface;
use Drupal\Core\Entity\EntityInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Language\LanguageInterface;
use Drupal\Core\Language\LanguageManagerInterface;
use Drupal\Core\Path\PathValidatorInterface;
use Drupal\Core\Url;
use Drupal\path_alias\AliasManagerInterface;
use Drupal\redirect\Entity\Redirect;
use Drupal\redirect\Exception\RedirectLoopException;
use Drupal\redirect\RedirectRepository;

/**
 * Preserves redirects only when content is permanently purged.
 *
 * Incoming redirects must stay attached to unpublished/trashed content while
 * it can be republished (DP-49254). Permanent deletion transfers working
 * redirects to surviving destinations when the affected chains can be resolved.
 */
final class TrashbinPurgeRedirects {

  public function __construct(
    private Connection $database,
    private EntityTypeManagerInterface $entityTypeManager,
    private AliasManagerInterface $aliasManager,
    private PathValidatorInterface $pathValidator,
    private ConfigFactoryInterface $configFactory,
    private LanguageManagerInterface $languageManager,
    private TrashbinPurgeCandidateQuery $purgeCandidateQuery,
    private TrashbinPurgeRedirectGuard $redirectGuard,
  ) {
  }

  /**
   * Plans redirect preservation without changing content or redirects.
   *
   * @return array{revision: string|int, paths: array, updates: array, originals: array, create: array, preserve: array, warnings: array}
   *   The content revision, affected paths, and redirect changes and checks.
   *
   * @throws \Drupal\trashbin\UnsafePurgeRedirectException
   *   If an affected redirect cannot be resolved safely.
   */
  public function prepare(ContentEntityInterface $entity): array {
    $plan = [
      'revision' => $entity->getRevisionId(),
      'paths' => [],
      'owned_aliases' => [],
      'alias_lookups' => [],
      'sources' => [],
      'updates' => [],
      'originals' => [],
      'create' => [],
      'preserve' => [],
      'warnings' => [],
    ];
    if (!in_array($entity->getEntityTypeId(), ['node', 'media'], TRUE) || !$this->entityTypeManager->hasDefinition('redirect')) {
      return $plan;
    }

    $base = '/' . $entity->getEntityTypeId() . '/' . $entity->id();
    $plan['owned_aliases'] = $this->ownedAliasSnapshot($base);
    $paths = [$base => ''];
    $public_aliases = [];
    $aliases = $this->entityTypeManager->getStorage('path_alias')->loadByProperties(['path' => $base]);
    foreach ($aliases as $alias) {
      $paths[$alias->getAlias()] = '';
      // Match MoveRedirectsForm::shortenUrl(): DP-49254 stores the replacement
      // on the public alias, without the unpublished suffix. Never claim an
      // alias which has since been assigned to different content.
      if ($entity->getEntityTypeId() === 'node') {
        $public = str_replace('---unpublished', '', $alias->getAlias());
        $owner = $this->aliasManager->getPathByAlias($public, $alias->language()->getId());
        $plan['alias_lookups'][$public][$alias->language()->getId()] = $owner;
        if ($owner === $public || $owner === $base) {
          $paths[$public] = '';
          if ($public !== $alias->getAlias()) {
            $public_aliases[$public] = TRUE;
          }
        }
      }
    }
    if ($entity->getEntityTypeId() === 'media') {
      foreach (array_keys($paths) as $path) {
        $paths[$path . '/download'] = '/download';
      }
    }

    $plan['paths'] = $paths;
    $storage = $this->entityTypeManager->getStorage('redirect');
    $redirects = $storage->loadMultiple($this->getAffectedRedirectIds($entity, $paths));
    $automatic = [];
    foreach ($redirects as $redirect) {
      if (isset($public_aliases['/' . $redirect->getSource()['path']])
        && !$redirect->getSource()['query']
        && $redirect->getRedirect()['uri'] === 'internal:' . $base
        && empty($redirect->getRedirect()['options'])) {
        $automatic[$redirect->id()] = TRUE;
      }
    }

    // All traversal state belongs to this plan, never to the shared service.
    $context = [
      'paths' => $paths,
      'automatic' => $automatic,
      'read' => $redirects,
      'alias_lookups' => $plan['alias_lookups'],
      'sources' => [],
    ];
    $bridges = [];
    foreach ($redirects as $redirect) {
      $id = $redirect->id();
      $original = $redirect->getRedirect();
      $language = $redirect->language()->getId();
      $source = '/' . $redirect->getSource()['path'];
      $incoming = $this->ownedSuffix($this->localPath($original, $language, $context['alias_lookups']), $paths);
      if ($incoming === NULL && !isset($paths[$source])) {
        continue;
      }
      $allow_self = isset($automatic[$id]);
      try {
        $result = $this->resolve($original, $language, $context, [(string) $id => TRUE], (array) $redirect->getSource()['query'], $allow_self);
      }
      catch (UnsafePurgeRedirectException $e) {
        throw new UnsafePurgeRedirectException('Redirect ' . $id . ' from ' . $source . ' could not be resolved. ' . $e->getMessage(), 0, $e);
      }
      $resolved = $result['destination'];
      if ($allow_self && $resolved === $original) {
        $plan['preserve'][$id] = $redirect->toArray();
        // This record does not authorize new bridges back to the deleted node.
        continue;
      }
      if ($resolved !== $original) {
        $plan['updates'][$id] = $resolved;
      }

      // Preserve system URLs and aliases after their path_alias entities are
      // removed. Only a source with an explicit replacement authorizes these
      // bridges; unrelated subpaths are never mapped to a guessed target.
      if (isset($paths[$source]) && !$redirect->getSource()['query']) {
        foreach ($paths as $path => $suffix) {
          if ($suffix !== $paths[$source]) {
            continue;
          }
          $values = [
            'redirect_source' => ['path' => ltrim($path, '/'), 'query' => []],
            'redirect_redirect' => $resolved,
            'language' => $language,
            'status_code' => $redirect->getStatusCode(),
          ];
          $key = Redirect::generateHash(ltrim($path, '/'), [], $language);
          $bridges[$key][serialize($result['target'])] = $values;
        }
      }
    }

    foreach ($bridges as $key => $candidates) {
      $values = reset($candidates);
      $existing = $storage->loadByProperties(['redirect_source__path' => $values['redirect_source']['path']]);
      // An existing source may have language/query-specific semantics. Do not
      // add a new fallback underneath it. Its own record is handled above.
      if ($existing) {
        continue;
      }
      if (count($candidates) > 1) {
        $plan['warnings'][] = 'Conflicting replacements for /' . $values['redirect_source']['path'] . '; no URL bridge created.';
        continue;
      }
      $plan['create'][$key] = $values;
    }
    $plan['originals'] = array_map(fn($redirect) => $this->snapshot($redirect), $context['read']);
    $plan['alias_lookups'] = $context['alias_lookups'];
    $plan['sources'] = $context['sources'];
    return $plan;
  }

  /**
   * Reads all alias records removed with an entity, bypassing entity caches.
   */
  private function ownedAliasSnapshot(string $base): array {
    return $this->database->select('path_alias', 'a')->fields('a')
      ->condition('path', $base)->orderBy('id')->execute()->fetchAllAssoc('id', FetchAs::Associative);
  }

  /**
   * Finds redirects whose sources or destinations depend on the entity.
   */
  private function getAffectedRedirectIds(EntityInterface $entity, array $paths): array {
    $query = $this->entityTypeManager->getStorage('redirect')->getQuery()->accessCheck(FALSE);
    $sources = array_map(fn($path) => ltrim($path, '/'), array_keys($paths));
    $matches = $query->orConditionGroup()
      ->condition('redirect_source__path', $sources, 'IN');
    $destinations = array_map(fn($path) => 'internal:' . $path, array_keys($paths));
    $destinations[] = 'entity:' . $entity->getEntityTypeId() . '/' . $entity->id();
    foreach ($destinations as $destination) {
      $matches->condition('redirect_redirect__uri', $destination);
      foreach (['/', '?', '#'] as $suffix) {
        $matches->condition('redirect_redirect__uri', $destination . $suffix, 'STARTS_WITH');
      }
    }
    return array_values($query->condition($matches)->execute());
  }

  /**
   * Applies redirect changes and entity deletion in one database transaction.
   */
  public function delete(ContentEntityInterface $entity, array $plan, ?int $cutoff = NULL): void {
    $transaction = $this->database->startTransaction();
    $entity_storage = $this->entityTypeManager->getStorage($entity->getEntityTypeId());
    $storage = $plan['paths'] ? $this->entityTypeManager->getStorage('redirect') : NULL;
    try {
      // A save of the default revision also writes this row. Keep the lock
      // until the purge commits so a republish cannot pass the final check.
      $definition = $entity->getEntityType();
      $id_key = $definition->getKey('id');
      $locked_id = $this->database->select($definition->getBaseTable(), 'e')
        ->fields('e', [$id_key])
        ->condition($id_key, $entity->id())
        ->forUpdate()
        ->execute()
        ->fetchField();
      $current = $locked_id === FALSE ? NULL : $entity_storage->loadUnchanged($entity->id());
      if (!$current || (string) $current->getRevisionId() !== (string) $plan['revision']
        || !$current->hasField('moderation_state') || $current->get('moderation_state')->value !== 'trash'
        || ($cutoff !== NULL && !$this->purgeCandidateQuery->isEntityEligible($entity->getEntityTypeId(), $entity->id(), $cutoff))) {
        throw new StalePurgeCandidateException('The entity changed, left trash, or is too recent.');
      }
      if ($storage) {
        $affected = $this->getAffectedRedirectIds($current, $plan['paths']);
        if (array_diff($affected, array_keys($plan['originals']))) {
          throw new UnsafePurgeRedirectException('An affected redirect appeared after planning; retry this entity.');
        }
        if ($plan['originals']) {
          $this->database->select('redirect', 'r')
            ->fields('r', ['rid'])
            ->condition('rid', array_keys($plan['originals']), 'IN')
            ->forUpdate()
            ->execute()
            ->fetchCol();
        }
        $storage->resetCache(array_keys($plan['originals']));
        foreach ($plan['originals'] as $id => $original) {
          $redirect = $storage->load($id);
          if (!$redirect || $this->snapshot($redirect) !== $original) {
            throw new UnsafePurgeRedirectException('Redirect ' . $id . ' changed during purge; retry this entity.');
          }
        }
        $alias_paths = array_keys($plan['alias_lookups']);
        $alias_query = $this->database->select('path_alias', 'a')->fields('a', ['id']);
        $alias_matches = $alias_query->orConditionGroup()->condition('path', '/' . $entity->getEntityTypeId() . '/' . $entity->id());
        if ($alias_paths) {
          $alias_matches->condition('alias', $alias_paths, 'IN');
        }
        $alias_query->condition($alias_matches)->orderBy('id')->forUpdate()->execute()->fetchCol();
        $this->aliasManager->cacheClear();
        $base = '/' . $entity->getEntityTypeId() . '/' . $entity->id();
        if ($this->ownedAliasSnapshot($base) !== $plan['owned_aliases']) {
          throw new UnsafePurgeRedirectException('Entity aliases changed during purge; retry this entity.');
        }
        foreach ($plan['alias_lookups'] as $path => $languages) {
          foreach ($languages as $language => $original) {
            if ($this->aliasManager->getPathByAlias($path, $language) !== $original) {
              throw new UnsafePurgeRedirectException('Replacement alias changed during purge; retry this entity.');
            }
          }
        }
        foreach ($plan['sources'] as $source => $original_ids) {
          $ids = array_values($storage->getQuery()->accessCheck(FALSE)
            ->condition('redirect_source__path', $source)->execute());
          sort($ids);
          if ($ids !== $original_ids) {
            throw new UnsafePurgeRedirectException('Replacement redirects changed during purge; retry this entity.');
          }
        }
        foreach ($plan['updates'] as $id => $destination) {
          $redirect = $storage->load($id);
          $redirect->set('redirect_redirect', $destination);
          $redirect->save();
        }
      }
      $this->redirectGuard->delete($current, $plan['originals']);
      // Entity deletion also removes aliases. Create bridges after that
      // cleanup so an alias-related hook cannot remove them.
      foreach ($plan['create'] as $values) {
        $storage->create($values)->save();
      }
      // Redirect's entity deletion hook removes records targeting this node.
      // Restore the allowed public-alias records, including their IDs/UUIDs,
      // after all entity and alias cleanup, in the same transaction.
      foreach ($plan['preserve'] as $id => $values) {
        $storage->resetCache([$id]);
        if (!$storage->load($id)) {
          $storage->create($values)->save();
        }
      }
    }
    catch (\Throwable $e) {
      $transaction->rollBack();
      $storage?->resetCache();
      $entity_storage->resetCache([$entity->id()]);
      $this->aliasManager->cacheClear();
      throw $e;
    }
  }

  /**
   * Checks chains, rewriting only references to paths being deleted.
   *
   * @return array
   *   A destination and its validated target.
   *
   * @throws \Drupal\trashbin\UnsafePurgeRedirectException
   *   If there is no safe destination for the redirect.
   */
  private function resolve(array $destination, string $language, array &$context, array $visited, array $request_query, bool $allow_self = FALSE): array {
    $uri = $destination['uri'];
    if (preg_match('@^https?://@i', $uri)) {
      return ['destination' => $destination, 'target' => $destination];
    }
    $path = $this->localPath($destination, $language, $context['alias_lookups']);
    if ($path === NULL) {
      throw new UnsafePurgeRedirectException('Unsupported redirect destination ' . $uri . '.');
    }
    $requested_path = str_starts_with($uri, 'internal:')
      ? UrlHelper::parse(substr($uri, strlen('internal:')))['path']
      : '/' . Url::fromUri($uri)->getInternalPath();
    $candidates = [$requested_path, $path];
    $suffix = $this->ownedSuffix($path, $context['paths']);
    if ($suffix !== NULL) {
      foreach ($context['paths'] as $candidate => $candidate_suffix) {
        if ($candidate_suffix === $suffix) {
          $candidates[] = $candidate;
        }
      }
    }

    $sources = array_unique(array_map(fn($candidate) => trim($candidate, '/'), $candidates));
    $storage = $this->entityTypeManager->getStorage('redirect');
    $redirects = [];
    foreach ($sources as $source) {
      $ids = array_values($storage->getQuery()->accessCheck(FALSE)
        ->condition('redirect_source__path', $source)->execute());
      sort($ids);
      $context['sources'][$source] = $ids;
      $redirects += $storage->loadMultiple($ids);
    }
    $context['read'] += $redirects;
    // An unrestricted source can be requested in any enabled language. Check
    // each language when the surviving path has localized redirects.
    if ($suffix === NULL && $language === LanguageInterface::LANGCODE_NOT_SPECIFIED) {
      foreach ($redirects as $redirect) {
        if ($redirect->language()->getId() !== $language) {
          return $this->resolveLocalizedDestination($destination, $context, $visited, $request_query);
        }
      }
    }
    $parts = UrlHelper::parse($uri);
    $options = $destination['options'] ?? [];
    $query = ($options['query'] ?? []) + $parts['query'];
    $passthrough = (bool) $this->configFactory->get('redirect.settings')->get('passthrough_querystring');
    $next_query = $passthrough ? $query + $request_query : $query;
    $by_source = [];
    foreach ($redirects as $redirect) {
      $redirect_language = $redirect->language()->getId();
      if ($language !== LanguageInterface::LANGCODE_NOT_SPECIFIED && !in_array($redirect_language, [$language, LanguageInterface::LANGCODE_NOT_SPECIFIED], TRUE)) {
        continue;
      }
      // Automatic old-alias -> original-entity records are incoming links,
      // not evidence of an onward replacement for that same entity route.
      if ($suffix === '' && isset($context['automatic'][$redirect->id()])) {
        continue;
      }
      $source = mb_strtolower($redirect->getSource()['path']);
      $by_source[$source][$redirect_language][] = $redirect;
    }
    // Redirect's request subscriber resolves aliases before matching a source.
    // Removed paths still need their explicit replacements during planning.
    $preferred_paths = $suffix === NULL ? [$path] : [$requested_path, $path];
    $preferred = array_unique(array_map(fn($candidate) => mb_strtolower(trim($candidate, '/')), $preferred_paths));
    $onward = $this->getOnwardRedirects($by_source, $preferred, $language, $path, $suffix, $next_query, $passthrough);
    if ($suffix === NULL && $onward && $requested_path !== $path) {
      $this->assertAliasRedirectProgresses($destination, $path, $language, $next_query);
    }
    $results = [];
    foreach ($onward as $redirect) {
      if (isset($visited[$redirect->id()])) {
        throw new UnsafePurgeRedirectException('Redirect loop at ' . $redirect->getSource()['path'] . '.');
      }
      $next = $this->resolve($redirect->getRedirect(), $language, $context, $visited + [$redirect->id() => TRUE], $next_query);
      // Compare final targets without flattening the destination we save.
      // Different healthy intermediate paths can reach the same final page.
      $target = $this->transferOptions($destination, $next['target']);
      $resolved = $suffix === NULL ? $destination : $this->transferOptions($destination, $next['destination']);
      $results[serialize($target)] = ['destination' => $resolved, 'target' => $target];
    }
    if (count($results) > 1) {
      throw new UnsafePurgeRedirectException('Conflicting replacements for ' . $path . '.');
    }
    if ($results) {
      return reset($results);
    }
    if ($suffix !== NULL) {
      // This exception is allowed only for the initial automatic public-alias
      // record. Recursive calls still reject missing onward replacements.
      if ($allow_self) {
        return ['destination' => $destination, 'target' => $destination];
      }
      throw new UnsafePurgeRedirectException('No onward replacement for ' . $path . '.');
    }
    $url = $this->pathValidator->getUrlIfValidWithoutAccessCheck($path);
    if (!$url || !$url->isRouted()) {
      throw new UnsafePurgeRedirectException('Missing local replacement ' . $path . '.');
    }
    foreach (['node', 'media'] as $type) {
      $id = $url->getRouteParameters()[$type] ?? NULL;
      if ($id !== NULL) {
        $target = $this->entityTypeManager->getStorage($type)->load($id);
        if (!$target) {
          throw new UnsafePurgeRedirectException('Missing replacement ' . $path . '.');
        }
      }
    }
    // Normalize only the comparison target. The saved destination keeps its
    // surviving alias, query string, fragment, and options exactly as stored.
    $fragment = $options['fragment'] ?? $parts['fragment'];
    if ($query) {
      $options['query'] = $query;
    }
    if ($fragment !== '') {
      $options['fragment'] = $fragment;
    }
    $target = $destination;
    $target['uri'] = 'internal:/' . $url->getInternalPath();
    $target['options'] = $options;
    return ['destination' => $destination, 'target' => $target];
  }

  /**
   * Rejects a redirect subscriber normalization back to the same alias.
   */
  private function assertAliasRedirectProgresses(array $destination, string $path, string $language, array $query): void {
    // Use a fresh repository because its loop detection keeps traversal state.
    $repository = new RedirectRepository($this->entityTypeManager, $this->database, $this->configFactory);
    parse_str(UrlHelper::buildQuery($query), $request_query);
    try {
      $redirect = $repository->findMatchingRedirect($path, $request_query, $language);
    }
    catch (RedirectLoopException $e) {
      throw new UnsafePurgeRedirectException('Redirect loop at ' . $path . '.', 0, $e);
    }
    if (!$redirect) {
      return;
    }
    $request_path = UrlHelper::parse(Url::fromUri($destination['uri'], $destination['options'] ?? [])->toString())['path'];
    $normalized_path = UrlHelper::parse(Url::fromUserInput($redirect->getSourcePathWithQuery())->toString())['path'];
    if ($redirect->getSourceUrl() !== $request_path && $normalized_path === $request_path) {
      throw new UnsafePurgeRedirectException('Redirect normalization loop at ' . $request_path . '.');
    }
  }

  /**
   * Prefers applicable redirects on the exact path, then the system path.
   */
  private function getOnwardRedirects(array $by_source, array $preferred, string $language, string $path, ?string $suffix, array $query, bool $passthrough): array {
    if ($suffix === NULL) {
      // URL options may contain integers or other scalar types. Match the
      // query strings Drupal will receive on the next request.
      parse_str(UrlHelper::buildQuery($query), $request_query);
      foreach ($preferred as $source) {
        $match = $this->matchSurvivingRedirect($by_source[$source] ?? [], $source, $language, $request_query, $passthrough);
        if ($match) {
          return [$match];
        }
      }
      return [];
    }

    foreach ($preferred as $source) {
      if (isset($by_source[$source])) {
        return [$this->getOwnedPathReplacement($by_source[$source], $language, $path)];
      }
    }
    // Other addresses for the removed route are fallback replacements.
    return array_map(fn($languages) => $this->getOwnedPathReplacement($languages, $language, $path), $by_source);
  }

  /**
   * Resolves a language-neutral link through a surviving localized path.
   */
  private function resolveLocalizedDestination(array $destination, array &$context, array $visited, array $request_query): array {
    $targets = [];
    foreach ($this->languageManager->getLanguages() as $language) {
      $result = $this->resolve($destination, $language->getId(), $context, $visited, $request_query);
      if ($result['destination'] !== $destination) {
        throw new UnsafePurgeRedirectException('Language-dependent replacement for ' . $destination['uri'] . '.');
      }
      $targets[serialize($result['target'])] = $result['target'];
    }
    return ['destination' => $destination, 'target' => count($targets) === 1 ? reset($targets) : $destination];
  }

  /**
   * Matches the request using Redirect's source hashes and query fallback.
   */
  private function matchSurvivingRedirect(array $languages, string $source, string $language, array $query, bool $passthrough): ?Redirect {
    $queries = $query && $passthrough ? [$query, []] : [$query];
    foreach ($queries as $candidate_query) {
      foreach (array_unique([$language, LanguageInterface::LANGCODE_NOT_SPECIFIED]) as $langcode) {
        $hash = Redirect::generateHash($source, $candidate_query, $langcode);
        foreach ($languages[$langcode] ?? [] as $redirect) {
          if ($redirect->getHash() === $hash) {
            return $redirect;
          }
        }
      }
    }
    return NULL;
  }

  /**
   * Requires a replacement that can stand in for a removed path.
   */
  private function getOwnedPathReplacement(array $languages, string $language, string $path): Redirect {
    if ($language === LanguageInterface::LANGCODE_NOT_SPECIFIED && array_diff(array_keys($languages), [$language])) {
      throw new UnsafePurgeRedirectException('Language-dependent replacement for ' . $path . '.');
    }
    $choices = $languages[$language] ?? $languages[LanguageInterface::LANGCODE_NOT_SPECIFIED];
    foreach ($choices as $choice) {
      if ($choice->getSource()['query']) {
        throw new UnsafePurgeRedirectException('Query-dependent replacement for ' . $path . '.');
      }
    }
    return reset($choices);
  }

  /**
   * Carries request options across a path removed by this purge.
   */
  private function transferOptions(array $original, array $replacement): array {
    $parts = UrlHelper::parse($original['uri']);
    $options = $original['options'] ?? [];
    $query = ($options['query'] ?? []) + $parts['query'];
    $fragment = $options['fragment'] ?? $parts['fragment'];
    $next_parts = UrlHelper::parse($replacement['uri']);
    $next_options = $replacement['options'] ?? [];
    if ($this->configFactory->get('redirect.settings')->get('passthrough_querystring')) {
      $next_options['query'] = ($next_options['query'] ?? []) + $next_parts['query'] + $query;
    }
    else {
      unset($options['query']);
    }
    if (!isset($next_options['fragment']) && $next_parts['fragment'] === '' && $fragment !== '') {
      $next_options['fragment'] = $fragment;
    }
    $replacement['options'] = $next_options + $options;
    if (empty($replacement['options']['query'])) {
      unset($replacement['options']['query']);
    }
    return $replacement;
  }

  /**
   * Returns an unaliased local path, including media's download subpath.
   */
  private function localPath(array $destination, string $language, array &$lookups): ?string {
    $uri = $destination['uri'];
    if (str_starts_with($uri, 'entity:')) {
      return '/' . Url::fromUri($uri)->getInternalPath();
    }
    if (!str_starts_with($uri, 'internal:/') || str_starts_with($uri, 'internal://')) {
      return NULL;
    }
    $path = UrlHelper::parse(substr($uri, strlen('internal:')))['path'];
    $resolved = $this->aliasManager->getPathByAlias($path, $language);
    $lookups[$path][$language] = $resolved;
    if ($resolved === $path && str_ends_with($path, '/download')) {
      $parent = substr($path, 0, -9);
      $lookups[$parent][$language] = $this->aliasManager->getPathByAlias($parent, $language);
      $resolved = $lookups[$parent][$language] . '/download';
    }
    return $resolved;
  }

  /**
   * Identifies routes belonging to the purged entity, with a path boundary.
   */
  private function ownedSuffix(?string $path, array $paths): ?string {
    if ($path === NULL) {
      return NULL;
    }
    foreach ($paths as $owned => $suffix) {
      if ($path === $owned) {
        return $suffix;
      }
      if ($suffix === '' && str_starts_with($path, $owned . '/')) {
        return substr($path, strlen($owned));
      }
    }
    return NULL;
  }

  /**
   * Compares persisted redirect semantics without SQL scalar type differences.
   */
  private function snapshot(Redirect $redirect): array {
    return [
      'source' => [
        'path' => $redirect->getSource()['path'],
        'query' => (array) $redirect->getSource()['query'],
      ],
      'destination' => $redirect->getRedirect() + ['title' => NULL, 'options' => []],
      'language' => $redirect->language()->getId(),
      'status' => (int) $redirect->getStatusCode(),
      'uuid' => $redirect->uuid(),
    ];
  }

}
