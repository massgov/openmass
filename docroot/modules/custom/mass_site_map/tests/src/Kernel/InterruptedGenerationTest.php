<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\Core\Cache\DatabaseCacheTagsChecksum;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Database;
use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\DependencyInjection\ServiceModifierInterface;
use Drupal\Core\Form\FormState;
use Drupal\Core\KeyValueStore\DatabaseStorage;
use Drupal\Core\Queue\DatabaseQueue;
use Drupal\KernelTests\KernelTestBase;
use Drupal\mass_site_map\Database\SitemapConnection;
use Drupal\mass_site_map\Lock\SitemapLock;
use Drupal\mass_site_map\Queue\MassQueueWorker;
use Drupal\mass_site_map\Queue\SitemapPassFailedError;
use Drupal\node\Entity\Node;
use Drupal\node\Entity\NodeType;
use Drupal\simple_sitemap\Queue\QueueWorker;
use Drupal\user\Entity\Role;
use Drupal\user\Entity\User;
use Drupal\user\RoleInterface;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;

/**
 * Tests that sitemap generation loses no links when a job is stopped.
 *
 * Runs on MySQL only: a pass writes through a second connection to the site
 * database, which an SQLite database in memory cannot have.
 */
#[CoversClass(MassQueueWorker::class)]
#[Group('mass_site_map')]
#[RunTestsInSeparateProcesses]
class InterruptedGenerationTest extends KernelTestBase implements ServiceModifierInterface {

  /**
   * {@inheritdoc}
   */
  protected static $modules = [
    'field',
    'mass_site_map',
    'node',
    'path_alias',
    'simple_sitemap',
    'system',
    'text',
    'user',
  ];

  /**
   * Sitemap connections of the earlier processes.
   *
   * @var \Drupal\Core\Database\Connection[]
   */
  protected array $sitemapConnections = [];

  /**
   * {@inheritdoc}
   */
  protected function getDatabaseConnectionInfo() {
    // DDEV and CI point SIMPLETEST_DB at a "db" service that this project does
    // not run. They have the site database in the MYSQL_* variables.
    if (getenv('MYSQL_HOST')) {
      putenv(sprintf('SIMPLETEST_DB=mysql://%s:%s@%s/%s', getenv('MYSQL_USER'), getenv('MYSQL_PASSWORD'), getenv('MYSQL_HOST'), getenv('MYSQL_DATABASE')));
    }
    $info = getenv('SIMPLETEST_DB') ? parent::getDatabaseConnectionInfo() : [];
    if (($info['default']['driver'] ?? NULL) !== 'mysql') {
      $this->markTestSkipped('Needs MySQL in MYSQL_HOST or SIMPLETEST_DB.');
    }
    // A table that another session locked gives an error after two seconds. The
    // MySQL default is a year.
    $info['default']['init_commands']['lock_wait_timeout'] = 'SET SESSION lock_wait_timeout = 2';
    return $info;
  }

  /**
   * {@inheritdoc}
   */
  public function alter(ContainerBuilder $container) {
    $container->getDefinition('simple_sitemap.queue')->setClass(InterruptibleQueue::class);
    $container->getDefinition('mass_site_map.lock')->setClass(RecordingLock::class);
  }

