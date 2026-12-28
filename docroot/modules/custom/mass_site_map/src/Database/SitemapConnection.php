<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Database;

use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Database;

/**
 * Opens the database connection that sitemap generation writes through.
 *
 * It connects to the same database as the site with its own session. A pass of
 * the sitemap generation runs one transaction on it, which holds only the rows
 * of the sitemap queue, its key-value store, its lock and the sitemap files.
 * Everything else the pass does, such as loading entities and writing caches,
 * runs on the default connection and is not held until the pass ends.
 */
final class SitemapConnection {

  /**
   * The connection target, under the "default" database key.
   */
  public const TARGET = 'mass_site_map';

  /**
   * Returns the connection, opening it with the site's settings if needed.
   */
  public static function get(): Connection {
    if (!isset(Database::getConnectionInfo('default')[self::TARGET])) {
      Database::addConnectionInfo('default', self::TARGET, Database::getConnectionInfo('default')['default']);
    }
    return Database::getConnection(self::TARGET, 'default');
  }

}
