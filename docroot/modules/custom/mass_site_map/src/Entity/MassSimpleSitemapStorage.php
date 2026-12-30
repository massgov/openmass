<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Entity;

use Drupal\Core\Entity\EntityTypeInterface;
use Drupal\simple_sitemap\Entity\SimpleSitemapStorage;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * Keeps the sitemap files on the connection that sitemap generation uses.
 *
 * So the files written during a pass are part of the pass transaction.
 *
 * @see \Drupal\mass_site_map\Queue\MassQueueWorker
 */
class MassSimpleSitemapStorage extends SimpleSitemapStorage {

  /**
   * {@inheritdoc}
   */
  public static function createInstance(ContainerInterface $container, EntityTypeInterface $entity_type) {
    $storage = parent::createInstance($container, $entity_type);
    $storage->database = $container->get('mass_site_map.database');
    return $storage;
  }

}
