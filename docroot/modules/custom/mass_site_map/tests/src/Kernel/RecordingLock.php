<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\mass_site_map\Lock\SitemapLock;

/**
 * The sitemap lock, recording when a process gives it up.
 */
class RecordingLock extends SitemapLock {

  /**
   * Runs after the contributed worker released the lock, before the commit.
   */
  public ?\Closure $beforeCommit = NULL;

  /**
   * For each release at the end of a pass: whether the pass was still open.
   *
   * @var bool[]
   */
  public array $releasedInPass = [];

  /**
   * {@inheritdoc}
   */
  public function release($name) {
    parent::release($name);
    if ($this->beforeCommit) {
      ($this->beforeCommit)();
    }
  }

  /**
   * {@inheritdoc}
   */
  public function releaseAll($lock_id = NULL) {
    $this->releasedInPass[] = $this->database->getClientConnection()->inTransaction();
    parent::releaseAll($lock_id);
  }

}
