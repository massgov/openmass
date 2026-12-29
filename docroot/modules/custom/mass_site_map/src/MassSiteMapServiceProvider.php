<?php

declare(strict_types=1);

namespace Drupal\mass_site_map;

use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\DependencyInjection\ServiceProviderBase;
use Drupal\mass_site_map\Queue\MassQueueWorker;
use Symfony\Component\DependencyInjection\Reference;

/**
 * DI Container alterations for Massgov Site Map.
 *
 * Moves the writes of sitemap generation to their own database connection.
 *
 * @see \Drupal\mass_site_map\Queue\MassQueueWorker
 */
class MassSiteMapServiceProvider extends ServiceProviderBase {

  /**
   * {@inheritdoc}
   */
  public function alter(ContainerBuilder $container) {
    if (!$container->hasDefinition('simple_sitemap.queue_worker')) {
      return;
    }
    $database = new Reference('mass_site_map.database');
    $lock = new Reference('mass_site_map.lock');
    $container->getDefinition('simple_sitemap.queue')
      ->setArgument('$connection', $database);
    $container->getDefinition('simple_sitemap.generator')
      ->setArgument('$lock', $lock);
    $container->getDefinition('simple_sitemap.queue_worker')
      ->setClass(MassQueueWorker::class)
      ->setArgument('$key_value', new Reference('mass_site_map.keyvalue'))
      ->setArgument('$lock', $lock)
      ->addMethodCall('setPassServices', [
        $database,
        new Reference('cache_tags.invalidator.checksum'),
      ]);
  }

}
