<?php

declare(strict_types=1);

namespace Drupal\mass_site_map\Queue;

/**
 * Stops a sitemap pass that hit a database error.
 *
 * An \Error, because the contributed worker catches every \Exception around
 * writing sitemap files, logs it and goes on.
 */
class SitemapPassFailedError extends \Error {}
