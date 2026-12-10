<?php

declare(strict_types=1);

namespace Drupal\Tests\trashbin\ExistingSite;

use Drupal\Core\Entity\EntityStorageInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Path\PathValidatorInterface;
use Drupal\pathauto\PathautoState;
use Drupal\redirect\Entity\Redirect;
use Drupal\trashbin\Drush\Commands\TrashbinCommands;
use Drupal\trashbin\TrashbinPurgeCandidateQuery;
use Drupal\trashbin\TrashbinPurgeRedirectGuard;
use Drupal\trashbin\TrashbinPurgeRedirects;
use Drush\Config\DrushConfig;
use Drush\Log\DrushLoggerManager;
use MassGov\Dtt\MassExistingSiteBase;
use Psr\Log\NullLogger;
use Robo\Config\Config as RoboConfig;
use weitzman\DrupalTestTraits\Entity\MediaCreationTrait;

/**
 * Existing-site coverage for the trashbin:purge command flow.
 *
 * These tests invoke the real purge against the shared live DB, so their
 * isolation is defended twice: setUp() sweeps epoch-stamped leftovers from
 * interrupted prior runs, and every destructive call is preceded by a loud
 * precondition assertion that the fixtures — and only the fixtures — occupy
 * the max-N candidate window.
 *
 * @coversDefaultClass \Drupal\trashbin\Drush\Commands\TrashbinCommands
 *
 * @group trashbin
 */
class TrashbinCommandsTest extends MassExistingSiteBase {

  use MediaCreationTrait;
  use TrashbinFixturesTrait;

  /**
   * The cutoff the command derives from --days-ago=180.
   */
  private int $cutoff180;

  protected function setUp(): void {
    parent::setUp();
    $this->cutoff180 = time() - 180 * 86400;
    $this->sweepEpochFixtures();
  }

  /**
   * Purge deletes the oldest trashed fixtures and spares recent trash.
   */
  public function testPurgeDeletesOldestTrashedFixtures() {
    $storage = \Drupal::entityTypeManager()->getStorage('node');

    $nids = [
      $this->createTrashedOrgPageWithActivity(10000),
      $this->createTrashedOrgPageWithActivity(20000),
      $this->createTrashedOrgPageWithActivity(30000),
    ];
    // Control: trashed just now, far newer than the 180-day cutoff.
    $controlNid = $this->createTrashedOrgPage();

    $this->assertWindowContains('node', 3, $nids);

    $command = $this->createCommand();
    $command->purge('node', ['max' => 3, 'days-ago' => 180]);

    $storage->resetCache(array_merge($nids, [$controlNid]));
    foreach ($nids as $nid) {
      $this->assertNull($storage->load($nid), "Fixture $nid must be deleted.");
    }
    $this->assertNotNull($storage->load($controlNid), 'Recently trashed control node must survive.');
  }

  /**
   * Simulate mode must not delete anything.
   */
  public function testSimulateDoesNotDelete() {
    $storage = \Drupal::entityTypeManager()->getStorage('node');
    $nid = $this->createTrashedOrgPageWithActivity(10000);

    $this->assertWindowContains('node', 1, [$nid]);

    $command = $this->createCommand(simulate: TRUE);
    $command->purge('node', ['max' => 1, 'days-ago' => 180]);

    $storage->resetCache([$nid]);
    $this->assertNotNull($storage->load($nid), 'Simulate must leave the fixture intact.');
  }

