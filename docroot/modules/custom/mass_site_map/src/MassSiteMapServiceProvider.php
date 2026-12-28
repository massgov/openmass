<?php

namespace Drupal\mass_site_map;

use Drupal\Core\Database\Connection;
use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\DependencyInjection\ServiceProviderBase;
use Drupal\Core\KeyValueStore\KeyValueDatabaseFactory;
use Drupal\Core\Lock\DatabaseLockBackend;
use Drupal\mass_site_map\Database\SitemapConnection;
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
    $container->register('mass_site_map.database', Connection::class)
      ->setFactory([SitemapConnection::class, 'get']);
    $container->register('mass_site_map.lock', DatabaseLockBackend::class)
      ->addArgument($database);
    $container->register('mass_site_map.keyvalue', KeyValueDatabaseFactory::class)
      ->setArguments([new Reference('serialization.phpserialize'), $database]);

    $container->getDefinition('simple_sitemap.queue')
      ->setArgument('$connection', $database);
    $container->getDefinition('simple_sitemap.queue_worker')
      ->setClass(MassQueueWorker::class)
      ->setArgument('$key_value', new Reference('mass_site_map.keyvalue'))
      ->setArgument('$lock', new Reference('mass_site_map.lock'))
      ->addMethodCall('setPassServices', [
        $database,
        new Reference('lock'),
        new Reference('logger.factory'),
      ]);
  }

}
