<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_site_map\Unit\Plugin;

use Drupal\Core\Routing\RouteProviderInterface;
use Drupal\mass_site_map\Plugin\simple_sitemap\SitemapGenerator\MassSitemapGenerator;
use Drupal\simple_sitemap\Plugin\simple_sitemap\SitemapGenerator\SitemapWriter;
use Drupal\Tests\UnitTestCase;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;

/**
 * Tests that sitemap files are always valid XML.
 */
#[CoversClass(MassSitemapGenerator::class)]
#[Group('mass_site_map')]
class MassSitemapGeneratorTest extends UnitTestCase {

  /**
   * Editors paste text with characters that XML does not allow.
   */
  #[DataProvider('textProvider')]
  public function testTextIsWrittenAsValidXml(string $text, string $expected): void {
    $writer = new SitemapWriter($this->createMock(RouteProviderInterface::class));
    $writer->openMemory();
    $writer->startElement('url');
    $generator = (new \ReflectionClass(MassSitemapGenerator::class))->newInstanceWithoutConstructor();
    (new \ReflectionProperty($generator, 'writer'))->setValue($generator, $writer);
    (new \ReflectionMethod($generator, 'addUrl'))->invoke($generator, [
      'url' => 'https://www.mass.gov/doc/test/download?a=1&b=2',
      'lastmod' => '2026-12-28T10:00:00-05:00',
      'images' => [
        ['path' => 'https://www.mass.gov/files/test.png', 'title' => $text, 'alt' => $text],
      ],
      'pagemap' => [
        'metatags' => [
          ['name' => 'mg_title', 'value' => $text],
          ['name' => 'mg_file_size', 'value' => 1024],
          ['name' => 'category', 'value' => $text],
        ],
      ],
    ]);
    $writer->endElement();

    $document = new \DOMDocument();
    $this->assertTrue(@$document->loadXML($writer->outputMemory()), 'The XML can be parsed.');
    $this->assertSame('https://www.mass.gov/doc/test/download?a=1&b=2', $document->getElementsByTagName('loc')->item(0)->textContent);
    $this->assertSame($expected, $document->getElementsByTagName('image:title')->item(0)->textContent);
    $this->assertSame($expected, $document->getElementsByTagName('image:caption')->item(0)->textContent);
    $attributes = $document->getElementsByTagName('Attribute');
    $this->assertSame($expected, $attributes->item(0)->textContent);
    $this->assertSame('1024', $attributes->item(1)->textContent);
    $this->assertSame($expected, $attributes->item(2)->textContent);
  }

  /**
   * Texts and how they should look in the sitemap.
   */
  public static function textProvider(): array {
    return [
      'ordinary' => ['Holiday permits <2026> & more', 'Holiday permits <2026> & more'],
      'other languages and emoji' => ['Vivienda: información 住房 🏠', 'Vivienda: información 住房 🏠'],
      'tab and line break are allowed' => ["One\tTwo\nThree", "One\tTwo\nThree"],
      'vertical tab from Word' => ["Permits\x0BThanksgiving", 'Permits Thanksgiving'],
      'other control characters' => ["A\x00B\x08C\x0CD\x1FE", 'A B C D E'],
      'noncharacter' => ["A\u{FFFF}B", 'A B'],
      'broken UTF-8' => ["A\xC3(B", 'A?(B'],
    ];
  }

}