  /**
   * Pathauto's old public alias redirect survives purging its original node.
   */
  public function testPurgePreservesAutomaticPublicAliasRedirect(): void {
    $node = $this->createNode([
      'type' => 'org_page',
      'title' => 'Trashbin Pathauto fixture ' . $this->randomMachineName(),
      'moderation_state' => 'published',
      'path' => ['pathauto' => PathautoState::CREATE],
    ]);
    $nid = (int) $node->id();
    $base = '/node/' . $nid;
    $alias_manager = \Drupal::service('path_alias.manager');
    $public = $alias_manager->getAliasByPath($base, 'en');
    $this->assertNotSame($base, $public, 'Pathauto must generate the published alias.');

    $node->set('moderation_state', 'trash');
    $node->save();
    $this->assertSame($public . '---unpublished', $alias_manager->getAliasByPath($base, 'en'));
    $redirect_storage = \Drupal::entityTypeManager()->getStorage('redirect');
    $redirects = $redirect_storage->loadByProperties(['redirect_source__path' => ltrim($public, '/')]);
    $this->assertCount(1, $redirects, 'Trashing must create the automatic old-alias redirect.');
    $redirect = reset($redirects);
    $this->markEntityForCleanup($redirect);
    $this->assertSame('internal:' . $base, $redirect->getRedirect()['uri']);
    $original = $redirect->toArray();
    $this->forceNodeActivity($nid, (int) $node->getRevisionId(), 10000);
    $this->assertWindowContains('node', 1, [$nid]);

    $this->createCommand(simulate: TRUE)->purge('node', ['max' => 1, 'days-ago' => 180]);
    $node_storage = \Drupal::entityTypeManager()->getStorage('node');
    $node_storage->resetCache([$nid]);
    $redirect_storage->resetCache([$redirect->id()]);
    $this->assertNotNull($node_storage->load($nid));
    $this->assertSame($original, $redirect_storage->load($redirect->id())->toArray());

    $this->createCommand()->purge('node', ['max' => 1, 'days-ago' => 180]);
    $node_storage->resetCache([$nid]);
    $redirect_storage->resetCache([$redirect->id()]);
    $this->assertNull($node_storage->load($nid), 'An automatic self-reference must not block permanent deletion.');
    $saved = $redirect_storage->load($redirect->id());
    $this->assertNotNull($saved, 'The automatic public-path redirect must survive deletion hooks.');
    $this->assertSame($original, $saved->toArray(), 'Preserve the original redirect identity and fields.');
    $this->assertEmpty(\Drupal::entityTypeManager()->getStorage('path_alias')->loadByProperties(['path' => $base]));
    $this->assertCount(1, $redirect_storage->loadByProperties([
      'redirect_source__path' => [ltrim($public, '/'), ltrim($public . '---unpublished', '/'), ltrim($base, '/')],
    ]), 'The automatic record must not create additional redirects back to the deleted node.');
  }

  /**
   * Simulation plans redirect transfer; only a real purge saves it.
   */
  public function testRedirectTransferRunsOnlyForPermanentPurge(): void {
    $nid = $this->createTrashedOrgPageWithActivity(10000);
    $target = $this->createNode([
      'type' => 'org_page',
      'title' => $this->randomMachineName(),
      'moderation_state' => 'published',
    ]);
    $outgoing = Redirect::create([
      'redirect_source' => ['path' => 'node/' . $nid],
      'redirect_redirect' => ['uri' => 'internal:/node/' . $target->id()],
      'language' => 'en',
      'status_code' => 301,
    ]);
    $outgoing->save();
    $this->markEntityForCleanup($outgoing);
    $incoming = Redirect::create([
      'redirect_source' => ['path' => 'trashbin-command-' . $this->randomMachineName()],
      'redirect_redirect' => ['uri' => 'entity:node/' . $nid],
      'language' => 'en',
      'status_code' => 302,
    ]);
    $incoming->save();
    $this->markEntityForCleanup($incoming);
    $this->assertWindowContains('node', 1, [$nid]);

    $this->createCommand(simulate: TRUE)->purge('node', ['max' => 1, 'days-ago' => 180]);
    $storage = \Drupal::entityTypeManager()->getStorage('redirect');
    $storage->resetCache();
    $this->assertSame('entity:node/' . $nid, $storage->load($incoming->id())->getRedirect()['uri']);
    $this->assertNotNull(\Drupal::entityTypeManager()->getStorage('node')->load($nid));

    $this->createCommand()->purge('node', ['max' => 1, 'days-ago' => 180]);
    $storage->resetCache();
    $this->assertSame('internal:/node/' . $target->id(), $storage->load($incoming->id())->getRedirect()['uri']);
    $this->assertNull(\Drupal::entityTypeManager()->getStorage('node')->load($nid));
  }

