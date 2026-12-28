<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Kernel;

use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Database;
use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\DependencyInjection\ServiceModifierInterface;
use Drupal\Core\KeyValueStore\DatabaseStorage;
use Drupal\Core\Lock\DatabaseLockBackend;
use Drupal\Core\Queue\DatabaseQueue;
use Drupal\KernelTests\KernelTestBase;
use Drupal\mass_site_map\Database\SitemapConnection;
use Drupal\mass_site_map\Entity\MassSimpleSitemapStorage;
use Drupal\mass_site_map\Queue\MassQueueWorker;
use Drupal\mass_site_map\Queue\SitemapPassFailedError;
use Drupal\node\Entity\Node;
use Drupal\node\Entity\NodeType;
use Drupal\user\Entity\Role;
use Drupal\user\Entity\User;
use Drupal\user\RoleInterface;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;
use Symfony\Component\DependencyInjection\Reference;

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
   * Sitemap connections that this test opened.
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
    return $info;
  }

  /**
   * {@inheritdoc}
   */
  public function alter(ContainerBuilder $container) {
    // Kernel tests have no real locks. The site keeps its locks in the
    // database, on the default connection.
    $container->register('lock', RecordingLockBackend::class)
      ->addArgument(new Reference('database'));
    $container->getDefinition('simple_sitemap.queue')->setClass(InterruptibleQueue::class);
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
    (new DatabaseLockBackend($database))->acquire('mass_site_map_test');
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
      ->set('generate_duration', 0)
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
    $open = (new \ReflectionProperty(Database::class, 'connections'))->getValue();
    foreach (array_merge($this->sitemapConnections, [$open['default'][SitemapConnection::TARGET] ?? NULL]) as $connection) {
      if ($connection === NULL) {
        continue;
      }
      try {
        $client = $connection->getClientConnection();
        if ($client->inTransaction()) {
          $client->rollBack();
        }
      }
      catch (\Throwable) {
        // The connection is gone.
      }
    }
    parent::tearDown();
  }

  /**
   * The module replaces the worker and the storage of the sitemap files.
   */
  public function testServices(): void {
    $this->assertInstanceOf(MassQueueWorker::class, $this->container->get('simple_sitemap.queue_worker'));
    $this->assertInstanceOf(MassSimpleSitemapStorage::class, $this->container->get('entity_type.manager')->getStorage('simple_sitemap'));
    $sitemap_database = $this->container->get('mass_site_map.database');
    $this->assertNotSame($this->container->get('database'), $sitemap_database);
    $this->assertSame(SitemapConnection::TARGET, $sitemap_database->getTarget());
  }

  /**
   * A pass holds the pass lock, and only the sitemap connection is in it.
   */
  public function testPassRunsAlone(): void {
    $this->newProcess()->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
    $lock = $this->container->get('lock');
    $this->assertSame([['acquire', TRUE, FALSE], ['release', FALSE]], $lock->passLockLog);
    $seen = $this->queue()->seen;
    $this->assertCount(20, $seen);
    foreach ($seen as $item) {
      $this->assertSame([
        'pass_lock_free' => FALSE,
        'contrib_lock_free' => TRUE,
        'default_in_transaction' => FALSE,
        'sitemap_in_transaction' => TRUE,
      ], $item);
    }

    // A rebuild of the queue on its own, as drush runs it, is a pass too.
    $lock->passLockLog = [];
    $this->newProcess();
    $this->container->get('simple_sitemap.generator')->setSitemaps(['default'])->rebuildQueue();
    $this->assertSame([['acquire', TRUE, FALSE], ['release', FALSE]], $lock->passLockLog);
    $this->assertSame(20, $this->snapshot()['queue']);
  }

  /**
   * A stopped pass leaves nothing behind, and the next job repeats it.
   */
  #[DataProvider('stopProvider')]
  public function testStoppedPassIsRepeated(string $how, string $error): void {
    // The first pass runs out of time after 7 pages: one finished file with 5
    // links, and 2 links kept for the next pass.
    $this->setPassDuration(3000);
    $worker = $this->newProcess();
    $this->queue()->endPassAfter = 7;
    $worker->generate();
    $this->assertSame($this->links(1, 5), $this->getLinks(0));
    $before = $this->snapshot();
    $this->assertSame(13, $before['queue']);

    // The second pass writes another file at page 10 and stops.
    $this->setPassDuration(0);
    $worker = $this->newProcess();
    $queue = $this->queue();
    $queue->stopAfter = $how === 'database error' ? 2 : 6;
    $queue->stop = $this->stopper($how);
    try {
      $worker->generate();
      $this->fail('The pass did not stop.');
    }
    catch (\Throwable $e) {
      $this->assertInstanceOf($error, $e);
    }
    finally {
      $this->blocker()?->query('UNLOCK TABLES');
    }
    $this->waitForKilledConnections();
    if ($how === 'error' || $how === 'database error') {
      $this->assertFalse($queue->getConnection()->getClientConnection()->inTransaction(), 'The pass was rolled back.');
    }
    $this->assertSame($before, $this->snapshot(), 'The stopped pass left nothing behind.');

    $this->newProcess()->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
  }

  /**
   * Ways a pass stops, and what it throws.
   */
  public static function stopProvider(): array {
    return [
      'error' => ['error', \Error::class],
      'shutdown, such as Ctrl+C or a fatal error' => ['shutdown', \Error::class],
      'killed process' => ['killed', \Error::class],
      'database error' => ['database error', SitemapPassFailedError::class],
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
   * The job that starts right after a killed one waits for its lock.
   */
  public function testNextJobWaitsForStaleLock(): void {
    $worker = $this->newProcess();
    $killed = new DatabaseLockBackend($this->container->get('database'));
    $this->assertTrue($killed->acquire(MassQueueWorker::PASS_LOCK_ID, 1.5));

    $worker->generate();
    $this->assertSame($this->links(1, 20), $this->getLinks(1));
    $this->assertTrue($killed->lockMayBeAvailable(MassQueueWorker::PASS_LOCK_ID), 'The lock is released.');
  }

  /**
   * Returns what stops the process at the given item.
   */
  protected function stopper(string $how): callable {
    return match ($how) {
      'error' => function () {
        throw new \Error('Stopped');
      },
      // PHP runs the shutdown functions after exit(), a fatal error or a
      // signal that Drush handles, and Drupal commits its open transactions
      // there. The pass must still be open afterwards: the database rolls it
      // back when the connection closes.
      'shutdown' => function (InterruptibleQueue $queue) {
        _drupal_shutdown_function();
        if (!$queue->getConnection()->getClientConnection()->inTransaction()) {
          throw new \LogicException('The pass was committed at shutdown.');
        }
        throw new \Error('Stopped');
      },
      // The database rolls back the transaction of a connection that is gone.
      'killed' => function (InterruptibleQueue $queue) {
        $id = (int) $queue->getConnection()->query('SELECT CONNECTION_ID()')->fetchField();
        $this->container->get('database')->query("KILL $id");
        throw new \Error('Stopped');
      },
      // Another session locks the sitemap table, so writing the next file
      // fails with a lock wait timeout.
      'database error' => function (InterruptibleQueue $queue) {
        $queue->getConnection()->query('SET SESSION lock_wait_timeout = 1');
        $this->container->get('database')->query('SET SESSION lock_wait_timeout = 1');
        $this->blocker(TRUE)->query('LOCK TABLES {simple_sitemap} WRITE');
      },
    };
  }

  /**
   * Returns a worker with nothing in memory, as in a new process.
   */
  protected function newProcess(): MassQueueWorker {
    // Forget the sitemap connection without committing it, as a killed
    // process would.
    $connections = new \ReflectionProperty(Database::class, 'connections');
    $all = $connections->getValue();
    if (isset($all['default'][SitemapConnection::TARGET])) {
      $this->sitemapConnections[] = $all['default'][SitemapConnection::TARGET];
    }
    unset($all['default'][SitemapConnection::TARGET]);
    $connections->setValue(NULL, $all);
    foreach (['mass_site_map.database', 'mass_site_map.lock', 'mass_site_map.keyvalue', 'simple_sitemap.queue', 'simple_sitemap.queue_worker', 'simple_sitemap.generator'] as $id) {
      $this->container->set($id, NULL);
    }
    $this->container->get('entity_type.manager')->clearCachedDefinitions();
    return $this->container->get('simple_sitemap.queue_worker');
  }

  /**
   * Returns the queue of the current process.
   */
  protected function queue(): InterruptibleQueue {
    return $this->container->get('simple_sitemap.queue');
  }

  /**
   * Returns a third session to the database, if it is open or requested.
   */
  protected function blocker(bool $open = FALSE): ?Connection {
    $info = Database::getConnectionInfo('default');
    if (!isset($info['mass_site_map_test'])) {
      if (!$open) {
        return NULL;
      }
      Database::addConnectionInfo('default', 'mass_site_map_test', $info['default']);
    }
    return Database::getConnection('mass_site_map_test', 'default');
  }

  /**
   * Waits until the database has rolled back killed connections.
   */
  protected function waitForKilledConnections(): void {
    for ($i = 0; $i < 100; $i++) {
      $killed = $this->container->get('database')
        ->query("SELECT COUNT(*) FROM information_schema.processlist WHERE [command] = 'Killed'")
        ->fetchField();
      if (!$killed) {
        return;
      }
      usleep(50000);
    }
  }

  /**
   * Limits the time of a pass, in milliseconds. 0 is no limit.
   */
  protected function setPassDuration(int $duration): void {
    $this->config('simple_sitemap.settings')->set('generate_duration', $duration)->save();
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
      'locks' => $database->query("SELECT [name] FROM {semaphore} WHERE [name] <> 'mass_site_map_test' ORDER BY [name]")->fetchCol(),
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
