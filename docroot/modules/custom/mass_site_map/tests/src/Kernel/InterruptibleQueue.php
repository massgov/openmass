<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\Component\Utility\Timer;
use Drupal\Core\Lock\DatabaseLockBackend;
use Drupal\mass_site_map\Queue\MassQueueWorker;
use Drupal\simple_sitemap\Queue\QueueWorker;
use Drupal\simple_sitemap\Queue\SimpleSitemapQueue;

/**
 * A sitemap queue that can end a pass or stop the process at a given item.
 *
 * It also records what other processes see while a pass runs.
 */
class InterruptibleQueue extends SimpleSitemapQueue {

  /**
   * Number of processed items after which the time of the pass is over.
   */
  public int $endPassAfter = 0;

  /**
   * Number of processed items after which $stop runs.
   */
  public int $stopAfter = 0;

  /**
   * What happens to the process, called with this queue.
   *
   * @var callable|null
   */
  public $stop = NULL;

  /**
   * One record per processed item.
   *
   * @var array[]
   */
  public array $seen = [];

  /**
   * Number of processed items.
   */
  protected int $processed = 0;

  /**
   * {@inheritdoc}
   */
  public function deleteItem($item) {
    parent::deleteItem($item);
    $this->processed++;
    $this->seen[] = [
      'pass_lock_free' => (new DatabaseLockBackend(\Drupal::database()))->lockMayBeAvailable(MassQueueWorker::PASS_LOCK_ID),
      // The contributed generator checks this lock before it starts a job.
      // It must not stay behind when the process is killed.
      'contrib_lock_free' => (new DatabaseLockBackend(\Drupal::database()))->lockMayBeAvailable(QueueWorker::LOCK_ID),
      'default_in_transaction' => \Drupal::database()->inTransaction(),
      'sitemap_in_transaction' => $this->connection->getClientConnection()->inTransaction(),
    ];
    if ($this->processed === $this->endPassAfter) {
      $duration = \Drupal::config('simple_sitemap.settings')->get('generate_duration');
      while (Timer::read('simple_sitemap_generator') < $duration) {
        usleep(20000);
      }
    }
    if ($this->processed === $this->stopAfter && $this->stop) {
      ($this->stop)($this);
    }
  }

  /**
   * Returns the connection of the queue.
   */
  public function getConnection() {
    return $this->connection;
  }

}
