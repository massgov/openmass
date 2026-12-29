<?php

declare(strict_types=1);

namespace Drupal\trashbin;

use Drupal\Core\Entity\EntityInterface;
use Drupal\Core\Entity\EntityStorageException;
use Drupal\redirect\Entity\Redirect;

/**
 * Protects redirects discovered by deletion hooks after the plan is checked.
 */
final class TrashbinPurgeRedirectGuard {

  private ?array $originals = NULL;

  /**
   * Limits redirect cleanup to records seen by the current purge plan.
   */
  public function delete(EntityInterface $entity, array $originals): void {
    $previous = $this->originals;
    $this->originals = $originals;
    try {
      $entity->delete();
    }
    catch (EntityStorageException $e) {
      // SQL storage wraps exceptions from entity hooks. Recover the skip
      // reason so the purge can roll back and continue with the next entity.
      for ($cause = $e->getPrevious(); $cause; $cause = $cause->getPrevious()) {
        if ($cause instanceof UnsafePurgeRedirectException) {
          throw $cause;
        }
      }
      throw $e;
    }
    finally {
      $this->originals = $previous;
    }
  }

  /**
   * Aborts purge if a deletion hook tries to delete an unplanned redirect.
   */
  public function assertPlanned(Redirect $redirect): void {
    if ($this->originals !== NULL && !isset($this->originals[$redirect->id()])) {
      throw new UnsafePurgeRedirectException('Redirect ' . $redirect->id() . ' was discovered during deletion; retry this entity.');
    }
  }

}
