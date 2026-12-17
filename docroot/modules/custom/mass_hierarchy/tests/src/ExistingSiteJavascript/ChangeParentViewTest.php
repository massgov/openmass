<?php

namespace Drupal\Tests\mass_hierarchy\ExistingSiteJavascript;

use Drupal\user\Entity\User;
use Drupal\taxonomy\Entity\Term;
use WebDriver\Exception\StaleElementReference;
use weitzman\DrupalTestTraits\ExistingSiteSelenium2DriverTestBase;
use weitzman\DrupalTestTraits\ScreenShotTrait;

/**
 * Tests move children action in the change_parents views.
 */
class ChangeParentViewTest extends ExistingSiteSelenium2DriverTestBase {

  /**
   * Organization page whose Permission Group the test users belong to.
   *
   * Organization-based editing permissions are enforced (as on prod), so
   * editors can only update content of their own organization: both the
   * test content and the test users are tied to this organization.
   */
  private ?int $orgPageId = NULL;

  /**
   * The Permission Group (user_organization term) of that organization.
   */
  private ?int $permissionGroupTid = NULL;

  /**
   * Creates the organization page and its Permission Group once per test.
   */
  private function ensureOrganization(): void {
    if ($this->orgPageId) {
      return;
    }
    $term = Term::create([
      'vid' => 'user_organization',
      'name' => 'Hierarchy test PG ' . $this->randomMachineName(8),
    ]);
    $term->save();
    $this->markEntityForCleanup($term);
    $org_page = $this->createNode([
      'type' => 'org_page',
      'title' => 'Hierarchy test org ' . $this->randomMachineName(8),
      'status' => 1,
      'moderation_state' => 'published',
    ]);
    // The org page's own Permission Groups are curated by hand; set them with
    // a syncing save so no presave logic touches them.
    $org_page->set('field_content_organization', [$term->id()]);
    $org_page->setSyncing(TRUE);
    $org_page->save();
    $this->orgPageId = (int) $org_page->id();
    $this->permissionGroupTid = (int) $term->id();
  }

  use ScreenShotTrait;

  /**
   * Loads the admin and logs in.
   */
  private function adminLogin() {
    $user = User::load(1)->set('status', 1);
    $user->save();
    $this->drupalLogin($user);
  }

  /**
   * Creates a random user.
   */
  private function createRandomUser($role) {
    $this->ensureOrganization();
    $user = $this->createUser();
    $user->addRole($role);
    $user->set('field_user_org', [$this->permissionGroupTid]);
    // Also add editor role for testing Content Administrator permissions.
    if ($role == 'content_team') {
      $user->addRole('editor');
    }
    $user->activate();
    $user->save();
    return $user;
  }

  /**
   * Creates parent and children to be able to test.
   */
  private function createParentAndChildren() {
    $this->ensureOrganization();
    $parent1 = [
      'type' => 'topic_page',
      'title' => 'first-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
      'field_organizations' => [$this->orgPageId],
    ];
    $parent1Node = $this->createNode($parent1);

    $child1 = [
      'title' => 'child1-' . $this->randomMachineName(16),
      'field_primary_parent' => $parent1Node->id(),
    ] + $parent1;
    $this->createNode($child1);

    $child2 = $child1;
    $child2['title'] = 'child2-' . $this->randomMachineName(16);
    $child2['type'] = 'how_to_page';
    $this->createNode($child2);

    return $parent1Node;
  }

  /**
   * Tests access to change parent action on move-children, and topic pages.
   */
  public function testAccessFromDifferentRoles() {
    $parent1Node = $this->createParentAndChildren();

    // Administrator tests.
    $this->drupalLogin($this->createRandomUser('content_team'));
    $this->drupalGet('node/' . $parent1Node->id() . '/move-children');
    $this->assertSession()->buttonExists('Change parent');
    $this->assertSession()->pageTextContains('Topic Page Published');

    // Editor tests.
    $this->drupalLogin($this->createRandomUser('editor'));
    $this->drupalGet('node/' . $parent1Node->id() . '/move-children');
    $this->assertSession()->buttonExists('Change parent');
    $this->assertSession()->pageTextNotContains('Topic Page Published');

    // Author tests.
    $this->drupalLogin($this->createRandomUser('author'));
    $this->drupalGet('node/' . $parent1Node->id() . '/move-children');
    $this->assertSession()->buttonNotExists('Change parent');
    $this->assertSession()->pageTextNotContains('Topic Page Published');
  }

