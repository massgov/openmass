<?php

namespace Drupal\Tests\mass_content\ExistingSite;

use Drupal\mass_content_moderation\MassModeration;
use Drupal\taxonomy\Entity\Vocabulary;
use MassGov\Dtt\MassExistingSiteBase;
use PHPUnit\Framework\Attributes\Group;

/**
 * Tests the links in Collection topic breadcrumbs.
 */
#[Group('existing-site')]
class CollectionBreadcrumbTest extends MassExistingSiteBase {

  /**
   * Tests the Parent page, Collection link, and default link text.
   */
  public function testTopicBreadcrumbLinks(): void {
    $parent_page = $this->createNode([
      'type' => 'topic_page',
      'title' => 'Collection landing page ' . $this->randomMachineName(),
      'moderation_state' => MassModeration::PUBLISHED,
    ]);
    $vocabulary = Vocabulary::load('collections');
    $slug = 'collection-breadcrumb-' . strtolower($this->randomMachineName());
    $topic_slug = $slug . '-software-services';
    $collection = $this->createTerm($vocabulary, [
      'name' => 'Collection ' . $this->randomMachineName(),
      'field_url_name' => $slug,
      'field_primary_parent' => ['target_id' => $parent_page->id()],
      'field_all_collection_breadcrumb' => 'See all Collection items',
    ]);
    $this->createTerm($vocabulary, [
      'name' => 'Software Services ' . $this->randomMachineName(),
      'field_url_name' => $topic_slug,
      'parent' => $collection->id(),
    ]);

    $collection_path = '/collections/' . $slug;
    $topic_path = $collection_path . '/' . $topic_slug;
    $parent_path = $parent_page->toUrl()->toString();

    $this->drupalGet($collection_path);
    $this->assertSession()->statusCodeEquals(200);
    $this->assertBreadcrumbLinks(['/', $parent_path]);

    $this->drupalGet($topic_path);
    $this->assertSession()->statusCodeEquals(200);
    $links = $this->assertBreadcrumbLinks(['/', $parent_path, $collection_path]);
    $this->assertSame('See all Collection items', $links[2]->getText());
    $this->assertSession()->elementNotExists('css', 'nav[aria-label="Breadcrumbs"] [aria-current]');

    $collection->set('field_all_collection_breadcrumb', NULL)->save();
    $this->drupalGet($topic_path);
    $links = $this->assertBreadcrumbLinks(['/', $parent_path, $collection_path]);
    $this->assertSame($collection->label(), $links[2]->getText());

    $collection->set('field_primary_parent', NULL)->save();
    $this->drupalGet($topic_path);
    $this->assertBreadcrumbLinks(['/', $collection_path]);
  }

  /**
   * Asserts the breadcrumb links in their rendered order.
   *
   * @return \Behat\Mink\Element\NodeElement[]
   *   The links in the breadcrumb.
   */
  private function assertBreadcrumbLinks(array $expected_paths): array {
    $links = $this->getSession()->getPage()->findAll('css', 'nav[aria-label="Breadcrumbs"] .ma__breadcrumbs__item a');
    $paths = array_map(static fn ($link) => $link->getAttribute('href'), $links);
    $this->assertSame($expected_paths, $paths);
    return $links;
  }

}
