<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Queue;

use Drupal\Core\Cache\Cache;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\DatabaseException;
use Drupal\Core\Lock\LockBackendInterface;
use Drupal\Core\Logger\LoggerChannelFactoryInterface;
use Drupal\simple_sitemap\Queue\QueueWorker;
use Psr\Log\LoggerInterface;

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
 * store with the links kept for the next pass, the lock of the contributed
 * worker and the sitemap files. The pass is one transaction on that
 * connection. If the pass fails with an error, this class rolls it back. If PHP
 * stops in the middle of it (Ctrl+C, SIGTERM, a fatal error), the connection
 * closes and the database rolls it back. The transaction is started directly on
 * the client connection because Drupal commits the transactions it started
 * when PHP shuts down. If the process is killed or loses the database, the
 * database rolls the pass back too. Either way the next job repeats it.
 *
 * Entities are loaded and caches written on the default connection, outside
 * that transaction, so a pass does not keep other requests waiting.
 *
 * A lock on the default lock backend, taken before the transaction starts and
 * released after it ends, lets only one process run a pass at a time.
 */
class MassQueueWorker extends QueueWorker {

  /**
   * The lock that one process holds for a whole pass.
   */
  public const PASS_LOCK_ID = 'mass_site_map:generation_pass';

  /**
   * Seconds after which the pass lock of a killed process expires.
   *
   * Has to be longer than any pass: generate_duration (15 seconds on
   * mass.gov), plus building the queue in the first pass and replacing the
   * published sitemap in the last one. A job that starts right after a killed
   * one waits up to this long.
   */
  protected const PASS_LOCK_TIMEOUT = 600;

  /**
   * The connection that the pass writes through.
   */
  protected Connection $database;

  /**
   * The lock backend of the site, for the pass lock.
   */
  protected LockBackendInterface $passLock;

  /**
   * The logger.
   */
  protected LoggerInterface $passLogger;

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
   * @param \Drupal\Core\Lock\LockBackendInterface $pass_lock
   *   The lock backend of the site.
   * @param \Drupal\Core\Logger\LoggerChannelFactoryInterface $logger_factory
   *   The logger factory.
   */
  public function setPassServices(Connection $database, LockBackendInterface $pass_lock, LoggerChannelFactoryInterface $logger_factory): void {
    $this->database = $database;
    $this->passLock = $pass_lock;
    $this->passLogger = $logger_factory->get('simple_sitemap');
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
   * The first pass of a build calls this inside its transaction. Drush, the
   * settings form and the deploy hook call it on its own, and then it is a
   * pass of its own, so a killed rebuild does not leave half a queue.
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
   * Runs a pass in one transaction under the pass lock.
   *
   * @param callable $pass
   *   The work of the pass.
   */
  protected function runPass(callable $pass): void {
    $this->acquirePassLock();
    try {
      $this->publishedSitemaps = [];
      $client = $this->database->getClientConnection();
      $client->beginTransaction();
      $this->passIsOpen = TRUE;
      try {
        $pass();
      }
      catch (\Throwable $e) {
        $this->rollBackPass();
        throw $e;
      }
      $this->passIsOpen = FALSE;
      $client->commit();
      if ($this->publishedSitemaps) {
        // The contributed storage invalidated these tags inside the pass,
        // before other requests could see the new sitemap.
        Cache::invalidateTags(Cache::buildTags('simple_sitemap', array_unique($this->publishedSitemaps)));
      }
    }
    finally {
      try {
        $this->passLock->release(static::PASS_LOCK_ID);
      }
      catch (\Throwable $e) {
        $this->passLogger->error('Could not release the sitemap pass lock: @message', ['@message' => $e->getMessage()]);
      }
    }
  }

  /**
   * Takes the pass lock, waiting for another process to finish its pass.
   *
   * That can be a running job, or a killed one whose lock has to expire.
   */
  protected function acquirePassLock(): void {
    if ($this->passLock->acquire(static::PASS_LOCK_ID, static::PASS_LOCK_TIMEOUT)) {
      return;
    }
    $this->passLock->wait(static::PASS_LOCK_ID, static::PASS_LOCK_TIMEOUT);
    if (!$this->passLock->acquire(static::PASS_LOCK_ID, static::PASS_LOCK_TIMEOUT)) {
      throw new \RuntimeException(sprintf('Unable to acquire the sitemap pass lock %s within %d seconds.', static::PASS_LOCK_ID, static::PASS_LOCK_TIMEOUT));
    }
  }

  /**
   * Rolls back the running pass and forgets what it had in memory.
   */
  protected function rollBackPass(): void {
    if (!$this->passIsOpen) {
      return;
    }
    $this->passIsOpen = FALSE;
    try {
      $this->database->getClientConnection()->rollBack();
    }
    catch (\Throwable $e) {
      $this->passLogger->error('Could not roll back the sitemap pass: @message', ['@message' => $e->getMessage()]);
    }
    try {
      // The rollback removed the row of the contributed lock. Forget the lock,
      // so a retry in this process can take it again.
      $this->lock->release(static::LOCK_ID);
    }
    catch (\Throwable $e) {
      $this->passLogger->error('Could not release the sitemap lock: @message', ['@message' => $e->getMessage()]);
    }
    $this->resetWorker();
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
   * Stops the pass on a database error instead of going on without it.
   *
   * The contributed worker catches every \Exception around these writes, logs
   * it and goes on. After a database error such as a deadlock the database
   * may have rolled the pass back already, and going on would write the rest
   * of the pass outside a transaction.
   *
   * @param callable $write
   *   Writes to the sitemap files.
   */
  protected function failPassOnDatabaseError(callable $write): void {
    try {
      $write();
    }
    catch (DatabaseException | \PDOException $e) {
      throw new SitemapPassFailedError('The sitemap pass failed on a database error: ' . $e->getMessage(), 0, $e);
    }
  }

}