  /**
   * An unresolved redirect skips its node and the purge continues the batch.
   */
  public function testUnresolvedRedirectSkipsOnlyItsNode(): void {
    $blocked = $this->createTrashedOrgPageWithActivity(10000);
    $healthy = $this->createTrashedOrgPageWithActivity(20000);
    $incoming = Redirect::create([
      'redirect_source' => ['path' => 'trashbin-blocked-' . $this->randomMachineName()],
      'redirect_redirect' => ['uri' => 'internal:/node/' . $blocked],
      'language' => 'en',
      'status_code' => 301,
    ]);
    $incoming->save();
    $this->markEntityForCleanup($incoming);
    $redirect_storage = \Drupal::entityTypeManager()->getStorage('redirect');
    $redirect_storage->resetCache([$incoming->id()]);
    $original = $redirect_storage->load($incoming->id())->toArray();
    $this->assertWindowContains('node', 2, [$blocked, $healthy]);
    $this->createCommand(simulate: TRUE)->purge('node', ['max' => 2, 'days-ago' => 180]);
    $storage = \Drupal::entityTypeManager()->getStorage('node');
    $storage->resetCache([$blocked, $healthy]);
    $this->assertNotNull($storage->load($blocked));
    $this->assertNotNull($storage->load($healthy));
    $redirect_storage->resetCache([$incoming->id()]);
    $this->assertSame($original, $redirect_storage->load($incoming->id())->toArray());

    $this->createCommand()->purge('node', ['max' => 2, 'days-ago' => 180]);
    $storage->resetCache([$blocked, $healthy]);
    $this->assertNotNull($storage->load($blocked));
    $this->assertNull($storage->load($healthy));
    $redirect_storage->resetCache([$incoming->id()]);
    $saved = $redirect_storage->load($incoming->id());
    $this->assertNotNull($saved);
    $this->assertSame($original, $saved->toArray());
  }

  /**
   * Republishing during redirect planning makes the candidate ineligible.
   */
  public function testRepublishDuringRedirectPlanningBlocksDeletion(): void {
    $nid = $this->createTrashedOrgPageWithActivity(10000);
    $storage = \Drupal::entityTypeManager()->getStorage('node');
    $old_revision = $storage->loadUnchanged($nid)->getRevisionId();
    $target = $this->createNode([
      'type' => 'org_page',
      'title' => $this->randomMachineName(),
      'moderation_state' => 'published',
    ]);
    $target_path = '/node/' . $target->id();
    $replacement = Redirect::create([
      'redirect_source' => ['path' => 'node/' . $nid],
      'redirect_redirect' => ['uri' => 'internal:' . $target_path],
      'language' => 'en',
      'status_code' => 301,
    ]);
    $replacement->save();
    $this->markEntityForCleanup($replacement);
    $incoming = Redirect::create([
      'redirect_source' => ['path' => 'trashbin-republished-' . $this->randomMachineName()],
      'redirect_redirect' => ['uri' => 'entity:node/' . $nid],
      'language' => 'en',
      'status_code' => 301,
    ]);
    $incoming->save();
    $this->markEntityForCleanup($incoming);
    $redirect_storage = \Drupal::entityTypeManager()->getStorage('redirect');
    $original = $redirect_storage->loadUnchanged($incoming->id())->toArray();

    $published_revision = NULL;
    $path_validator = \Drupal::service('path.validator');
    $validator = $this->createMock(PathValidatorInterface::class);
    $validator->method('getUrlIfValidWithoutAccessCheck')
      ->willReturnCallback(function ($path) use ($path_validator, $target_path, $nid, $storage, &$published_revision) {
        if ($path === $target_path && $published_revision === NULL) {
          $node = $storage->loadUnchanged($nid);
          $node->set('moderation_state', 'published');
          $node->save();
          $published_revision = $node->getRevisionId();
        }
        return $path_validator->getUrlIfValidWithoutAccessCheck($path);
      });

    $this->assertWindowContains('node', 1, [$nid]);
    $this->createCommand(path_validator: $validator)->purge('node', ['max' => 1, 'days-ago' => 180]);

    $this->assertNotNull($published_revision, 'The test must republish during planning.');
    $this->assertNotEquals($old_revision, $published_revision);
    $node = $storage->loadUnchanged($nid);
    $this->assertNotNull($node);
    $this->assertSame($published_revision, $node->getRevisionId());
    $this->assertSame('published', $node->get('moderation_state')->value);
    $this->assertSame($original, $redirect_storage->loadUnchanged($incoming->id())->toArray());
  }

