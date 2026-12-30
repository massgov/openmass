<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Queue;

use Drupal\Core\Cache\Cache;
use Drupal\Core\Cache\CacheTagsChecksumInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\DatabaseException;
use Drupal\simple_sitemap\Queue\QueueWorker;

/**
 * Makes every pass of the sitemap generation all or nothing.
 *
 * A full build of the mass.gov sitemap takes hours, and the scheduled job that
 * runs it gets stopped on the way. The contributed worker deletes queue items
 * while their links exist only in memory, so a stopped job lost thousands of
 * links, and a later job published the sitemap without them (DP-48453).
 *
 * Here a pass writes everything through a connection of its own (see
 * \Drupal\mass_site_map\Database\SitemapConnection): the queue, the key-value
 * store with the links kept for the next pass, and the sitemap files. The pass
 * is one transaction on that connection. If the pass fails or the process is
 * stopped or killed, nothing of the pass is saved and the next job repeats it.
 *
 * Entities are loaded and caches written on the default connection, outside
 * that transaction, so a pass does not keep other requests waiting.
 */
class MassQueueWorker extends QueueWorker {

  /**
   * The connection that the pass writes through.
   */
  protected Connection $database;

  /**
   * The cache tags checksum service.
   */
  protected CacheTagsChecksumInterface $cacheTagsChecksum;

  /**
   * Whether a pass is running in this process.
   */
  protected bool $passIsOpen = FALSE;

  /**
   * IDs of the sitemaps that the running pass published.
   *
   * @var string[]
   */
  protected array $publishedSitemaps = [];

  /**
   * Sets the services that a pass needs.
   *
   * @param \Drupal\Core\Database\Connection $database
   *   The connection that the pass writes through.
   * @param \Drupal\Core\Cache\CacheTagsChecksumInterface $cache_tags_checksum
   *   The cache tags checksum service.
   */
  public function setPassServices(Connection $database, CacheTagsChecksumInterface $cache_tags_checksum): void {
    $this->database = $database;
    $this->cacheTagsChecksum = $cache_tags_checksum;
  }

  /**
   * {@inheritdoc}
   */
  public function generate(string $from = self::GENERATE_TYPE_FORM): QueueWorker {
    $this->runPass(function () use ($from) {
      parent::generate($from);
    });
    return $this;
  }

  /**
   * {@inheritdoc}
   *
   * The first pass of a build calls this inside its transaction. Drush and the
   * settings form call it on its own, and then it is a pass of its own, so a
   * killed rebuild does not leave half a queue.
   */
  public function rebuildQueue($sitemaps = []): QueueWorker {
    if ($this->passIsOpen) {
      return parent::rebuildQueue($sitemaps);
    }
    $this->runPass(function () use ($sitemaps) {
      parent::rebuildQueue($sitemaps);
    });
    return $this;
  }

  /**
   * Runs a pass in one transaction, while no other process runs one.
   *
   * @param callable $pass
   *   The work of the pass.
   */
  protected function runPass(callable $pass): void {
    // The contributed worker takes this lock too, but releases it before the
    // transaction ends.
    if (!$this->lock->acquire(static::LOCK_ID)) {
      throw new \RuntimeException('Unable to acquire a lock for sitemap generation: another process is working on the sitemap.');
    }
    // Another process can have changed the queue since the last pass of this
    // one, so forget the item counts.
    $this->resetWorker();
    $this->publishedSitemaps = [];
    $this->passIsOpen = TRUE;
    // Drupal commits its own transactions when PHP shuts down, so also after
    // Ctrl+C or a fatal error. It does not know about this one.
    $client = $this->database->getClientConnection();
    try {
      // On a deadlock MySQL rolls back the whole transaction, and the queue and
      // the key-value store of Drupal repeat only their last write. Without
      // autocommit that write is not saved at once, and the missing savepoint
      // makes the pass fail at its end.
      $client->exec('SET autocommit = 0');
      $client->beginTransaction();
      $client->exec('SAVEPOINT sitemap_pass');
      $pass();
      $this->failPassOnDatabaseError(function () use ($client) {
        $client->exec('RELEASE SAVEPOINT sitemap_pass');
      });
      $client->commit();
    }
    finally {
      $this->passIsOpen = FALSE;
      $this->closePass();
    }
    if ($this->publishedSitemaps) {
      // The contributed storage invalidated these tags before other requests
      // could see the new sitemap. Drupal ignores a second invalidation in the
      // same process unless the service is reset.
      $this->cacheTagsChecksum->reset();
      Cache::invalidateTags(Cache::buildTags('simple_sitemap', $this->publishedSitemaps));
    }
  }

  /**
   * Rolls back a pass that was not committed and releases the lock.
   */
  protected function closePass(): void {
    try {
      $client = $this->database->getClientConnection();
      $client->exec('ROLLBACK');
      $client->exec('SET autocommit = 1');
      $this->lock->releaseAll();
    }
    catch (\Throwable $e) {
      // Without the connection the database does the same on its own.
      $this->logger->m('Lost the database connection of the sitemap pass: @message', ['@message' => $e->getMessage()])->log('error');
    }
  }

  /**
   * {@inheritdoc}
   */
  protected function generateResultsFromElement($element): void {
    $this->failPassOnDatabaseError(function () use ($element) {
      parent::generateResultsFromElement($element);
    });
  }

  /**
   * {@inheritdoc}
   */
  protected function generateSitemapChunksFromResults(bool $complete = FALSE): void {
    $this->failPassOnDatabaseError(function () use ($complete) {
      parent::generateSitemapChunksFromResults($complete);
    });
  }

  /**
   * {@inheritdoc}
   */
  protected function publishCurrentSitemap(): void {
    $this->failPassOnDatabaseError(function () {
      parent::publishCurrentSitemap();
    });
    if ($this->sitemapProcessedNow !== NULL) {
      $this->publishedSitemaps[] = $this->sitemapProcessedNow->id();
    }
  }

  /**
   * Stops the pass on a database error instead of going on without the links.
   *
   * The contributed worker catches every \Exception that a queue item causes,
   * logs it and deletes the item. That is fine for a page that cannot be
   * loaded, but after a lost connection it would empty the queue.
   *
   * @param callable $step
   *   A step of the pass.
   */
  protected function failPassOnDatabaseError(callable $step): void {
    try {
      $step();
    }
    catch (DatabaseException | \PDOException $e) {
      throw new SitemapPassFailedError('The sitemap pass failed on a database error: ' . $e->getMessage(), 0, $e);
    }
  }

}
