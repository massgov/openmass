<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Queue;

/**
 * Stops a sitemap pass that hit a database error.
 *
 * An \Error, because the contributed worker catches every \Exception that a
 * queue item causes, logs it and deletes the item.
 */
class SitemapPassFailedError extends \Error {}
