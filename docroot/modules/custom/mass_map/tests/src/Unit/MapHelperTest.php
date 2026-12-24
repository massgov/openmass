<?php

namespace Drupal\Tests\mass_map\Unit;

use Drupal\Core\Site\Settings;
use Drupal\mass_map\MapHelper;
use PHPUnit\Framework\TestCase;

/**
 * Verifies active map URLs work without static-map credentials.
 */
class MapHelperTest extends TestCase {

  /**
   * The JavaScript API uses the API key with Places and its ready callback.
   */
  public function testJavascriptApiUrl(): void {
    $helper = new MapHelper(new Settings([
      'google_maps_api_key' => 'test-api-key',
    ]));

    $url = $helper->getJavascriptApiUrl(['geometry', 'places'], 'initGoogleMaps');
    $this->assertSame('maps.googleapis.com', parse_url($url, PHP_URL_HOST));
    $this->assertSame('/maps/api/js', parse_url($url, PHP_URL_PATH));
    parse_str(parse_url($url, PHP_URL_QUERY), $query);
    $this->assertSame('test-api-key', $query['key']);
    $this->assertSame('geometry,places', $query['libraries']);
    $this->assertSame('initGoogleMaps', $query['callback']);
  }

  /**
   * Directions links need only an address, without any map credentials.
   */
  public function testMapLinkUrl(): void {
    $helper = new MapHelper(new Settings([]));
    $address = [
      (object) [
        'address_line1' => '24 Beacon St.',
        'locality' => 'Boston',
        'administrative_area' => 'MA',
        'postal_code' => '02133',
      ],
    ];

    $url = $helper->getMapLinkUrl($address);
    $this->assertSame('https', parse_url($url, PHP_URL_SCHEME));
    $this->assertSame('maps.google.com', parse_url($url, PHP_URL_HOST));
    parse_str(parse_url($url, PHP_URL_QUERY), $query);
    $this->assertSame(['q' => '24 Beacon St., Boston, MA 02133'], $query);
  }

}
