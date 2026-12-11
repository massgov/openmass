// Normalizes Homepage News & updates, which changes daily. Cards keep their
// real markup; headlines, summaries and images are replaced by fixtures. The
// image is served by before.js from backstop/fixtures, so captures do not
// depend on a file or image style token on the target site.
const path = require('node:path');

const fixture = {
  path: '/backstop-fixtures/homepage-news.svg',
  file: path.join(__dirname, '../fixtures/homepage-news.svg'),
  alt: 'Fixed news image for visual comparison.'
};
const items = [
  {
    title: 'Latest news from Massachusetts',
    summary: 'Find information about state programs, services, and resources.'
  },
  {
    title: 'Explore state programs and services for individuals and families',
    summary: 'Learn about programs available across Massachusetts and find information to help you and your family get the support you need.'
  },
  {
    title: 'Resources for your community',
    summary: 'Stay informed about services and opportunities in your community.'
  }
];

// Returns { state, reason }. state is normalized, masked (an unexpected card
// structure: every card is replaced by a fixed block), skipped (nothing to
// normalize) or not-homepage. Editors can change the cards at any time, so a
// structure change is reported in diagnostics instead of failing the capture.
async function normalizeHomepageNews(page) {
  return page.evaluate(({ image, items }) => {
    if (!document.body.classList.contains('is-front')) return { state: 'not-homepage' };
    const section = document.getElementById('news--updates')?.closest('.ma__stacked-row__section');
    if (!section) return { state: 'skipped', reason: 'Homepage News & updates section was not found' };
    const columns = [...section.querySelectorAll('.ma__split-columns__container > .ma__split-columns__column')];
    if (!columns.length) return { state: 'skipped', reason: 'Homepage News & updates has no news items' };

    const textNodes = (root, exclude = () => false) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.textContent.trim() && !exclude(node) &&
          !node.parentElement.closest('svg, script, style, [aria-hidden="true"], .ma__visually-hidden')) nodes.push(node);
      }
      return nodes;
    };
    // Validate every card before changing content. Retain the existing nodes,
    // including linked h3s, embedded-image wrappers and summary formatting.
    let problem;
    const cards = columns.map((column, index) => {
      const card = column.querySelector(':scope > .ma__rich-text');
      const heading = card?.querySelector(':scope > h3');
      const link = heading?.querySelector('a');
      const images = card?.querySelectorAll('img');
      const img = images?.[0];
      const wrapper = img?.closest('.embedded-entity');
      const title = link ? textNodes(link) : [];
      const summary = card && heading && wrapper ? textNodes(card, node => heading.contains(node) || wrapper.contains(node)) : [];
      if (images?.length !== 1 || !wrapper || !title.length || !summary.length) {
        problem ||= `News item ${index + 1} is missing the expected embedded image, linked h3, or summary`;
      }
      else if (img.hasAttribute('srcset') || img.closest('picture')) {
        problem ||= `News item ${index + 1} has a responsive image structure`;
      }
      return { img, title, summary };
    });
    if (problem) {
      // Fixed blocks keep the comparison stable without inspecting content.
      columns.forEach(column => {
        const mask = document.createElement('div');
        mask.dataset.backstopNewsMask = 'true';
        mask.style.cssText = 'all: initial; display: block; box-sizing: border-box; width: 100%; height: 320px; background: #ccc; border: 1px solid #aaa;';
        column.replaceChildren(mask);
      });
      return { state: 'masked', reason: problem };
    }
    // Distribute the fixture across existing text nodes so inline links and
    // emphasis still render text and remain part of the visual comparison.
    const replaceText = (nodes, value) => {
      const words = value.split(' ');
      nodes.forEach((node, index) => {
        const from = Math.floor(index * words.length / nodes.length);
        const to = Math.floor((index + 1) * words.length / nodes.length);
        const text = words.slice(from, to).join(' ') || 'Information';
        node.textContent = index < nodes.length - 1 ? `${text} ` : text;
      });
    };
    cards.forEach((card, index) => {
      const item = items[index % items.length];
      card.img.src = new URL(image.path, location.href).href;
      card.img.alt = image.alt;
      replaceText(card.title, item.title);
      replaceText(card.summary, item.summary);
    });
    return { state: 'normalized' };
  }, { image: { path: fixture.path, alt: fixture.alt }, items });
}

module.exports = normalizeHomepageNews;
module.exports.fixture = fixture;
