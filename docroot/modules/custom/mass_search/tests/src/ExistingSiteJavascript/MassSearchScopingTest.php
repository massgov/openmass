<?php

namespace Drupal\Tests\mass_search\ExistingSiteJavascript;

use weitzman\DrupalTestTraits\ExistingSiteSelenium2DriverTestBase;

/**
 * Tests "Search" scoping.
 */
class MassSearchScopingTest extends ExistingSiteSelenium2DriverTestBase {

  /**
   * Tests the default search experience with no additional scoping.
   */
  public function testDefaultSearch() {
    $massgov_page = '/qag-service1';
    $query = 'searchterm';
    $this->drupalGet($massgov_page);

    // Check how many suggestions there are.
    $search_field = $this->setSearchInput($query);
    $search_field->focus();
    $suggestions_length = count($this->getSearchSuggestions($query));
    $this->assertGreaterThan(0, $suggestions_length, 'The search should offer suggestions.');

    // Perform search
    $form = $search_field;
    while ($form && $form->getTagName() !== 'form') {
      $form = $form->getParent();
    }
    $start_url = $this->getUrl();
    $form->submit();
    $this->waitForNavigationAwayFrom($start_url);

    // Assert search results are scoped to microsite.
    $search_url = parse_url($this->getUrl());
    $this->assertSame('search.mass.gov', $search_url['host'] ?? NULL);
    $this->assertEquals($search_url['query'], "q=$query");

    // Check each suggestion.
    for ($i = 0; $i < $suggestions_length; $i++) {
      // Load the page fresh. back() restores Chrome's back/forward cache,
      // including the previous search query (microsite= stays in the URL).
      $this->drupalGet($massgov_page);
      $suggestions = $this->getSearchSuggestions($query);
      $this->assertArrayHasKey($i, $suggestions, 'The same suggestion should be available after reloading.');
      $suggestion = $suggestions[$i];
      $this->testSearchSuggestion($suggestion, $query);
    }
  }

  /**
   * Tests the search experience when scoped within a microsite.
   */
  public function testMicrositeSearch() {
    $massgov_page = '/qag-servicemicrosite';
    $query = 'searchterm';
    $this->drupalGet($massgov_page);

    // Get microsite's scoping value from metatag
    $meta = $this->getCurrentPage()->find('css', 'meta[name="mg_microsite"]');
    $this->assertNotNull($meta);
    $microsite = $meta->getAttribute('content');

    // Check how many suggestions there are.
    $search_field = $this->setSearchInput($query);
    $suggestions_length = count($this->getSearchSuggestions($query));
    $this->assertGreaterThan(0, $suggestions_length, 'The search should offer suggestions.');

    // Perform search
    $form = $search_field;
    while ($form && $form->getTagName() !== 'form') {
      $form = $form->getParent();
    }
    $start_url = $this->getUrl();
    $form->submit();
    $this->waitForNavigationAwayFrom($start_url);

    // Assert search results are scoped to microsite.
    $search_url = parse_url($this->getUrl());
    $this->assertSame('search.mass.gov', $search_url['host'] ?? NULL);
    $this->assertStringContainsString("microsite=$microsite", $search_url['query']);

    // Check each suggestion.
    for ($i = 0; $i < $suggestions_length; $i++) {
      // Load the page fresh. back() restores Chrome's back/forward cache,
      // including the previous search query (microsite= stays in the URL).
      $this->drupalGet($massgov_page);
      $suggestions = $this->getSearchSuggestions($query);
      $this->assertArrayHasKey($i, $suggestions, 'The same suggestion should be available after reloading.');
      $suggestion = $suggestions[$i];
      $type = $suggestion->getAttribute('data-type');
      $this->testSearchSuggestion($suggestion, $query);

      if ($type !== 'microsite') {
        $this->assertStringNotContainsString("microsite=", parse_url($this->getUrl())['query']);
      }
    }
  }

  /**
   * Sets the search input field and returns the search field element.
   *
   * @param string $query
   *   The search query.
   *
   * @return \Behat\Mink\Node\ElementInterface
   *   The search field element.
   */
  private function setSearchInput($query) {
    $assert_session = $this->assertSession();
    $page = $this->getCurrentPage();
    $assert_session->elementExists('css', 'input#header-search');
    $searchField = $page->find('css', 'input#header-search');
    $searchField->setValue($query);
    return $searchField;
  }

  /**
   * Returns the search suggestions.
   *
   * @param string $query
   *   The search query.
   *
   * @return \Behat\Mink\Node\ElementInterface[]
   *   The search suggestions.
   */
  private function getSearchSuggestions($query) {
    $searchField = $this->setSearchInput($query);
    $searchField->focus();
    $suggestions = $this->getCurrentPage()->findAll('css', '.ma__header__hamburger__search-bar #search-suggestions .ma__header-search-suggestion-option');
    foreach ($suggestions as $key => $suggestion) {
      if (!$suggestion->isVisible()) {
        unset($suggestions[$key]);
      }
    }

    return array_values($suggestions);
  }

  /**
   * Tests a single search suggestion.
   *
   * @param \Behat\Mink\Node\ElementInterface $suggestion
   *   The search suggestion.
   * @param string $query
   *   The search query.
   */
  private function testSearchSuggestion($suggestion, $query) {
    $type = $suggestion->getAttribute('data-type');
    $value = $suggestion->getAttribute('data-value');
    $input = $this->setSearchInput($query);
    $input->focus();
    $start_url = $this->getUrl();
    $suggestion->click();
    $this->waitForNavigationAwayFrom($start_url);
    $search_url = parse_url($this->getUrl());
    $this->assertSame('search.mass.gov', $search_url['host'] ?? NULL);
    if ($type && $value) {
      $this->assertStringContainsString("$type=$value", $search_url['query']);
    }
    $queryCount = count(explode("&", $search_url['query']));
    $this->assertLessThan(3, $queryCount);
  }

  /**
   * Waits until the browser has left the given URL.
   *
   * The search form is submitted from JavaScript, and chromedriver returns
   * from the click or submit before the browser starts loading the results.
   *
   * @param string $url
   *   The URL of the page the search started from.
   */
  private function waitForNavigationAwayFrom(string $url): void {
    $deadline = microtime(TRUE) + 10;
    while ($this->getUrl() === $url && microtime(TRUE) < $deadline) {
      usleep(100000);
    }
    $this->assertNotEquals($url, $this->getUrl(), 'The search did not leave the page.');
  }

}