  /**
   * {@inheritdoc}
   */
  protected function setUp(): void {
    parent::setUp();
    $this->installEntitySchema('user');
    $this->installEntitySchema('node');
    $this->installEntitySchema('path_alias');
    $this->installSchema('node', ['node_access']);
    $this->installSchema('simple_sitemap', ['simple_sitemap']);
    $this->installConfig(['system', 'user', 'simple_sitemap']);
    // The site has these tables. Creating one inside a pass would commit it.
    $database = $this->container->get('database');
    (new DatabaseQueue('mass_site_map_test', $database))->createItem(1);
    (new DatabaseStorage('mass_site_map_test', $this->container->get('serialization.phpserialize'), $database))->set('test', 1);

    $this->config('simple_sitemap.custom_links.default')->delete();
    // Only pages that anonymous visitors can open get into the sitemap.
    User::create(['uid' => 0, 'name' => ''])->save();
    Role::load(RoleInterface::ANONYMOUS_ID)->grantPermission('access content')->save();
    NodeType::create(['type' => 'page', 'name' => 'Page'])->save();
    $this->config('simple_sitemap.settings')
      ->set('base_url', 'https://www.mass.gov')
      ->set('max_links', 5)
      ->set('entities_per_queue_item', 1)
      ->set('remove_duplicates', FALSE)
      ->set('generate_duration', 600000)
      ->save();
    $this->container->get('simple_sitemap.entity_manager')
      ->enableEntityType('node')
      ->setSitemaps('default')
      ->setBundleSettings('node', 'page', ['index' => TRUE]);

    for ($i = 1; $i <= 20; $i++) {
      Node::create(['type' => 'page', 'title' => "Page $i", 'status' => 1, 'uid' => 0])->save();
    }
  }

  /**
   * {@inheritdoc}
   */
  protected function tearDown(): void {
    // A pass that a failed test left open would block dropping the tables.
    $this->forgetSitemapConnection();
    foreach ($this->sitemapConnections as $connection) {
      try {
        $connection->getClientConnection()->exec('ROLLBACK');
      }
      catch (\Throwable) {
        // The connection is gone.
      }
    }
    parent::tearDown();
  }

  /**
   * The second connection opens on first use, not on every form.
   */
  public function testConnectionOpensOnUse(): void {
    $worker = $this->newProcess();
    $form = [];
    $this->container->get('simple_sitemap.form_helper')->formAlter($form, new FormState());
    $this->assertNull($this->openSitemapConnection());

    $worker->generate();
    $this->assertNotNull($this->openSitemapConnection());
    $this->assertNotSame($this->container->get('database'), $this->openSitemapConnection());
  }

  /**
   * While a pass runs, no other process can start one.
   */
  public function testPassRunsAlone(): void {
    $worker = $this->newProcess();
    $other_process = new SitemapLock($this->otherSession());
    $cache_tags = new DatabaseCacheTagsChecksum($this->container->get('database'));
    $sitemap_checksum = NULL;
    /** @var \Drupal\Tests\mass_site_map\Kernel\RecordingLock $lock */
    $lock = $this->container->get('mass_site_map.lock');
    // This runs at the end of the queue rebuild and at the end of the pass.
    $lock->beforeCommit = function () use ($other_process, $cache_tags, &$sitemap_checksum) {
      $this->assertFalse($other_process->lockMayBeAvailable(QueueWorker::LOCK_ID));
      $this->assertFalse($other_process->acquire(QueueWorker::LOCK_ID));
      $this->assertFalse($this->container->get('database')->inTransaction(), 'Other writes are not held.');
      $cache_tags->reset();
      $sitemap_checksum = $cache_tags->getCurrentChecksum(['simple_sitemap:default']);
    };
    $worker->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
    $this->assertSame([FALSE], $lock->releasedInPass);
    $cache_tags->reset();
    $this->assertFalse($cache_tags->isValid($sitemap_checksum, ['simple_sitemap:default']), 'The new sitemap replaces the cached one.');

    // With the lock taken, jobs and the settings form stop with a message.
    $lock->beforeCommit = NULL;
    $this->assertTrue($other_process->acquire(QueueWorker::LOCK_ID));
    $generator = $this->container->get('simple_sitemap.generator')->setSitemaps(['default']);
    $messenger = $this->container->get('messenger');
    $generator->rebuildQueue();
    $this->assertCount(1, $messenger->deleteByType('error'));
    $generator->generate(QueueWorker::GENERATE_TYPE_BACKEND);
    $this->assertCount(1, $messenger->deleteByType('error'));
    try {
      $worker->generate();
      $this->fail('Two passes ran at the same time.');
    }
    catch (\RuntimeException $e) {
      $this->assertStringStartsWith('Unable to acquire a lock', $e->getMessage());
      $this->assertSame(0, $this->snapshot()['queue']);
    }
    $other_process->release(QueueWorker::LOCK_ID);

    // A rebuild of the queue on its own, as drush runs it, is a pass too.
    $generator->rebuildQueue();
    $this->assertSame([FALSE, FALSE], $lock->releasedInPass);
    $this->assertSame(20, $this->snapshot()['queue']);
  }

