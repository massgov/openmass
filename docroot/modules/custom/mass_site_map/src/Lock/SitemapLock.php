<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Lock;

use Drupal\Core\Database\Connection;
use Drupal\Core\Lock\LockBackendAbstract;

/**
 * Keeps the lock of the sitemap generation in a database session.
 *
 * The contributed worker releases its lock before the pass is committed, and
 * the core lock would be free from then on. A MySQL session lock has to be
 * released as many times as it was taken, so the pass keeps it. It ends with
 * the session, so a killed job does not block the next one.
 */
class SitemapLock extends LockBackendAbstract {

  /**
   * Constructs the lock backend.
   *
   * @param \Drupal\Core\Database\Connection $database
   *   The connection whose session holds the lock.
   */
  public function __construct(protected Connection $database) {}

  /**
   * {@inheritdoc}
   *
   * The session that has the lock can take it again, and then has to release
   * it as many times. The lock has no timeout.
   */
  public function acquire($name, $timeout = 30.0) {
    return (bool) $this->database->query('SELECT GET_LOCK(:name, 0)', [':name' => $this->sessionLockName($name)])->fetchField();
  }

  /**
   * {@inheritdoc}
   */
  public function lockMayBeAvailable($name) {
    return (bool) $this->database->query('SELECT IS_FREE_LOCK(:name)', [':name' => $this->sessionLockName($name)])->fetchField();
  }

  /**
   * {@inheritdoc}
   */
  public function release($name) {
    $this->database->query('SELECT RELEASE_LOCK(:name)', [':name' => $this->sessionLockName($name)]);
  }

  /**
   * {@inheritdoc}
   */
  public function releaseAll($lock_id = NULL) {
    $this->database->query('SELECT RELEASE_ALL_LOCKS()');
  }

  /**
   * Returns the name of the lock for MySQL.
   *
   * All databases on a server share the names, which have up to 64 characters.
   */
  protected function sessionLockName(string $name): string {
    return hash('sha256', $this->database->getConnectionOptions()['database'] . $this->database->getPrefix() . $name);
  }

}
