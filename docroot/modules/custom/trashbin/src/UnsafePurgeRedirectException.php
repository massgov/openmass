<?php

declare(strict_types=1);

namespace Drupal\trashbin;

/**
 * A redirect cannot be safely preserved during purge.
 */
final class UnsafePurgeRedirectException extends \RuntimeException {

}
