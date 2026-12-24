<?php

namespace Drupal\Tests\mass_map\ExistingSite;

use MassGov\Dtt\MassExistingSiteBase;

/**
 * Verifies Google Places remains available independently of map-row rendering.
 */
class GooglePlacesLibraryTest extends MassExistingSiteBase {

  /**
   * The shared library still loads Places and announces when Google is ready.
   */
  public function testGooglePlacesLibrary(): void {
    $library = \Drupal::service('library.discovery')
      ->getLibraryByName('mass_map', 'google-map-api');

    $this->assertIsArray($library);
    $has_callback_script = FALSE;
    $has_google_api = FALSE;
    foreach ($library['js'] as $script) {
      if (str_ends_with($script['data'], '/js/initGoogleMaps.js')) {
        $has_callback_script = TRUE;
      }
      if (parse_url($script['data'], PHP_URL_HOST) === 'maps.googleapis.com') {
        $has_google_api = TRUE;
        $this->assertSame('/maps/api/js', parse_url($script['data'], PHP_URL_PATH));
        parse_str(parse_url($script['data'], PHP_URL_QUERY), $query);
        $this->assertContains('places', explode(',', $query['libraries']));
        $this->assertSame('initGoogleMaps', $query['callback']);
        $this->assertArrayHasKey('key', $query);
      }
    }
    $this->assertTrue($has_callback_script, 'The Google Maps ready callback is loaded.');
    $this->assertTrue($has_google_api, 'The Google Maps JavaScript API is loaded.');
  }

}
