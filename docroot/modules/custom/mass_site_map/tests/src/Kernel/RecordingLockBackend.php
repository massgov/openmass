<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\Core\Lock\DatabaseLockBackend;
use Drupal\mass_site_map\Queue\MassQueueWorker;

/**
 * The lock backend of the site, recording what happens to the pass lock.
 */
class RecordingLockBackend extends DatabaseLockBackend {

  /**
   * For each call: the operation, its result and whether a pass was open.
   *
   * @var array[]
   */
  public array $passLockLog = [];

  /**
   * {@inheritdoc}
   */
  public function acquire($name, $timeout = 30.0) {
    $acquired = parent::acquire($name, $timeout);
    if ($name === MassQueueWorker::PASS_LOCK_ID) {
      $this->passLockLog[] = ['acquire', $acquired, $this->passIsOpen()];
    }
    return $acquired;
  }

  /**
   * {@inheritdoc}
   */
  public function release($name) {
    if ($name === MassQueueWorker::PASS_LOCK_ID) {
      $this->passLockLog[] = ['release', $this->passIsOpen()];
    }
    parent::release($name);
  }

  /**
   * Whether the sitemap connection has an open transaction.
   */
  protected function passIsOpen(): bool {
    return \Drupal::service('mass_site_map.database')->getClientConnection()->inTransaction();
  }

}