  /**
   * Tests move children action in the change_parents views.
   *
   * Creates a parent with 2 children.
   * Attemps to move the children to an incompatible parent.
   * Attemps to move the children to a descendant.
   * Finally moves the children to compatible parent.
   */
  public function testMoveChildren() {
    $this->adminLogin();

    $parent1 = [
      'type' => 'service_page',
      'title' => 'first-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
    ];
    $parent1Node = $this->createNode($parent1);

    $parent2 = [
      'type' => 'service_page',
      'title' => 'second-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
    ];
    $parent2Node = $this->createNode($parent2);

    $parent3 = [
      'type' => 'page',
      'title' => 'wrong-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
    ];
    $parent3Node = $this->createNode($parent3);

    $child1 = [
      'title' => 'child1-' . $this->randomMachineName(16),
      'field_primary_parent' => $parent1Node->id(),
    ] + $parent1;

    $child1Node = $this->createNode($child1);

    $childOfChild1 = [
      'title' => 'child-of-child1-' . $this->randomMachineName(16),
      'field_primary_parent' => $child1Node->id(),
    ] + $parent1;

    $childOfChild1Node = $this->createNode($childOfChild1);

    $child2 = [
      'title' => 'child2-' . $this->randomMachineName(16),
      'field_primary_parent' => $parent1Node->id(),
    ] + $parent1;

    $this->createNode($child2);

    // Visit move children tab.
    $this->drupalGet('node/' . $parent1Node->id() . '/move-children');

    // Checking the page has the 2 children created above.
    $this->assertSession()->pageTextContains($child1['title']);
    $this->assertSession()->pageTextContains($child2['title']);

    // Select all of them to change their parent.
    $this->getCurrentPage()->find('css', '.vbo-table .select-all input')->check();
    $this->getSession()->wait(3000);
    $button = $this->getCurrentPage()->findButton('Change parent');
    $this->assertNotNull($button, 'The "Change parent" button was not found.');
    $button->click();
    // The bulk configuration form arrives after the click. Current Chrome
    // returns from the click before "New parent" is in the document.
    $this->assertNotNull($this->assertSession()->waitForField('New parent'));

    // Select a wrong parent (incompatible bundle).
    // "Title (nid)" is the value entity autocomplete submits. A bare title
    // waits on the suggestion request, and current Chrome submits the form
    // before that request finishes.
    $this->getCurrentPage()->fillField('New parent', $parent3Node->label() . ' (' . $parent3Node->id() . ')');
    $this->getCurrentPage()->pressButton('Change parent');
    // The bulk form is replaced by AJAX. Reading the page immediately uses
    // the old document, which current Chrome reports as a stale element.
    $this->assertTrue($this->assertSession()->waitForText('1 error has been found'));
    $this->assertNotNull($this->assertSession()->waitForField('New parent'));

    // Select a wrong parent (descendant).
    $this->getCurrentPage()->fillField('New parent', $childOfChild1Node->label() . ' (' . $childOfChild1Node->id() . ')');
    $this->getCurrentPage()->pressButton('Change parent');
    $this->assertTrue($this->assertSession()->waitForText('The new parent is a descendant of'));
    $this->assertNotNull($this->assertSession()->waitForField('New parent'));

    // Select a correct parent.
    $this->getCurrentPage()->fillField('New parent', $parent2Node->label() . ' (' . $parent2Node->id() . ')');

    // Wait for the bulk operations to happen.
    $button = $this->getCurrentPage()->findButton('Change parent');
    $this->assertNotNull($button, 'The "Change parent" button was not found.');
    $button->click();
    $this->assertTrue($this->assertSession()->waitForText("Updated parent for {$child1['title']}"));
    $this->assertTrue($this->assertSession()->waitForText("Updated parent for {$child2['title']}"));
    $this->htmlOutput();

    // Wait for a new document before checking the original parent's page.
    $session = $this->getSession();
    $time_origin = $session->evaluateScript('return performance.timeOrigin;');
    $session->reload();
    $this->assertTrue($session->wait(
      15000,
      'performance.timeOrigin !== ' . json_encode($time_origin, JSON_THROW_ON_ERROR)
        . ' && document.readyState === "complete"',
    ), 'The move-children page should finish reloading.');
    $text = $session->getPage()->waitFor(15, function ($page) {
      try {
        return $page->getText();
      }
      catch (StaleElementReference) {
        return FALSE;
      }
    });
    $this->assertIsString($text, 'The move-children page should be readable after reload.');
    $this->assertStringNotContainsString($child1['title'], $text);
    $this->assertStringNotContainsString($child2['title'], $text);

    // Check children on new parent.
    $this->drupalGet('node/' . $parent2Node->id() . '/move-children');
    $this->assertSession()->pageTextContains($child1['title']);
    $this->assertSession()->pageTextContains($child2['title']);
  }

