<?php

declare(strict_types=1);

namespace Drupal\Tests\mass_fields\ExistingSite;

use Drupal\ckeditor5\Plugin\Editor\CKEditor5;
use Drupal\editor\Entity\Editor;
use Drupal\filter\Entity\FilterFormat;
use MassGov\Dtt\MassExistingSiteBase;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;

/**
 * Tests language markup support in the Basic HTML editor and text format.
 */
#[Group('existing-site')]
class BasicHtmlLanguageTest extends MassExistingSiteBase {

  /**
   * The Basic HTML editor and text format pass CKEditor 5 validation.
   */
  public function testEditorAndFormatAreValid(): void {
    $violations = CKEditor5::validatePair(Editor::load('basic_html'), FilterFormat::load('basic_html'));
    $messages = [];
    foreach ($violations as $violation) {
      $messages[] = $violation->getPropertyPath() . ': ' . strip_tags((string) $violation->getMessage());
    }
    $this->assertSame([], $messages);
  }

  /**
   * The Language button offers the languages configured on the site.
   */
  public function testLanguageButtonIsEnabled(): void {
    $settings = Editor::load('basic_html')->getSettings();
    $this->assertContains('textPartLanguage', $settings['toolbar']['items']);
    $this->assertSame('site_configured', $settings['plugins']['ckeditor5_language']['language_list'] ?? NULL);
  }

  /**
   * Language markup survives the text format, with the known fixes applied.
   *
   * The filter_richtext_lang filter drops Word's "x-none" code and rewrites
   * the invalid "khm" code to "KM".
   */
  public function testLanguageMarkupIsRendered(): void {
    $html = '<p>English <span lang="es" dir="ltr">texto</span>, <span lang="ar" dir="rtl">نص</span>, <span lang="x-none">none</span> and <span lang="khm">ខ្មែរ</span>.</p>';
    $filtered = (string) check_markup($html, 'basic_html');
    $this->assertStringContainsString('<span lang="es" dir="ltr">texto</span>', $filtered);
    $this->assertStringContainsString('<span lang="ar" dir="rtl">نص</span>', $filtered);
    $this->assertStringNotContainsString('x-none', $filtered);
    $this->assertStringContainsString('<span lang="KM">ខ្មែរ</span>', $filtered);
  }

  /**
   * Pasting keeps spans with a language or direction and unwraps the rest.
   *
   * The paste filter runs these rules in the browser as JavaScript regular
   * expressions with the "gimsu" flags. The patterns used here behave the
   * same in PCRE, so the rules are applied with preg_replace().
   */
  #[DataProvider('pastedHtmlProvider')]
  public function testPasteFilterRules(string $pasted, string $expected): void {
    $this->assertSame($expected, $this->applyPasteFilter($pasted));
  }

  /**
   * Pasted HTML and the expected result of the paste filter rules.
   */
  public static function pastedHtmlProvider(): array {
    return [
      'Google Docs spans' => [
        '<p><span style="font-size:11pt;">Plain </span><span style="font-weight:700;">bold</span><span style="font-size:11pt;"> text.</span></p>',
        '<p>Plain bold text.</p>',
      ],
      'nested spans without attributes' => [
        '<p><span style="a"><span style="b">inner</span> outer</span> end</p>',
        '<p>inner outer end</p>',
      ],
      'language spans' => [
        '<p>Hi <span lang="es">hola</span> and <span lang="ar" dir="rtl">مرحبا</span>.</p>',
        '<p>Hi <span lang="es">hola</span> and <span lang="ar" dir="rtl">مرحبا</span>.</p>',
      ],
      'English inside a Spanish block' => [
        '<blockquote lang="es"><p>Cita con <span lang="en">English</span>.</p></blockquote>',
        '<blockquote lang="es"><p>Cita con <span lang="en">English</span>.</p></blockquote>',
      ],
      'span without a language code inside a language span' => [
        '<p><span lang="fr">Bonjour <span id="q" style="x">le monde</span></span></p>',
        '<p><span lang="fr">Bonjour le monde</span></p>',
      ],
      'Word Online spans with id and data attributes' => [
        '<p><span data-contrast="auto" class="TextRun"><span id="x1">Word Online</span></span><span data-ccp-props="{}"> text</span></p>',
        '<p>Word Online text</p>',
      ],
      'span with only a direction' => [
        '<p>Mixed <span dir="rtl">مرحبا</span> text</p>',
        '<p>Mixed <span dir="rtl">مرحبا</span> text</p>',
      ],
    ];
  }

  /**
   * Applies the enabled Basic HTML paste filter rules in weight order.
   */
  private function applyPasteFilter(string $html): string {
    $rules = Editor::load('basic_html')->getSettings()['plugins']['ckeditor5_paste_filter_pasteFilter']['filters'];
    usort($rules, fn (array $a, array $b) => $a['weight'] <=> $b['weight']);
    foreach ($rules as $rule) {
      if ($rule['enabled']) {
        $html = preg_replace('~' . $rule['search'] . '~imsu', $rule['replace'], $html);
      }
    }
    return $html;
  }

}
