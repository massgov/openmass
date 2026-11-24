<?php

namespace MassGov\Dtt;

/**
 * Overrides test authentication helpers for OpenID Connect.
 */
trait AuthTrait {

  /**
   * Logs a test user out of the server session and the Mink browser.
   *
   * Logging out through a page is unreliable: openid_connect replaces
   * user.logout, and CircleCI does not always return the user.logout.confirm
   * form. Destroy the session drupalLogin() recorded instead, then drop the
   * Mink cookies.
   */
  protected function drupalLogout(): void {
    $account = $this->loggedInUser;
    if ($account && isset($account->sessionId)) {
      \Drupal::service('session_handler.storage')->destroy($account->sessionId);
      $this->assertFalse($this->drupalUserIsLoggedIn($account), 'The server session should be destroyed.');
    }
    $this->getSession()->reset();
    $this->drupalResetSession();
  }

}
