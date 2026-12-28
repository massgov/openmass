<?php

/**
 * @file
 * Deploy hooks for the Massgov Site Map module.
 */

use Drupal\simple_sitemap\Entity\SimpleSitemap;

/**
 * Starts the sitemap build over with the code that does not lose documents.
 *
 * The build in progress was made by the old code: it already misses documents
 * and can contain sitemap pages that are not valid XML.
 */
function mass_site_map_deploy_restart_sitemap_build(): string {
  try {
    \Drupal::service('simple_sitemap.generator')
      ->setSitemaps(array_keys(SimpleSitemap::loadMultiple()))
      ->rebuildQueue();
  }
  catch (\Throwable $e) {
    return (string) t('Could not restart the sitemap build: @message. Run drush simple-sitemap:rebuild-queue.', ['@message' => $e->getMessage()]);
  }
  return (string) t('Restarted the sitemap build.');
}