  /**
   * Tests parent bulk update when the current revision is not the latest.
   */
  public function testMoveChildrenWhenItsDraft() {
    $this->adminLogin();

    // Create a node to be the first parent of $child1.
    $parent1 = [
      'type' => 'service_page',
      'title' => 'first-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
    ];
    $parent1Node = $this->createNode($parent1);

    // Create a child for parent1.
    $child1 = [
      'title' => 'child1-' . $this->randomMachineName(16),
      'field_primary_parent' => $parent1Node->id(),
    ] + $parent1;

    /** @var \Drupal\node\Entity\Node $child1Node */
    $child1Node = $this->createNode($child1);

    // Create draft revision of the child.
    $child1Node->moderation_state = 'draft';
    $child1Node->status = 0;
    $child1Node->save();

    // Create a second parent node.
    $parent2 = [
      'type' => 'service_page',
      'title' => 'second-parent-' . $this->randomMachineName(16),
      'status' => 1,
      'moderation_state' => 'published',
    ];
    $parent2Node = $this->createNode($parent2);

    $randomUser = $this->createRandomUser('administrator');
    $this->drupalLogin($randomUser);

    // Selecting the node to change the parent.
    $this->drupalGet('node/' . $parent1Node->id() . '/move-children');
    $this->assertSession()->pageTextContains($child1['title']);
    $this->getCurrentPage()->find('css', '.vbo-table .select-all input')->check();
    $this->getSession()->wait(3000);
    $button = $this->getCurrentPage()->findButton('Change parent');
    $this->assertNotNull($button, 'The "Change parent" button was not found.');
    $button->click();
    $this->assertNotNull($this->assertSession()->waitForField('New parent'));

    // Bulk updating to the new parent (second parent).
    // "Title (nid)" is the value entity autocomplete submits. A bare title
    // waits on the suggestion request, and current Chrome submits the form
    // before that request finishes.
    $this->getCurrentPage()->fillField('New parent', $parent2Node->label() . ' (' . $parent2Node->id() . ')');
    $button = $this->getCurrentPage()->findButton('Change parent');
    $this->assertNotNull($button, 'The "Change parent" button was not found.');
    $button->click();
    $this->assertTrue($this->assertSession()->waitForText("Updated parent for {$child1['title']}"));

    /** @var \Drupal\Node\NodeStorage */
    $node_storage = \Drupal::entityTypeManager()->getStorage('node');
    $latest_vid = $node_storage->getLatestRevisionId($child1Node->id());

    // Check revision author is the current user.
    $this->drupalGet('node/' . $child1Node->id() . '/revisions');
    $this->assertSession()->pageTextContains('by ' . $randomUser->getAccountName());
    // Check we have a custom message for this action on the revision log.
    $this->assertSession()->pageTextContains('Revision created with "Move Children" feature. (Draft)');
    $this->assertSession()->pageTextContains('Revision created with "Move Children" feature. (Published)');
    $this->htmlOutput();

    // Make the latest draft the current revision.
    $this->drupalGet('node/' . $child1Node->id() . '/revisions/' . $latest_vid . '/revert');
    $this->htmlOutput();
    $this->getCurrentPage()->pressButton('Revert');

    // Edit the node.
    // This code used to call $this->clickLink('Edit'). However,
    // template_preprocess_menu_local_task() adds a hidden span marked as
    // visually hidden with the active tab labelled. Chrome refuses to click the
    // edit link via automation, because <span> is not supposed to be a
    // clickable element. We haven't found any core tests showing how to
    // work around this, so instead we simply re-fetch the page.
    // https://stackoverflow.com/questions/59669474/why-is-this-element-not-interactable-python-selenium
    $this->drupalGet('node/' . $child1Node->id() . '/edit');

    // Check it has the second parent.
    $this->assertSession()->fieldValueEquals('Parent page', $parent2Node->label() . ' (' . $parent2Node->id() . ')');
  }

}
