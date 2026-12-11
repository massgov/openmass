<?php

namespace Drupal\Tests\mass_content\ExistingSiteJavascript;

use Drupal\paragraphs\Entity\Paragraph;
use weitzman\DrupalTestTraits\ExistingSiteSelenium2DriverTestBase;

/**
 * Ensures access links for unpublished content are generated properly.
 *
 * An extra check was added on `mass_hierarchy_form_alter` because
 * `$form_state->getValue('field_primary_parent')` returns a non-empty
 * array even if it doesn't have a value.
 */
class TemporaryUnpublishedAccessTest extends ExistingSiteSelenium2DriverTestBase {

  /**
   * To generate a unpublished access link.
   */
  private function generateLink(): void {
    $this->getCurrentPage()->find('css', '.horizontal-tab-button.last > a')->click();
    $this->getCurrentPage()->find('css', '#edit-access-unpublished-settings summary')->click();
    $selector = '#edit-access-unpublished-settings table tbody li.copy a';
    $previous_count = count($this->getCurrentPage()->findAll('css', $selector));
    $this->getCurrentPage()->pressButton('Get link');

    // The first link replaces the table's empty-state row. Count the links
    // after AJAX replaces the table, regardless of the row's position.
    $this->assertTrue($this->getSession()->wait(
      15000,
      'document.querySelectorAll(' . json_encode($selector, JSON_THROW_ON_ERROR)
        . ').length === ' . ($previous_count + 1),
    ), 'Generating a temporary link should add one link to the table.');
  }

  /**
   * Creates a topic page, unpublished by default.
   */
  private function createTopicPage(array $values = []) {
    // Create required fields for topic_page.
    $org_node = $this->createNode([
      'type' => 'org_page',
      'title' => 'Test Org Page',
    ]);

    // Create topic page.
    return $this->createNode($values + [
      'type' => 'topic_page',
      'title' => $this->randomMachineName(),
      'field_topic_lede' => 'Short description',
      'field_topic_content_cards' => Paragraph::create([
        'type' => 'content_card_group',
        'field_content_card_link_cards' => [
          'uri' => 'http://test.card.example.com',
          'title' => 'Test Card',
        ],
      ]),
      'field_organizations' => [$org_node],
      'moderation_state' => 'unpublished',
      'status' => 0,
    ]);
  }

  /**
   * Creates an admin, saves it and returns it.
   */
  private function createAdmin() {
    // An admin is needed.
    $admin = $this->createUser();
    $admin->addRole('administrator');
    $admin->activate();
    $admin->save();
    return $admin;
  }

  /**
   * Tests temporary access links work.
   */
  public function testTemporaryUnpublishedAccessGetsLink() {

    $this->drupalLogin($this->createAdmin());
    $parent = $this->createTopicPage([
      'moderation_state' => 'published',
      'status' => 1,
    ]);
    $node = $this->createTopicPage(['field_primary_parent' => $parent->id()]);
    $edit_path = 'node/' . $node->id() . '/edit';
    $this->drupalGet($edit_path);
    $this->generateLink();

    $node->set('field_primary_parent', NULL)->save();
    $this->drupalGet($edit_path);
    $this->generateLink();
  }

}
