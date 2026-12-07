<?php

namespace Drupal\Tests\mass_nav\ExistingSite;

use MassGov\Dtt\MassExistingSiteBase;

/**
 * Tests the State Organizations link in the site header.
 */
class StateOrganizationsHeaderLinkTest extends MassExistingSiteBase {

  /**
   * Verifies that the header link is omitted only on its destination page.
   */
  public function testStateOrganizationsHeaderLink(): void {
    $destination = '/massachusetts-state-organizations';
    $utility_menu = '#header .ma__utility-nav';
    $header_link = $utility_menu . ' a[href="' . $destination . '"]';
    $query = ['utm_source' => 'header-link-test', 'page' => 1];
    $assert = $this->assertSession();

    $this->drupalGet($destination);
    $assert->statusCodeEquals(200);
    $assert->addressEquals($destination);
    $assert->elementsCount('css', $utility_menu, 2);
    $assert->elementNotExists('css', $header_link);

    $this->drupalGet($destination, ['query' => $query]);
    $assert->statusCodeEquals(200);
    $assert->addressEquals($destination . '?' . http_build_query($query));
    $assert->elementsCount('css', $utility_menu, 2);
    $assert->elementNotExists('css', $header_link);

    $this->drupalGet('<front>');
    $assert->statusCodeEquals(200);
    $assert->elementsCount('css', $header_link, 2);
  }

}