  /**
   * A stopped pass leaves nothing behind, and the next job repeats it.
   */
  #[DataProvider('stopProvider')]
  public function testStoppedPassIsRepeated(string $how, int $after, string $error): void {
    // The first pass runs out of time after 7 pages: one finished file with 5
    // links, and 2 links kept for the next pass.
    $worker = $this->newProcess();
    $this->queue()->endPassAfter = 7;
    $worker->generate();
    $this->assertSame($this->links(1, 5), $this->getLinks(0));
    $before = $this->snapshot();
    $this->assertSame(13, $before['queue']);

    // The second pass writes another file at page 10.
    $worker = $this->newProcess();
    $queue = $this->queue();
    $queue->stopAfter = $after;
    $queue->stop = $this->stopper($how);
    try {
      $worker->generate();
      $this->fail('The pass did not stop.');
    }
    catch (\Throwable $e) {
      $this->otherSession()->query('UNLOCK TABLES');
      $this->assertInstanceOf($error, $e);
    }
    // The database needs a moment to end a killed session.
    $lock = new SitemapLock($this->otherSession());
    for ($i = 0; $i < 100 && !$lock->lockMayBeAvailable(QueueWorker::LOCK_ID); $i++) {
      usleep(50000);
    }
    $this->assertSame($before, $this->snapshot(), 'The stopped pass left nothing behind.');

    $this->newProcess()->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
  }

  /**
   * Ways a pass stops, after how many of its pages, and what it throws.
   */
  public static function stopProvider(): array {
    return [
      'error' => ['error', 6, \Error::class],
      'shutdown, such as Ctrl+C or a fatal error' => ['shutdown', 6, \Error::class],
      'killed process' => ['killed', 6, \Error::class],
      'file not written' => ['simple_sitemap', 2, SitemapPassFailedError::class],
      'page not loaded' => ['node_field_data', 6, SitemapPassFailedError::class],
      'transaction rolled back by the database' => ['rollback', 6, SitemapPassFailedError::class],
    ];
  }

  /**
   * After an error the same process can run the pass again.
   */
  public function testRetryInSameProcess(): void {
    $worker = $this->newProcess();
    $queue = $this->queue();
    $queue->stopAfter = 12;
    $queue->stop = $this->stopper('error');
    try {
      $worker->generate();
      $this->fail('The pass did not stop.');
    }
    catch (\Error $e) {
      $this->assertSame('Stopped', $e->getMessage());
    }
    $queue->stop = NULL;
    $worker->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
  }

  /**
   * Two processes that run passes in turn finish the build.
   */
  public function testTwoProcessesInTurn(): void {
    $first = $this->newProcess();
    $this->queue()->endPassAfter = 7;
    $first->generate();
    // The batch counts the queue after every pass.
    $this->assertSame(13, $first->getQueuedElementCount());

    $second = $this->newProcess();
    $this->queue()->endPassAfter = 6;
    $second->generate();
    $this->assertSame(7, $second->getQueuedElementCount());

    $first->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
  }

