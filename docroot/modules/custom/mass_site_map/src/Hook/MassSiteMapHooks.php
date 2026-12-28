<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Hook;

use Drupal\Core\Hook\Attribute\Hook;
use Drupal\mass_site_map\Entity\MassSimpleSitemapStorage;

/**
 * Hook implementations for the Massgov Site Map module.
 */
class MassSiteMapHooks {

  /**
   * Implements hook_entity_type_alter().
   */
  #[Hook('entity_type_alter')]
  public function entityTypeAlter(array &$entity_types): void {
    if (isset($entity_types['simple_sitemap'])) {
      $entity_types['simple_sitemap']->setStorageClass(MassSimpleSitemapStorage::class);
    }
  }

}