  /**
   * A candidate whose entity API state is not trash is never deleted.
   *
   * Even when the SQL layer considers it eligible, the loaded entity is the
   * authority on the current moderation state.
   */
  public function testEntityApiTrashCheckBlocksDeletion() {
    $storage = \Drupal::entityTypeManager()->getStorage('node');

    $node = $this->createNode([
      'type' => 'org_page',
      'title' => 'Trashbin command draft control ' . uniqid('', TRUE),
      'field_sub_title' => $this->randomString(20),
      'moderation_state' => 'draft',
    ]);
    $nid = (int) $node->id();
    $vid = (int) $node->getRevisionId();
    $this->forceNodeActivity($nid, $vid, 10000);

    // Newest moderation record says "trash" while the entity API reports
    // "draft": the SQL candidate layer is fooled, the command must not be.
    $syntheticId = $this->insertModerationRow([
      'workflow' => 'topic_page',
      'moderation_state' => 'trash',
      'content_entity_type_id' => 'node',
      'content_entity_id' => $nid,
      'content_entity_revision_id' => $vid,
    ]);

    try {
      $service = $this->purgeCandidateQuery();
      $this->assertTrue($service->isEntityEligible('node', $nid, 50000), 'Sanity: the SQL layer must consider the node eligible.');
      $this->assertWindowContains('node', 1, [$nid]);

      $command = $this->createCommand();
      $command->purge('node', ['max' => 1, 'days-ago' => 180]);

      $storage->resetCache([$nid]);
      $this->assertNotNull($storage->load($nid), 'A draft node must never be deleted regardless of stale SQL state.');
    }
    finally {
      $this->deleteModerationRow($syntheticId);
    }
  }

  /**
   * One entity failing must not abort the batch, and the run exits non-zero.
   *
   * Three candidates: one whose load throws, one whose load returns NULL
   * (deleted concurrently), and a healthy one — the batch must survive the
   * first two and still delete the third.
   */
  public function testFailureOnOneEntityDoesNotAbortBatch() {
    $realStorage = \Drupal::entityTypeManager()->getStorage('node');

    $poisonNid = $this->createTrashedOrgPageWithActivity(9000);
    $ghostNid = $this->createTrashedOrgPageWithActivity(9250);
    $healthyNid = $this->createTrashedOrgPageWithActivity(9500);
    $this->assertWindowContains('node', 3, [$poisonNid, $ghostNid, $healthyNid]);

    $storageMock = $this->createMock(EntityStorageInterface::class);
    $storageMock->method('load')->willReturnCallback(function ($id) use ($poisonNid, $ghostNid, $realStorage) {
      if ((int) $id === $poisonNid) {
        throw new \RuntimeException('Simulated corrupted entity.');
      }
      if ((int) $id === $ghostNid) {
        return NULL;
      }
      return $realStorage->load($id);
    });
    $storageMock->method('resetCache');

    $etm = $this->createMock(EntityTypeManagerInterface::class);
    $etm->method('getStorage')->with('node')->willReturn($storageMock);

    $command = $this->createCommand(etm: $etm);

    try {
      $command->purge('node', ['max' => 3, 'days-ago' => 180]);
      $this->fail('A failed entity must make the run exit non-zero via RuntimeException.');
    }
    catch (\RuntimeException $e) {
      $this->assertStringContainsString('Failed to purge 1', $e->getMessage());
    }

    $realStorage->resetCache([$poisonNid, $ghostNid, $healthyNid]);
    $this->assertNotNull($realStorage->load($poisonNid), 'The poison entity itself must remain untouched.');
    $this->assertNotNull($realStorage->load($ghostNid), 'A NULL load must be skipped, not treated as a failure.');
    $this->assertNull($realStorage->load($healthyNid), 'The batch must continue past failures and delete the healthy entity.');
  }

  /**
   * With more eligible candidates than --max, the oldest ones are deleted.
   */
  public function testMaxCapsTheBatchOldestFirst() {
    $storage = \Drupal::entityTypeManager()->getStorage('node');

    $nidOldest = $this->createTrashedOrgPageWithActivity(10000);
    $nidMiddle = $this->createTrashedOrgPageWithActivity(20000);
    $nidNewest = $this->createTrashedOrgPageWithActivity(30000);
    $this->assertWindowContains('node', 2, [$nidOldest, $nidMiddle]);

    $command = $this->createCommand();
    $command->purge('node', ['max' => 2, 'days-ago' => 180]);

    $storage->resetCache([$nidOldest, $nidMiddle, $nidNewest]);
    $this->assertNull($storage->load($nidOldest), 'Oldest fixture must be deleted within the cap.');
    $this->assertNull($storage->load($nidMiddle), 'Second-oldest fixture must be deleted within the cap.');
    $this->assertNotNull($storage->load($nidNewest), 'The fixture beyond --max must survive.');
  }

  /**
   * The command purges media through the media-specific revision column.
   */
  public function testMediaCommandPurge() {
    $storage = \Drupal::entityTypeManager()->getStorage('media');
    $mid = $this->createTrashedDocumentMediaWithActivity(10000);

    $this->assertWindowContains('media', 1, [$mid]);

    $command = $this->createCommand();
    $command->purge('media', ['max' => 1, 'days-ago' => 180]);

    $storage->resetCache([$mid]);
    $this->assertNull($storage->load($mid), 'The media fixture must be deleted by the command.');
  }