  /**
   * Returns what happens to a pass.
   */
  protected function stopper(string $how): \Closure {
    $sitemap_database = $this->container->get('mass_site_map.database');
    return match ($how) {
      'error' => function () {
        throw new \Error('Stopped');
      },
      // PHP runs the shutdown functions after exit(), a fatal error or a
      // signal that Drush handles, and Drupal commits its open transactions
      // there. The pass must still be open afterwards: the database rolls it
      // back when the connection closes.
      'shutdown' => function () use ($sitemap_database) {
        _drupal_shutdown_function();
        $this->assertTrue($sitemap_database->getClientConnection()->inTransaction());
        throw new \Error('Stopped');
      },
      // The database rolls back the transaction of a connection that is gone.
      'killed' => function () use ($sitemap_database) {
        $id = (int) $sitemap_database->query('SELECT CONNECTION_ID()')->fetchField();
        $this->container->get('database')->query("KILL $id");
        throw new \Error('Stopped');
      },
      // MySQL does this on a deadlock. Drupal repeats the last write of a queue
      // or a key-value store then, so the pass goes on.
      'rollback' => function () use ($sitemap_database) {
        $sitemap_database->getClientConnection()->exec('ROLLBACK');
      },
      // Another session locks the table, so the pass gets a database error.
      default => function () use ($how) {
        $this->otherSession()->query('LOCK TABLES {' . $how . '} WRITE');
      },
    };
  }

  /**
   * Returns a worker with nothing in memory, as in a new process.
   */
  protected function newProcess(): MassQueueWorker {
    $this->forgetSitemapConnection();
    foreach (['mass_site_map.database', 'mass_site_map.lock', 'mass_site_map.keyvalue', 'simple_sitemap.queue', 'simple_sitemap.queue_worker', 'simple_sitemap.generator'] as $id) {
      $this->container->set($id, NULL);
    }
    $this->container->get('entity_type.manager')->clearCachedDefinitions();
    $this->container->get('entity.memory_cache')->deleteAll();
    return $this->container->get('simple_sitemap.queue_worker');
  }

  /**
   * Returns the sitemap connection of the current process, if it is open.
   */
  protected function openSitemapConnection(): ?Connection {
    $connections = (new \ReflectionProperty(Database::class, 'connections'))->getValue();
    return $connections['default'][SitemapConnection::TARGET] ?? NULL;
  }

  /**
   * Makes the next process open its own sitemap connection.
   *
   * The old one stays open, so a pass that was not rolled back is noticed.
   */
  protected function forgetSitemapConnection(): void {
    if ($connection = $this->openSitemapConnection()) {
      $this->sitemapConnections[] = $connection;
      Database::closeConnection(SitemapConnection::TARGET, 'default');
    }
  }

  /**
   * Returns the queue of the current process.
   */
  protected function queue(): InterruptibleQueue {
    return $this->container->get('simple_sitemap.queue');
  }

  /**
   * Returns a third session to the database.
   */
  protected function otherSession(): Connection {
    Database::addConnectionInfo('default', 'mass_site_map_test', Database::getConnectionInfo('default')['default']);
    return Database::getConnection('mass_site_map_test', 'default');
  }

  /**
   * Returns what other processes see of the build.
   */
  protected function snapshot(): array {
    $database = $this->container->get('database');
    return [
      'queue' => (int) $database->query("SELECT COUNT(*) FROM {queue} WHERE [name] = 'simple_sitemap_elements'")->fetchField(),
      'files' => $database->query('SELECT [delta], [link_count] FROM {simple_sitemap} WHERE [status] = 0 ORDER BY [delta]')->fetchAllKeyed(),
      'stash' => $database->query("SELECT [value] FROM {key_value} WHERE [collection] = 'simple_sitemap' AND [name] = 'queue_stashed_results'")->fetchField(),
      'lock_free' => (new SitemapLock($database))->lockMayBeAvailable(QueueWorker::LOCK_ID),
    ];
  }

  /**
   * Returns the paths of the given pages.
   */
  protected function links(int $first, int $last): array {
    return array_map(fn($i) => "node/$i", range($first, $last));
  }

  /**
   * Returns paths from all files with the given status, in order.
   */
  protected function getLinks(int $status): array {
    $links = [];
    $files = $this->container->get('database')
      ->query('SELECT [sitemap_string] FROM {simple_sitemap} WHERE [status] = :status AND [delta] > 0 ORDER BY [delta]', [':status' => $status])
      ->fetchCol();
    foreach ($files as $file) {
      foreach (simplexml_load_string($file)->url as $url) {
        $links[] = ltrim(parse_url((string) $url->loc, PHP_URL_PATH), '/');
      }
    }
    return $links;
  }

}
