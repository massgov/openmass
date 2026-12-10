<?php

declare(strict_types=1);

namespace Drupal\trashbin;

/**
 * A candidate is no longer eligible for purge.
 */
final class StalePurgeCandidateException extends \RuntimeException {

}