  /**
   * The documented --days-ago=0 delete-all mode and the cap boundary hold.
   */
  public function testDaysAgoZeroIsAccepted() {
    $nid = $this->createTrashedOrgPage();

    $command = $this->createCommand();
    $command->purge('node', ['max' => 0, 'days-ago' => 0]);
    $command->purge('node', ['max' => 0, 'days-ago' => TrashbinCommands::DAYS_AGO_MAX]);

    $storage = \Drupal::entityTypeManager()->getStorage('node');
    $storage->resetCache([$nid]);
    $this->assertNotNull($storage->load($nid), 'max=0 must delete nothing while days-ago=0 stays valid.');
  }

  /**
   * Malformed options are rejected instead of coercing to delete-all.
   */
  public function testMalformedOptionsAreRejected() {
    $command = $this->createCommand();

    foreach (['abc', '-5', '', '18O', TRUE, '426000000000000', (string) (TrashbinCommands::DAYS_AGO_MAX + 1)] as $bad) {
      try {
        $command->purge('node', ['max' => 1, 'days-ago' => $bad]);
        $this->fail(sprintf('days-ago %s must be rejected.', var_export($bad, TRUE)));
      }
      catch (\InvalidArgumentException $e) {
        $this->assertStringContainsString('--days-ago', $e->getMessage());
      }
    }

    foreach (['abc', TRUE] as $bad) {
      try {
        $command->purge('node', ['max' => $bad, 'days-ago' => 180]);
        $this->fail(sprintf('max %s must be rejected.', var_export($bad, TRUE)));
      }
      catch (\InvalidArgumentException $e) {
        $this->assertStringContainsString('--max', $e->getMessage());
      }
    }
  }

  /**
   * Asserts that the max-N candidate window holds exactly the given IDs.
   */
  private function assertWindowContains(string $entity_type, int $max, array $expected): void {
    $actual = array_map('intval', $this->purgeCandidateQuery()->getCandidateIds($entity_type, $max, $this->cutoff180));
    $this->assertSame($expected, $actual, 'Precondition failed: fixtures do not occupy the candidate window — refusing to run the destructive command against unknown rows.');
  }

  /**
   * Deletes epoch-stamped leftovers from interrupted prior runs.
   *
   * Without this sweep a leftover fixture would fill the max-N window and
   * silently turn the deletion-guard tests vacuous.
   */
  private function sweepEpochFixtures(): void {
    $map = [
      'node' => ['node_field_data', 'nid', 'title'],
      'media' => ['media_field_data', 'mid', 'name'],
    ];
    foreach ($map as $entity_type => [$table, $key, $label]) {
      $ids = \Drupal::database()->query('SELECT DISTINCT ' . $key . ' FROM {' . $table . '} WHERE changed < 100000 AND ' . $label . " LIKE 'Trashbin %'")->fetchCol();
      if ($ids) {
        $storage = \Drupal::entityTypeManager()->getStorage($entity_type);
        $storage->delete($storage->loadMultiple($ids));
      }
    }
  }

  /**
   * Builds the command the same way Drush would, with test config.
   */
  private function createCommand(bool $simulate = FALSE, ?EntityTypeManagerInterface $etm = NULL, ?PathValidatorInterface $path_validator = NULL): TrashbinCommands {
    $command = new TrashbinCommands(
      $etm ?? \Drupal::entityTypeManager(),
      \Drupal::time(),
      $this->purgeCandidateQuery(),
      $path_validator ? new TrashbinPurgeRedirects(
        \Drupal::database(),
        \Drupal::entityTypeManager(),
        \Drupal::service('path_alias.manager'),
        $path_validator,
        \Drupal::configFactory(),
        \Drupal::languageManager(),
        $this->purgeCandidateQuery(),
        \Drupal::service(TrashbinPurgeRedirectGuard::class),
      ) : \Drupal::service(TrashbinPurgeRedirects::class),
    );
    $logger = new DrushLoggerManager();
    $logger->add('test', new NullLogger());
    $command->setLogger($logger);
    $config = new DrushConfig();
    $config->set(RoboConfig::SIMULATE, $simulate);
    $command->setConfig($config);
    return $command;
  }

  private function purgeCandidateQuery(): TrashbinPurgeCandidateQuery {
    return \Drupal::service(TrashbinPurgeCandidateQuery::class);
  }

}
