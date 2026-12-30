<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\Component\Utility\Timer;
use Drupal\simple_sitemap\Queue\SimpleSitemapQueue;

/**
 * A sitemap queue that can end a pass or stop the process at a given item.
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
   * What happens to the process.
   */
  public ?\Closure $stop = NULL;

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
    if ($this->processed === $this->endPassAfter) {
      $timers = new \ReflectionProperty(Timer::class, 'timers');
      $timers->setValue(NULL, ['simple_sitemap_generator' => ['start' => 0]] + $timers->getValue());
    }
    if ($this->processed === $this->stopAfter && $this->stop) {
      ($this->stop)();
    }
  }

}
