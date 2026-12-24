<?php

namespace Drupal\mass_map;

use Drupal\Core\Site\Settings;
use Drupal\Core\Url;
use Drupal\mayflower\Helper;

/**
 * Builds Google Maps API and location link URLs.
 */
class MapHelper {

  /**
   * Google Maps JavaScript API key.
   *
   * @var string
   */
  private $key;

  /**
   * Constructor.
   */
  public function __construct(Settings $settings) {
    $this->key = $settings->get('google_maps_api_key');
  }

  /**
   * Generate the URL to add the Google Maps Javascript API to the page.
   *
   * @param array $libraries
   *   A list of extra Google "libraries" to include.
   * @param string $callback
   *   The javascript callback to invoke when the API is ready.
   *
   * @return string
   *   The URL.
   */
  public function getJavascriptApiUrl(array $libraries, $callback) {
    // Fallback - allow use of the old `client` style auth if the key hasn't
    // been set up yet. This can be removed once all environments are updated
    // to have a key.
    $auth = ['key' => $this->key];
    // We lock API version to 3.36 to prevent bad 404 URLs on IE.
    // @todo Let go of API version locking after root cause of bad URLs is fixed
    // See: https://jira.mass.gov/browse/DP-15828
    // See: https://jira.mass.gov/browse/DP-15844
    $url = Url::fromUri('//maps.googleapis.com/maps/api/js', [
      'query' => [
        'libraries' => implode(',', $libraries),
        'callback' => $callback,
        'channel' => 'massgov',
        'v' => '3.54',
      ] + $auth,
    ]);
    return (string) $url->toUriString();
  }

  /**
   * Builds the URL to take the user to a maps.google.com page.
   *
   * @param object $location
   *   The addressfield location.
   *
   * @return string
   *   The URL.
   */
  public function getMapLinkUrl($location) {
    $url = Url::fromUri('https://maps.google.com', [
      'query' => [
        'q' => Helper::formatAddress($location),
      ],
    ]);
    return (string) $url->toUriString();
  }

}
