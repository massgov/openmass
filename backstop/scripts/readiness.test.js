const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { before: beforeTests, after, test } = require('node:test');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const beforeCapture = require('./before');
const ready = require('./ready');
const readiness = require('./readiness');

let browser;
let server;
let origin;
let handle;
let directory;
const viewport = { label: 'desktop', width: 800, height: 600 };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200"><path fill="green" d="M0 0h400v200H0z"/><path fill="blue" d="M400 0h400v200H400z"/></svg>';
const homepageNewsImagePath = require('./homepage-news').fixture.path;
const footer = '<footer class="ma__footer-new"><div class="ma__footer-new__container"><div class="ma__footer-new__navlinks">Links</div><div class="ma__footer-new__copyright">Copyright</div><div class="ma__footer-new__logo">Logo</div></div></footer>';
// Compares two PNG screenshots. Identical bytes pass at once. Otherwise the
// images must have the same size and differ in at most maxDiffRatio of their
// pixels (0.01% by default, ten times stricter than the Backstop
// misMatchThreshold of 0.1%), because Chromium on Linux can anti-alias an
// edge at a fractional position differently between two renders of the same
// layout. assert.deepEqual is not used: on large buffers it builds a diff of
// the whole buffer, which can use all the memory of a CI container and get
// the test process killed. On a mismatch both images are saved for review.
let mismatchCount = 0;
function assertSameImage(actual, expected, message = 'Screenshots differ', { maxDiffRatio = 0.0001 } = {}) {
  if (Buffer.isBuffer(actual) && Buffer.isBuffer(expected) && actual.equals(expected)) return;
  let detail;
  const a = PNG.sync.read(actual);
  const b = PNG.sync.read(expected);
  if (a.width !== b.width || a.height !== b.height) {
    detail = `sizes ${a.width}x${a.height} and ${b.width}x${b.height}`;
  } else {
    let different = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2] || a.data[i + 3] !== b.data[i + 3]) different++;
    }
    const ratio = different / (a.width * a.height);
    if (ratio <= maxDiffRatio) return;
    detail = `${different} of ${a.width * a.height} pixels differ (${(ratio * 100).toFixed(4)}%)`;
  }
  const target = process.env.BACKSTOP_TEST_MISMATCH_DIR || os.tmpdir();
  const name = `backstop-mismatch-${process.pid}-${++mismatchCount}`;
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, `${name}-expected.png`), expected);
  fs.writeFileSync(path.join(target, `${name}-actual.png`), actual);
  assert.fail(`${message}: ${detail}; images saved as ${path.join(target, name)}-*.png`);
}

const html = (content = '', script = '') => `<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body>${content}${footer}<script>${script}</script></body></html>`;

beforeTests(async () => {
  // Resolve symlinks (macOS /var is /private/var) so paths match process.cwd().
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backstop-readiness-')));
  server = http.createServer((request, response) => {
    try {
      if (handle?.(request, response)) return;
      if (request.url === '/style.css') {
        response.writeHead(200, { 'content-type': 'text/css' });
        response.end('body { margin: 0; font-family: sans-serif; } .banner { height: 100px; background: url(/background.svg) center/cover; }');
      } else if (request.url.endsWith('.svg') || request.url === homepageNewsImagePath) {
        response.writeHead(200, { 'content-type': 'image/svg+xml' });
        response.end(svg);
      } else {
        response.writeHead(404);
        response.end('Not found');
      }
    } catch (error) {
      // Answer instead of leaving the browser waiting until a test timeout.
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
      response.end(`Test server error: ${error.message}`);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  // Every fixture server is on the loopback address. Chromium treats a
  // document served by route.fulfill(), as before.js does for protected
  // targets, as public and would block its requests to other loopback
  // origins. Backstop's targets and their embeds are public hosts.
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks'] });
});

after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.close(resolve));
  fs.rmSync(directory, { recursive: true, force: true });
});

async function capture(scenario, action, size = viewport, prepare = async () => {}, isReference = false) {
  const context = await browser.newContext({ viewport: size });
  const page = await context.newPage();
  try {
    await prepare(page);
    await beforeCapture(page, scenario, size, isReference, context, { diagnosticsPath: directory });
    await page.goto(scenario.url, { waitUntil: 'domcontentloaded' });
    return await action(page);
  } finally { await context.close(); }
}

function report(label, size = viewport, isReference = false) {
  return JSON.parse(fs.readFileSync(path.join(directory, `${isReference ? 'reference' : 'test'}-${label}-${size.label}.json`), 'utf8'));
}

function homepageFixture(images) {
  const renderer = fs.readFileSync(path.join(__dirname, '../../docroot/modules/custom/mass_utility/js/mass_utility.homepage_background_image.js'), 'utf8');
  return html(`<script type="application/json" data-drupal-selector="drupal-settings-json">${JSON.stringify({ unrelatedSetting: 'preserved', homepage_background_images: images })}</script>
    <script src="/jquery.js"></script><script src="/settings.js"></script>
    <style>.ma__search-banner { height:200px; position:relative; background-size:cover; background-position:center } .ma__banner-credit { position:absolute; right:0; bottom:0 }</style>
    <section class="ma__search-banner" id="GUID935283478"><style></style><span>Search homepage</span></section>${homepageNewsFixture()}`,
  `document.body.classList.add('is-front'); Math.random = () => 0.999; ${renderer}`);
}

function homepageNewsFixture(version = 'original') {
  return `<section class="ma__stacked-row__section"><h2 id="news--updates">News &amp; updates</h2>
    <div class="ma__split-columns__container">${[0, 1, 2].map(index => `<div class="ma__split-columns__column"><div class="ma__rich-text" dir="auto">
      <div class="full-width embedded-entity" data-entity-uuid="${version}-${index}"><img class="ma__image" src="/${version}-${index}.svg" alt="${version} image ${index}"></div>
      <h3 id="${version}-title-${index}"><a href="/${version}-story-${index}"><span class="news-title">${version} headline ${index}</span><span class="ma__visually-hidden"> (external link)</span></a></h3>
      ${index === 0 ? `${version} summary ${index}` : `<p class="summary"><span>${version} summary ${index}</span> with <a href="/${version}-details-${index}">more information</a>.</p>`}
    </div></div>`).join('')}</div></section>`;
}

function serveHomepageScripts(request, response) {
  const files = { '/jquery.js': '../../docroot/core/assets/vendor/jquery/jquery.min.js', '/settings.js': '../../docroot/core/misc/drupalSettingsLoader.js' };
  if (!files[request.url]) return false;
  const file = path.join(__dirname, files[request.url]);
  if (!fs.existsSync(file)) {
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end(`Missing ${files[request.url]}; run composer install first.`);
    return true;
  }
  response.writeHead(200, { 'content-type': 'application/javascript' });
  response.end(fs.readFileSync(file, 'utf8'));
  return true;
}

test('homepage selects the first image path across reordered environments, retains responsive images and real credits, and advances after removal', async () => {
  const alpha = { image_url: 'https://z-prod.example.test/images/alpha.svg?itok=prod', image_url_mobile: 'https://z-prod.example.test/images/alpha-mobile.svg?itok=prod', image_location: '<span>Alpha &amp; Harbor</span>', image_credit: '<strong>Actual photographer</strong>' };
  const bravo = { ...alpha, image_url: 'https://a.example.test/images/bravo.svg', image_url_mobile: 'https://a.example.test/images/bravo-mobile.svg', image_location: 'Bravo location', image_credit: 'Bravo photographer' };
  const zulu = { ...bravo, image_url: 'https://a.example.test/images/zulu.svg', image_url_mobile: 'https://a.example.test/images/zulu-mobile.svg' };
  let images;
  handle = (request, response) => {
    if (serveHomepageScripts(request, response)) return true;
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(homepageFixture(images));
    return true;
  };
  const desktop = { ...viewport, width: 1024 };
  const phone = { label: 'phone', width: 360, height: 480 };
  const stageAlpha = { ...alpha, image_url: alpha.image_url.replace('prod', 'stage').replace('itok=prod', 'itok=stage'), image_url_mobile: alpha.image_url_mobile.replace('prod', 'stage').replace('itok=prod', 'itok=stage') };
  let previous;
  for (const [records, size, expected, isReference] of [
    [[zulu, bravo, alpha], desktop, alpha, true],
    [[stageAlpha, zulu, bravo], desktop, stageAlpha, false],
    [[bravo, stageAlpha, zulu], phone, stageAlpha, false],
    [[zulu, bravo], desktop, bravo, false]
  ]) {
    images = records;
    const scenario = { label: 'Homepage', url: `${origin}/page`, captureTimeout: 5000 };
    const screenshot = await capture(scenario, async page => {
      await ready(page, scenario, size);
      assert.equal(await page.evaluate(() => drupalSettings.homepage_background_images.length), 1);
      assert.equal(await page.evaluate(() => drupalSettings.unrelatedSetting), 'preserved');
      assert.equal(await page.locator('.ma__banner-credit__image-author').textContent(), expected.image_credit.replace(/<[^>]*>/g, ''));
      if (expected !== bravo) assert.equal(await page.locator('.ma__banner-credit__image-name').textContent(), 'Alpha & Harbor');
      const selected = size.width >= 801 ? expected.image_url : expected.image_url_mobile;
      assert.ok((await page.locator('.ma__search-banner').evaluate(banner => getComputedStyle(banner).backgroundImage)).includes(selected));
      const buffer = await page.screenshot({ fullPage: true });
      const png = PNG.sync.read(buffer);
      const offset = (190 * png.width + 10) * 4;
      assert.deepEqual([...png.data.subarray(offset, offset + 4)], [0, 128, 0, 255], 'The real background must be visible');
      return buffer;
    }, size, page => page.route('https://**.example.test/**', route => route.fulfill({ contentType: 'image/svg+xml', body: svg })), isReference);
    const selection = report('Homepage', size, isReference).state.homepageBanner;
    assert.equal(selection.state, 'ready');
    assert.equal(selection.path, new URL(expected.image_url).pathname);
    if (records[0] === stageAlpha) assertSameImage(screenshot, previous);
    previous = screenshot;
  }
});

test('homepage rejects empty image lists and captures a selected broken background without substituting another image', async () => {
  let images = [];
  handle = (request, response) => {
    if (serveHomepageScripts(request, response)) return true;
    if (request.url === '/page') { response.writeHead(200, { 'content-type': 'text/html' }); response.end(homepageFixture(images)); return true; }
    if (request.url === '/broken.svg') { response.writeHead(404); response.end(); return true; }
    return false;
  };
  const scenario = { label: 'Homepage', url: `${origin}/page`, captureTimeout: 4000 };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: homepage banner.*No homepage banner images/));
  assert.equal(report('Homepage').state.homepageBanner.state, 'error');
  images = [{ image_url: `${origin}/broken.svg`, image_url_mobile: `${origin}/broken.svg`, image_location: 'Actual location', image_credit: 'Actual credit' }];
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.ok((await page.screenshot({ fullPage: true })).length);
  });
  assert.equal(report('Homepage').outcome, 'ready');
  assert.ok(report('Homepage').imageErrors.some(image => image.source === `${origin}/broken.svg` && image.status === 404));
});

test('deterministic homepage selection does not change other scenarios or unrelated settings', async () => {
  const images = ['alpha', 'zulu'].map(name => ({ image_url: `${origin}/${name}.svg`, image_url_mobile: `${origin}/${name}-mobile.svg`, image_location: name, image_credit: `${name} photographer` }));
  handle = (request, response) => {
    if (serveHomepageScripts(request, response)) return true;
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' }); response.end(homepageFixture(images));
    return true;
  };
  const scenario = { label: 'other-banner', url: `${origin}/page`, captureTimeout: 4000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.evaluate(() => window.__backstopHomepageBanner), undefined);
    assert.equal(await page.evaluate(() => drupalSettings.homepage_background_images.length), 2);
    assert.equal(await page.locator('.ma__banner-credit__image-author').textContent(), 'zulu photographer');
  });
});

test('warmup retries transient failures, rejects unexpected 404s, and accepts expected 404s', async () => {
  const context = await browser.newContext();
  try {
    let requests = 0;
    handle = (request, response) => {
      requests++;
      response.writeHead(requests < 3 ? 503 : 200);
      response.end();
      return true;
    };
    await readiness.warmup(context, origin, 200, { delay: 1 });
    assert.equal(requests, 3);
    requests = 0;
    handle = (request, response) => { requests++; response.writeHead(404); response.end(); return true; };
    await assert.rejects(readiness.warmup(context, origin, 200, { delay: 1 }), /received 404/);
    assert.equal(requests, 1);
    await readiness.warmup(context, origin, 404, { delay: 1 });
    handle = (request, response) => { response.writeHead(500); response.end(); return true; };
    await assert.rejects(readiness.warmup(context, origin, 404, { delay: 1 }), /received 500/);
  } finally { await context.close(); }
});

test('warmup maxWait bounds the whole wait, including hanging requests, and reports the last real answer', async () => {
  const context = await browser.newContext();
  try {
    let requests = 0;
    handle = (request, response) => {
      // The first request gets a 503, the following ones never answer.
      if (++requests === 1) { response.writeHead(503); response.end(); }
      return true;
    };
    let started = Date.now();
    await assert.rejects(
      readiness.warmup(context, origin, 200, { attempts: Infinity, delay: 10, maxDelay: 20, maxWait: 700, timeout: 300 }),
      /not ready within 0\.7s\. Expected HTTP 200, received 503/,
    );
    assert.ok(Date.now() - started < 1500, `Waited ${Date.now() - started}ms`);
    assert.ok(requests >= 3, 'A hanging request must be retried within the limit');

    // The deadline also cuts off a request with a longer timeout of its own.
    handle = () => true;
    started = Date.now();
    await assert.rejects(
      readiness.warmup(context, origin, 200, { attempts: Infinity, delay: 10, maxDelay: 20, maxWait: 400, timeout: 15000 }),
      /not ready within 0\.4s\. Warmup request failed \(TimeoutError\)/,
    );
    assert.ok(Date.now() - started < 1500, `Waited ${Date.now() - started}ms`);
  } finally {
    await context.close();
  }
});

test('authentication survives absolute redirects in warmup and browser navigation without reaching another origin', async () => {
  // Reserved URL characters must reach the server unchanged.
  const credentials = { LOWER_ENVIR_AUTH_USER: 'fixture%40@user', LOWER_ENVIR_AUTH_PASS: 'fixture:%#/?pass' };
  const authorization = `Basic ${Buffer.from(`${credentials.LOWER_ENVIR_AUTH_USER}:${credentials.LOWER_ENVIR_AUTH_PASS}`).toString('base64')}`;
  const previous = Object.fromEntries(Object.keys(credentials).map(name => [name, process.env[name]]));
  Object.assign(process.env, credentials);
  const authenticatedPaths = [];
  const foreignHeaders = [];
  const foreign = http.createServer((request, response) => {
    foreignHeaders.push(request.headers.authorization);
    response.writeHead(401, { 'www-authenticate': 'Basic realm="Other origin"' }); response.end();
  });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  handle = (request, response) => {
    if (!['/auth-start', '/auth-final'].includes(request.url)) return false;
    if (request.headers.authorization !== authorization) {
      response.writeHead(401, { 'www-authenticate': 'Basic realm="Protected fixture"' }); response.end(); return true;
    }
    authenticatedPaths.push(request.url);
    if (request.url === '/auth-start') { response.writeHead(301, { location: `${origin}/auth-final` }); response.end(); }
    else { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html('<h1>Protected content</h1>')); }
    return true;
  };
  try {
    const scenario = { label: 'protected-redirect', url: `${origin}/auth-start`, httpAuth: true, captureTimeout: 5000 };
    await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.locator('h1').textContent(), 'Protected content');
      assert.ok(authenticatedPaths.filter(path => path === '/auth-final').length >= 2, 'Both warmup and browser must follow the authenticated redirect');
      const response = await page.context().request.get(`http://127.0.0.1:${foreign.address().port}/`);
      assert.equal(response.status(), 401);
      await response.dispose();
    });
    assert.ok(foreignHeaders.length);
    assert.ok(foreignHeaders.every(value => value === undefined), 'Credentials must stay scoped to their origin');
    assert.equal(report(scenario.label).outcome, 'ready');
    assert.doesNotMatch(JSON.stringify(report(scenario.label)), /fixture%40|fixture:%/);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise(resolve => foreign.close(resolve));
  }
});

test('credentials go with the first request when the target answers 503 instead of a 401 challenge', async () => {
  // stage.mass.gov answers unauthenticated CircleCI requests with 503.
  const credentials = { LOWER_ENVIR_AUTH_USER: 'fixture-user', LOWER_ENVIR_AUTH_PASS: 'fixture-pass' };
  const authorization = `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}`;
  const previous = Object.fromEntries(Object.keys(credentials).map(name => [name, process.env[name]]));
  Object.assign(process.env, credentials);
  const seen = [];
  const foreignHeaders = [];
  const foreign = http.createServer((request, response) => {
    foreignHeaders.push(request.headers.authorization);
    response.writeHead(200, { 'content-type': 'image/svg+xml' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  handle = (request, response) => {
    if (request.url !== '/edge-503') return false;
    seen.push(request.headers.authorization === authorization);
    if (request.headers.authorization !== authorization) { response.writeHead(503); response.end(); return true; }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<h1>Stage content</h1><img alt="" src="http://127.0.0.1:${foreign.address().port}/pixel.svg">`));
    return true;
  };
  try {
    const scenario = { label: 'edge-503', url: `${origin}/edge-503`, httpAuth: true, captureTimeout: 5000 };
    await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.locator('h1').textContent(), 'Stage content');
    });
    assert.ok(seen.length >= 2, 'Both warmup and browser navigation must reach the page');
    assert.ok(seen.every(Boolean), 'Every request to the target origin must carry the credentials');
    assert.ok(foreignHeaders.length, 'The page must load a resource from another origin');
    assert.ok(foreignHeaders.every(value => value === undefined), 'Credentials must not reach another origin');
    assert.equal(report(scenario.label).outcome, 'ready');
    assert.doesNotMatch(JSON.stringify(report(scenario.label)), /fixture-pass|Basic /);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise(resolve => foreign.close(resolve));
  }
});

// Sets the fixture credentials for one test and restores the environment.
async function withCredentials(values, task) {
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { return await task(); } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('credentials never follow a target-origin redirect to another origin, for documents and images', async () => {
  const authorization = `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}`;
  const foreignRequests = [];
  const foreign = http.createServer((request, response) => {
    foreignRequests.push({ url: request.url, authorization: request.headers.authorization });
    if (request.url === '/style.css') { response.writeHead(200, { 'content-type': 'text/css' }); response.end('body { margin: 0 }'); return; }
    if (request.url === '/pixel.svg') { response.writeHead(200, { 'content-type': 'image/svg+xml' }); response.end(svg); return; }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<h1>Landing page on another origin</h1>'));
  });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const foreignOrigin = `http://127.0.0.1:${foreign.address().port}`;
  const targetRequests = [];
  handle = (request, response) => {
    if (!['/doc-redirect', '/image-page', '/img-redirect'].includes(request.url)) return false;
    targetRequests.push({ url: request.url, authorization: request.headers.authorization, cookie: request.headers.cookie || '', bypass: request.headers['mass-bypass-rate-limit'] });
    if (request.headers.authorization !== authorization) { response.writeHead(503); response.end(); return true; }
    if (request.url === '/doc-redirect') { response.writeHead(302, { location: `${foreignOrigin}/landing` }); response.end(); return true; }
    if (request.url === '/img-redirect') { response.writeHead(302, { location: `${foreignOrigin}/pixel.svg` }); response.end(); return true; }
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'fixture-session=1; Path=/; HttpOnly' });
    response.end(html('<img id="redirected" width="80" height="20" src="/img-redirect">'));
    return true;
  };
  const previousBypass = process.env.MASS_BYPASS_RATE_LIMIT;
  process.env.MASS_BYPASS_RATE_LIMIT = 'fixture-bypass';
  try {
    await withCredentials({ LOWER_ENVIR_AUTH_USER: 'fixture-user', LOWER_ENVIR_AUTH_PASS: 'fixture-pass' }, async () => {
      const documentScenario = { label: 'cross-origin-document-redirect', url: `${origin}/doc-redirect`, httpAuth: true, captureTimeout: 5000 };
      await capture(documentScenario, async page => {
        await ready(page, documentScenario, viewport);
        assert.equal(await page.locator('h1').textContent(), 'Landing page on another origin');
        assert.equal(page.url(), `${foreignOrigin}/landing`);
      });
      assert.equal(report(documentScenario.label).outcome, 'ready');
      const imageScenario = { label: 'cross-origin-image-redirect', url: `${origin}/image-page`, httpAuth: true, captureTimeout: 5000 };
      await capture(imageScenario, async page => {
        await ready(page, imageScenario, viewport);
        assert.equal(await page.locator('#redirected').evaluate(image => image.complete && image.naturalWidth > 0), true);
      });
      assert.equal(report(imageScenario.label).outcome, 'ready');
    });
    assert.ok(foreignRequests.some(request => request.url === '/landing'), 'The browser must follow the document redirect');
    assert.ok(foreignRequests.some(request => request.url === '/pixel.svg'), 'The browser must follow the image redirect');
    assert.deepEqual(foreignRequests.filter(request => request.authorization !== undefined), [], 'Credentials must never reach another origin');
    // The target origin gets the credentials, the rate limit bypass header and
    // the cookies set by the capture and by the site.
    assert.ok(targetRequests.length >= 4);
    assert.ok(targetRequests.every(request => request.authorization === authorization && request.bypass === 'fixture-bypass' && request.cookie.includes('im-bypass=true')));
    assert.ok(targetRequests.some(request => request.url === '/img-redirect' && request.cookie.includes('fixture-session=1')), 'Cookies set by the site must be sent back');
  } finally {
    if (previousBypass === undefined) delete process.env.MASS_BYPASS_RATE_LIMIT;
    else process.env.MASS_BYPASS_RATE_LIMIT = previousBypass;
    await new Promise(resolve => foreign.close(resolve));
  }
});

test('a redirect within the target origin is loaded again with credentials when the edge rejects the unauthenticated hop', async () => {
  // stage.mass.gov answers every unauthenticated request with 503, and
  // Playwright does not route redirect hops, so the browser's hop fails.
  const authorization = `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}`;
  const requests = [];
  handle = (request, response) => {
    if (!['/old-alias', '/new-alias'].includes(request.url)) return false;
    requests.push({ url: request.url, authenticated: request.headers.authorization === authorization });
    if (request.headers.authorization !== authorization) { response.writeHead(503); response.end(); return true; }
    if (request.url === '/old-alias') { response.writeHead(301, { location: '/new-alias' }); response.end(); return true; }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<h1>Final alias</h1>'));
    return true;
  };
  const scenario = { label: 'same-origin-redirect-503', url: `${origin}/old-alias`, httpAuth: true, captureTimeout: 5000 };
  await withCredentials({ LOWER_ENVIR_AUTH_USER: 'fixture-user', LOWER_ENVIR_AUTH_PASS: 'fixture-pass' }, () => capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('h1').textContent(), 'Final alias');
    assert.equal(page.url(), `${origin}/new-alias`);
  }));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.navigation.status, 200);
  assert.deepEqual(result.credentialRedirects, [{ type: 'document', from: `${origin}/old-alias`, to: `${origin}/new-alias` }]);
  assert.ok(requests.some(request => request.url === '/new-alias' && !request.authenticated), 'The hop itself goes without credentials');
  assert.ok(requests.some(request => request.url === '/new-alias' && request.authenticated), 'The reload carries them');
});

test('browser navigation is checked independently of warmup and can recover from a transient 500', async () => {
  let requests = 0;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    requests++;
    response.writeHead(requests === 2 ? 500 : 200, { 'content-type': 'text/html' });
    response.end(html());
    return true;
  };
  const scenario = { label: 'navigation', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await readiness.guard(page, scenario, async () => {
      await readiness.navigation(page, scenario, { delay: 1 });
      return { status: 'checked' };
    });
  });
  assert.equal(requests, 3);
  assert.equal(report('navigation').navigation.status, 200);
});

test('delayed images, responsive sources, backgrounds and lazy loading settle reproducibly at both viewport sizes', async () => {
  handle = (request, response) => {
    if (request.url === '/delayed.svg') {
      setTimeout(() => { response.writeHead(200, { 'content-type': 'image/svg+xml' }); response.end(svg); }, 300);
      return true;
    }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="banner"></div><img id="responsive" width="160" height="40" src="/initial.svg"><div style="height:1400px"></div><img id="lazy" loading="lazy" width="160" height="40" src="/delayed.svg">', "setTimeout(() => { document.querySelector('#responsive').src = '/final.svg'; }, 500)"));
    return true;
  };
  const scenario = { label: 'assets', url: `${origin}/page`, captureTimeout: 10000 };
  for (const size of [viewport, { label: 'phone', width: 360, height: 480 }]) {
    let previous;
    for (let run = 0; run < 2; run++) {
      const screenshot = await capture(scenario, async page => {
        await ready(page, scenario, size);
        assert.equal(await page.evaluate(() => scrollY), 0);
        return page.screenshot({ fullPage: true });
      }, size);
      const result = report('assets', size);
      assert.equal(result.outcome, 'ready');
      assert.ok(result.state.images.every(image => image.state === 'ready'));
      assert.ok(result.state.images.some(image => image.source.endsWith('/final.svg')));
      assert.ok(result.state.images.some(image => image.source.endsWith('/delayed.svg')));
      assert.equal(result.state.banners[0].size, 'cover');
      if (previous) assertSameImage(screenshot, previous);
      previous = screenshot;
    }
  }
});

test('missing CSS is a readiness failure with HTTP diagnostics', async () => {
  handle = (request, response) => {
    if (request.url === '/page') {
      response.writeHead(200, { 'content-type': 'text/html' }); response.end(html()); return true;
    }
    if (request.url === '/style.css') { response.writeHead(404); response.end(); return true; }
    return false;
  };
  // The failure is immediate; the long deadline only keeps slow CI from
  // timing out before the stylesheet check.
  const scenario = { label: 'missing-css', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: stylesheets\] Stylesheet failed: .*\(HTTP 404\)/));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'readiness-failure');
  assert.deepEqual(result.retries, [], 'An HTTP error is not retried');
  assert.ok(result.requests.some(request => request.type === 'stylesheet' && request.status === 404));
});

test('a stylesheet that fails with a network error gets one more attempt on a reloaded page', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<p>Styled</p>'));
    return true;
  };
  let stylesheets = 0;
  const scenario = { label: 'network-css', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, page => ready(page, scenario, viewport), viewport,
    page => page.route('**/style.css', route => ++stylesheets === 1 ? route.abort('connectionreset') : route.fallback()));
  assert.equal(stylesheets, 2);
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.retries.length, 1);
  assert.equal(result.retries[0].stage, 'stylesheets');
  assert.match(result.retries[0].error, /net::ERR_/);
});

test('readiness leaves responsive fallback URLs, source rules, crop and layout unchanged', async () => {
  const requests = new Map();
  handle = (request, response) => {
    if (request.url.endsWith('.svg')) {
      requests.set(request.url, (requests.get(request.url) || 0) + 1);
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.end(request.url === '/final-wide.svg' ? svg.replace(/green/g, 'blue') : svg);
      return true;
    }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<picture><source media="(min-width:801px)" srcset="/wide.svg 1x"><img id="hero" src="/small.svg" width="300" height="100" style="object-fit:cover;object-position:25% 50%;visibility:visible!important"></picture><img id="density" src="/small.svg" srcset="/density.svg 1x" width="160" height="40">', "setTimeout(() => { document.querySelector('source').srcset = '/final-wide.svg 1x'; }, 500);"));
    return true;
  };
  const scenario = { label: 'responsive-paint', url: `${origin}/page`, captureTimeout: 5000 };
  for (const size of [{ ...viewport, width: 1024 }, { label: 'phone', width: 360, height: 480 }]) {
    requests.clear();
    await capture(scenario, async page => {
      const original = await page.locator('#hero').boundingBox();
      await ready(page, scenario, size);
      assert.deepEqual(await page.locator('#hero').boundingBox(), original);
      assert.deepEqual(await page.locator('#hero').evaluate(image => [image.style.visibility, image.style.getPropertyPriority('visibility')]), ['visible', 'important']);
      assert.equal(await page.locator('source').getAttribute('media'), '(min-width:801px)');
      assert.equal(await page.locator('source').getAttribute('srcset'), '/final-wide.svg 1x');
      assert.equal(await page.locator('#density').getAttribute('srcset'), '/density.svg 1x');
      assert.equal(await page.locator('#density').evaluate(image => image.src), `${origin}/small.svg`);
      const expected = size.width >= 801 ? '/final-wide.svg' : '/small.svg';
      assert.equal(await page.locator('#hero').evaluate(image => image.src), `${origin}/small.svg`);
      const png = PNG.sync.read(await page.screenshot({ fullPage: true }));
      const offset = ((Math.round(original.y) + 50) * png.width + Math.round(original.x) + 50) * 4;
      assert.deepEqual([...png.data.subarray(offset, offset + 4)], size.width >= 801 ? [0, 0, 255, 255] : [0, 128, 0, 255]);
      assert.equal(requests.get(expected), 1);
    }, size);
    const image = report(scenario.label, size).state.images.find(image => image.element === 'hero');
    assert.equal(image.fallbackSource, `${origin}/small.svg`);
    assert.equal(image.fit, 'cover');
    assert.equal(image.position, '25% 50%');
  }
});

test('picture media choices survive a capture-time viewport shrink without changing image URLs, density, crop or layout', async () => {
  handle = (request, response) => {
    if (request.url.endsWith('.svg')) {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.end(request.url === '/wide.svg' ? svg.replace(/green/g, 'blue') : svg);
      return true;
    }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<picture><source media="(min-width:801px)" srcset="/wide.svg 1x"><img id="hero" src="/small.svg" width="300" height="100" style="object-fit:cover;object-position:25% 50%"></picture><picture><source media="(min-width:801px)" srcset="/double.svg 2x"><img id="density" src="/small.svg" width="160" height="40"></picture><div style="height:1800px"></div>'));
    return true;
  };
  for (const size of [{ ...viewport, width: 1024 }, { label: 'phone', width: 360, height: 480 }]) {
    const scenario = { label: 'picture-capture', url: `${origin}/page`, captureTimeout: 5000 };
    const state = page => page.evaluate(() => [...document.images].map(image => ({
      markup: image.parentElement.outerHTML, source: image.currentSrc, width: image.naturalWidth,
      box: JSON.stringify(image.getBoundingClientRect())
    })));
    let calls = 0;
    await capture(scenario, async page => {
      await ready(page, scenario, size);
      const before = await state(page);
      const png = PNG.sync.read(await page.screenshot({ fullPage: true }));
      await page.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
      assert.deepEqual(await state(page), before, 'Original markup, selection and geometry must be restored');
      const offset = (50 * png.width + 50) * 4;
      assert.deepEqual([...png.data.subarray(offset, offset + 4)], size.width >= 801 ? [0, 0, 255, 255] : [0, 128, 0, 255]);
      assert.equal(calls, 1, 'No preliminary screenshots');
    }, size, async page => {
      const screenshot = page.screenshot.bind(page);
      page.screenshot = async options => {
        calls++;
        const selected = await page.locator('img').evaluateAll(images => images.map(image => [image.currentSrc, image.naturalWidth]));
        assert.deepEqual(await page.locator('source').evaluateAll(sources => sources.map(source => source.media)), [size.width >= 801 ? 'all' : 'not all', size.width >= 801 ? 'all' : 'not all']);
        await page.setViewportSize({ width: 1, height: 1 });
        await page.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
        assert.deepEqual(await page.locator('img').evaluateAll(images => images.map(image => [image.currentSrc, image.naturalWidth])), selected);
        await page.setViewportSize({ width: size.width, height: size.height });
        return screenshot(options);
      };
    });
  }
});

test('picture media queries are restored after a screenshot error and viewport captures remain untouched', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<picture><source media="(min-width:1px)" srcset="/wide.svg"><img src="/small.svg" width="100" height="40"></picture>'));
    return true;
  };
  const failure = new Error('Screenshot failed');
  const result = Buffer.from('viewport screenshot');
  const scenario = { label: 'failed-picture-capture', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.screenshot({ fullPage: false }), result);
    await assert.rejects(page.screenshot({ fullPage: true }), error => error === failure);
    assert.equal(await page.locator('source').getAttribute('media'), '(min-width:1px)');
  }, viewport, async page => {
    page.screenshot = async options => {
      assert.equal(await page.locator('source').getAttribute('media'), options.fullPage ? 'all' : '(min-width:1px)');
      if (options.fullPage) throw failure;
      return result;
    };
  });
});

test('CI preflight requires consecutive successful stylesheet checks after a failed stylesheet', async () => {
  let stylesheets = 0;
  handle = (request, response) => {
    if (request.url === '/') { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html()); return true; }
    if (request.url === '/style.css') {
      stylesheets++;
      response.writeHead(stylesheets === 1 ? 404 : 200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
      response.end('body { color: black; }');
      return true;
    }
    return false;
  };
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(__dirname, 'preflight.js'), '--target=tugboat', `--tugboat=${origin}`]);
  assert.equal(stylesheets, 3, stderr);
  assert.match(stderr, /Preflight attempt 1 failed at the stylesheets check: Error: Stylesheet failed: http:\/\/127\.0\.0\.1:\d+\/style\.css \(HTTP 404\)/);
  assert.match(stdout, /two consecutive document and stylesheet checks/);
});

test('preflight waits while the target answers 503 after a deploy, and fails at once on a non-transient status', async () => {
  let documents = 0;
  handle = (request, response) => {
    if (request.url === '/') {
      documents++;
      if (documents <= 4) { response.writeHead(503); response.end('Service Unavailable'); return true; }
      response.writeHead(200, { 'content-type': 'text/html' }); response.end(html()); return true;
    }
    return false;
  };
  const run = warmup => promisify(execFile)(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'preflight.js'))})({ warmup: ${JSON.stringify(warmup)} }).catch(error => { console.error(error.message); process.exitCode = 1; });`, '--', '--target=tugboat', `--tugboat=${origin}`]);
  // The default three warmup attempts give up while the site still answers 503.
  await assert.rejects(run({ attempts: 3, delay: 10 }), error => { assert.match(error.stderr, /received 503/); return true; });
  documents = 0;
  const { stdout, stderr } = await run({ attempts: 8, delay: 10, maxDelay: 20 });
  assert.match(stdout, /two consecutive document and stylesheet checks/, stderr);
  assert.equal((stderr.match(/Warmup attempt \d+ failed/g) || []).length, 4);
  documents = 0;
  handle = (request, response) => {
    if (request.url !== '/') return false;
    documents++;
    response.writeHead(404); response.end();
    return true;
  };
  await assert.rejects(run({ attempts: 8, delay: 10, maxDelay: 20 }), error => { assert.match(error.stderr, /received 404/); return true; });
  assert.equal(documents, 1, 'A non-transient status must not be retried');
});

test('a hanging stylesheet uses up one preflight check instead of the whole preflight', async () => {
  let stylesheets = 0;
  let hanging;
  handle = (request, response) => {
    // No scripts, so the hanging stylesheet does not delay DOMContentLoaded.
    if (request.url === '/') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body>Home</body></html>'); return true; }
    if (request.url === '/style.css') {
      if (++stylesheets === 1) { hanging = response; return true; }
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
      response.end('body { color: black; }');
      return true;
    }
    return false;
  };
  const script = `require(${JSON.stringify(path.join(__dirname, 'preflight.js'))})({ stylesheetTimeout: 500 }).catch(error => { console.error(error.message); process.exitCode = 1; });`;
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['-e', script, '--', '--target=tugboat', `--tugboat=${origin}`]);
    assert.match(stderr, /Preflight attempt 1 failed at the stylesheets check: TimeoutError: Stylesheets did not finish loading within 500ms/);
    assert.equal(stylesheets, 3, stderr);
    assert.match(stdout, /two consecutive document and stylesheet checks/);
  } finally { hanging?.end(); }
});

test('a failed reload for the retry is logged and the first failure is reported', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="csv-table">Loading CSV</div>'));
    return true;
  };
  let documents = 0;
  const scenario = { label: 'failed-retry-reload', url: `${origin}/page`, captureTimeout: 3000 };
  const lines = await warnings(() => capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /\[Readiness: CSV tables\] Capture readiness exceeded 3000ms/),
    viewport, page => page.route(`${origin}/page`, route => ++documents > 1 ? route.abort('failed') : route.fallback())));
  assert.ok(lines.some(line => /failed-retry-reload: the reload for the retry failed \(.*net::ERR_FAILED.*\); reporting the first failure/.test(line)), lines.join('\n'));
  assert.equal(report(scenario.label).outcome, 'readiness-failure');
});

test('confirmed broken images remain in full-page captures while other images and layout finish settling', async () => {
  let delayedResponse;
  handle = (request, response) => {
    if (request.url === '/page') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(html('<img id="delayed" width="160" height="40" src="/delayed.svg"><div id="spacer" style="height:1200px"></div><img id="broken" width="100" height="40" src="/broken.svg" alt="Missing image"><img id="invalid" width="100" height="40" src="/invalid.svg"><div id="background" style="height:40px;background-image:url(/broken.svg)"></div>',
        'document.querySelector("#delayed").onload = () => setTimeout(() => document.querySelector("#spacer").style.height = "1400px", 250)'));
      return true;
    }
    if (request.url === '/broken.svg') { response.writeHead(404); response.end(); return true; }
    if (request.url === '/invalid.svg') { response.writeHead(200, { 'content-type': 'image/svg+xml' }); response.end('Not a valid image'); return true; }
    if (request.url === '/delayed.svg') { delayedResponse = response; return true; }
    return false;
  };
  const scenario = { label: 'broken-image', url: `${origin}/page`, captureTimeout: 10000 };
  let previous;
  for (const isReference of [true, false]) {
    const screenshot = await capture(scenario, async page => {
      let settled = false;
      const pending = ready(page, scenario, viewport).then(() => { settled = true; });
      try {
        await page.waitForFunction(() => document.querySelector('#broken').complete && !document.querySelector('#broken').naturalWidth);
        await page.waitForTimeout(1300);
        assert.equal(settled, false, 'A broken image must not bypass an image still loading');
      } finally {
        delayedResponse.writeHead(200, { 'content-type': 'image/svg+xml' });
        delayedResponse.end(svg);
        await pending;
      }
      assert.equal(await page.locator('#spacer').evaluate(element => element.offsetHeight), 1400);
      assert.deepEqual(await page.locator('#broken').evaluate(image => ({ source: image.getAttribute('src'), alt: image.alt, complete: image.complete, natural: image.naturalWidth })),
        { source: '/broken.svg', alt: 'Missing image', complete: true, natural: 0 });
      assert.equal(await page.locator('#delayed').evaluate(image => image.complete && image.naturalWidth > 0), true);
      const screenshot = await page.screenshot({ fullPage: true });
      const broken = await page.locator('#broken').boundingBox();
      assert.ok(broken.y > viewport.height);
      assert.ok(PNG.sync.read(screenshot).height >= broken.y + broken.height);
      return screenshot;
    }, viewport, async () => {}, isReference);
    const result = report(scenario.label, viewport, isReference);
    assert.equal(result.outcome, 'ready');
    assert.deepEqual(result.imageErrors.map(image => [image.element, image.status]), [['broken', 404], ['invalid', undefined], ['background', 404]]);
    assert.ok(result.imageErrors.every(image => image.error === 'Image failed to load or decode'));
    if (previous) assertSameImage(screenshot, previous, 'Identical broken images in both environments should produce identical screenshots');
    previous = screenshot;
  }
});

test('a confirmed broken image does not allow a pending image to bypass the readiness deadline', async () => {
  let pendingResponse;
  handle = (request, response) => {
    if (request.url === '/page') { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html('<img width="100" height="40" src="/broken.svg"><img width="100" height="40" src="/pending.svg">')); return true; }
    if (request.url === '/broken.svg') { response.writeHead(404); response.end(); return true; }
    if (request.url === '/pending.svg') { pendingResponse = response; return true; }
    return false;
  };
  const scenario = { label: 'pending-with-broken-image', url: `${origin}/page`, captureTimeout: 2500, captureRetries: 0 };
  try {
    await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: images, fonts, Tableau and layout\] Capture readiness exceeded 2500ms/));
  } finally { pendingResponse?.end(); }
  const result = report(scenario.label);
  assert.equal(result.outcome, 'readiness-failure');
  assert.ok(result.state.images.some(image => image.source.endsWith('/pending.svg') && image.state === 'loading'));
  assert.equal(result.imageErrors[0].status, 404);
});

test('an expected 404 succeeds, but an actual 500 cannot be captured as the 404 page', async () => {
  let requests = 0;
  let failNavigation = false;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    requests++;
    response.writeHead(failNavigation && requests > 1 ? 500 : 404, { 'content-type': 'text/html' });
    response.end(html());
    return true;
  };
  const scenario = { label: '404', expectedStatus: 404, url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, page => ready(page, scenario, viewport));
  assert.equal(report('404').outcome, 'ready');
  requests = 0;
  failNavigation = true;
  await capture(scenario, async page => {
    await assert.rejects(readiness.guard(page, scenario, () => readiness.navigation(page, scenario, { delay: 1 })), /received 500/);
  });
  assert.equal(report('404').outcome, 'readiness-failure');
});

test('v2 uses FirstInteractive even when there is no spinner and preserves the original callback', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma_tableau_container"><div id="viz">Chart</div></div>', `
      var tableau = {};
      tableau.Viz = function (element, url, options) { setTimeout(() => options.onFirstInteractive(), 700); };
      new tableau.Viz(document.querySelector('#viz'), 'fixture', { onFirstInteractive() { window.callbackCalled = true; } });
    `));
    return true;
  };
  const scenario = { label: 'tableau-v2', url: `${origin}/page`, captureTimeout: 4000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.evaluate(() => window.callbackCalled), true);
  });
  assert.equal(report(scenario.label).state.tableaus[0].state, 'ready');
});

test('lazy v3 waits for every non-bubbling FirstInteractive event, and stuck visualizations become placeholders', async () => {
  let interactive = true;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma_tableau_container"><tableau-viz>First</tableau-viz></div><div style="height:1200px"></div><div class="ma_tableau_container"><div id="lazy-viz">Second</div></div>', `
      const observer = new IntersectionObserver(entries => entries.forEach(entry => {
        if (entry.isIntersecting) {
          observer.unobserve(entry.target);
          const viz = document.createElement('tableau-viz');
          entry.target.replaceChildren(viz);
          ${interactive ? "setTimeout(() => viz.dispatchEvent(new Event('firstinteractive')), 300);" : ''}
        }
      }));
      observer.observe(document.querySelector('#lazy-viz'));
      ${interactive ? "setTimeout(() => document.querySelector('tableau-viz').dispatchEvent(new Event('firstinteractive')), 400);" : ''}
    `));
    return true;
  };
  const scenario = { label: 'tableau-v3', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, page => ready(page, scenario, viewport));
  assert.deepEqual(report(scenario.label).state.tableaus.map(viz => viz.state), ['ready', 'ready']);
  interactive = false;
  scenario.tableauTimeout = 800;
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('[data-backstop-tableau-placeholder]').count(), 2);
  });
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.state.tableaus.map(viz => viz.state), ['placeholder', 'placeholder']);
  assert.deepEqual(result.embedFailures.map(failure => [failure.type, failure.reason]), [['tableau', 'timeout'], ['tableau', 'timeout']]);
});

test('a Tableau load error becomes a placeholder, while a failure message rendered by the site stays visible', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div id="broken" class="ma_tableau_container" style="width:300px;height:100px"><tableau-viz src="https://tableau.example.test/views/broken">Chart</tableau-viz></div>' +
      '<div id="message" class="ma_tableau_container" style="width:300px;height:100px"><div class="ma_tableau_placeholder"><div class="ma_tableau_error">This visualization could not be loaded.</div></div></div>' +
      '<div id="working" class="ma_tableau_container" style="width:300px;height:100px"><tableau-viz>Working</tableau-viz></div>', `
      setTimeout(() => {
        document.querySelector('#broken tableau-viz').dispatchEvent(new Event('vizloaderror'));
        document.querySelector('#working tableau-viz').dispatchEvent(new Event('firstinteractive'));
      }, 300);
    `));
    return true;
  };
  const scenario = { label: 'tableau-errors', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    const placeholder = page.locator('[data-backstop-tableau-placeholder]');
    assert.equal(await placeholder.count(), 1);
    assert.deepEqual(await placeholder.boundingBox(), await page.locator('#broken').boundingBox());
    assert.equal(await page.locator('#message .ma_tableau_error').isVisible(), true);
  });
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.state.tableaus.map(viz => viz.state), ['placeholder', 'site-error', 'ready']);
  assert.deepEqual(result.embedFailures, [
    { type: 'tableau', source: 'https://tableau.example.test/views/broken', reason: 'error' },
    { type: 'tableau', source: `${origin}/page`, reason: 'site-error' }
  ]);
});

test('the Tableau deadline counts time without progress, so visualizations that load one after another all finish', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html([1, 2, 3].map(index => `<div class="ma_tableau_container"><tableau-viz id="viz-${index}">Chart ${index}</tableau-viz></div>`).join(''), `
      [1, 2, 3].forEach(index => setTimeout(() => document.querySelector('#viz-' + index).dispatchEvent(new Event('firstinteractive')), index * 600));
    `));
    return true;
  };
  // Together the charts take longer than tableauTimeout; no gap between two
  // of them does.
  const scenario = { label: 'tableau-progress', url: `${origin}/page`, captureTimeout: 6000, tableauTimeout: 1000 };
  await capture(scenario, page => ready(page, scenario, viewport));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.state.tableaus.map(viz => viz.state), ['ready', 'ready', 'ready']);
  assert.deepEqual(result.embedFailures, []);
});

test('a Tableau visualization the site never starts fails the capture, unless the Tableau API is missing or a stuck one holds the queue', async () => {
  let content;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(content));
    return true;
  };
  const placeholder = name => `<div class="ma_tableau_container tableau-connected-apps" style="width:300px;height:100px"><div class="ma_tableau_placeholder" data-tableau-url="https://tableau.example.test/views/${name}" data-token-url="/token"></div></div>`;
  const api = "<script>customElements.define('tableau-viz', class extends HTMLElement {});</script>";
  const scenario = { label: 'tableau-never-started', url: `${origin}/page`, captureTimeout: 5000, tableauTimeout: 500 };
  // The API is there, but nothing replaces the placeholder: our loader failed.
  content = placeholder('never') + api;
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: images, fonts, Tableau and layout\] Tableau visualizations never started .*tableau\.example\.test\/views\/never/));
  const failure = report(scenario.label);
  assert.equal(failure.outcome, 'readiness-failure');
  assert.deepEqual(failure.retries, [], 'A first-party failure is not retried');
  assert.equal(failure.state.tableaus[0].started, false);
  // Without the API (public.tableau.com did not load) it is a third-party failure.
  content = placeholder('never');
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('[data-backstop-tableau-placeholder]').count(), 1);
  });
  let result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.embedFailures, [{ type: 'tableau', source: 'https://tableau.example.test/views/never', reason: 'api-unavailable' }]);
  // A visualization that started and is stuck holds the queue behind it.
  content = placeholder('stuck').replace(/<div class="ma_tableau_placeholder"[^>]*><\/div>/, '<tableau-viz src="https://tableau.example.test/views/stuck"></tableau-viz>') + placeholder('queued') + api;
  await capture(scenario, page => ready(page, scenario, viewport));
  result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.embedFailures.map(failure => [failure.source, failure.reason]), [
    ['https://tableau.example.test/views/stuck', 'timeout'],
    ['https://tableau.example.test/views/queued', 'timeout']
  ]);
});

test('removing a Tableau placeholder during a failed token fetch does not stop the next visualization loading', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div id="removed" class="ma_tableau_container"><div id="first" class="ma_tableau_placeholder" data-token-url="/first"></div></div><div id="retained" class="ma_tableau_container"><div id="second" class="ma_tableau_placeholder" data-token-url="/second"></div></div>'));
    return true;
  };
  const scenario = { label: 'removed-tableau', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await page.evaluate(() => {
      window.Drupal = { behaviors: {}, t: text => text };
      window.drupalSettings = { massTableau: { lazy: false, settleDelay: 0 } };
      window.once = (id, selector, context) => [...context.querySelectorAll(selector)];
      window.fetch = url => url === '/first'
        ? new Promise(resolve => { window.failFirstToken = () => resolve({ ok: false, status: 503 }); })
        : Promise.resolve({ ok: true, json: async () => ({ token: 'fixture-token' }) });
      customElements.define('tableau-viz', class extends HTMLElement {
        connectedCallback() { setTimeout(() => this.dispatchEvent(new Event('firstinteractive')), 0); }
      });
    });
    await page.addScriptTag({ path: path.join(__dirname, '../../docroot/themes/custom/mass_theme/overrides/js/tableau_token_handler.js') });
    await page.evaluate(() => Drupal.behaviors.tableauTokenHandler.attach(document));
    await page.waitForFunction(() => typeof window.failFirstToken === 'function');
    await page.evaluate(() => { document.querySelector('#first').remove(); window.failFirstToken(); });
    await page.waitForFunction(() => document.querySelector('#retained').dataset.tableauState === 'ready', undefined, { timeout: 2000 });
    await page.locator('#removed').evaluate(element => element.remove());
    await ready(page, scenario, viewport);
  });
  assert.equal(report(scenario.label).outcome, 'ready');
  assert.deepEqual(report(scenario.label).errors, []);
});

test('diagnostics remove URL credentials and repeated sensitive query parameters', () => {
  const page = { on() {} };
  readiness.monitor(page, { label: 'secret', url: 'https://user:password@example.com/page?token=jwt-secret&token=second-secret&api_key=key-secret&width=800' }, viewport, false, { diagnosticsPath: directory });
  readiness.save(page, { outcome: 'ready' });
  const text = JSON.stringify(report('secret'));
  assert.doesNotMatch(text, /password|jwt-secret|second-secret|key-secret|user:/);
  assert.match(text, /width=800/);
});

test('Backstop authentication reports missing protected-target credentials without exposing values and permits public references', async () => {
  const env = { ...process.env };
  delete env.LOWER_ENVIR_AUTH_USER;
  delete env.LOWER_ENVIR_AUTH_PASS;
  const script = `const config = require(${JSON.stringify(path.join(__dirname, '../backstop'))}); const url = new URL(config.scenarios[0].url); console.log(JSON.stringify({ host: url.hostname, user: url.username, pass: url.password, httpAuth: config.scenarios.every(s => s.httpAuth), config: JSON.stringify(config) }));`;
  const load = (target, values = {}) => promisify(execFile)(process.execPath, ['-e', script, '--', `--target=${target}`], { env: { ...env, ...values } });
  for (const values of [{}, { LOWER_ENVIR_AUTH_USER: 'private-fixture-user' }, { LOWER_ENVIR_AUTH_USER: '\"\"', LOWER_ENVIR_AUTH_PASS: 'private-fixture-pass' }]) {
    await assert.rejects(load('feature1', values), error => {
      assert.match(error.stderr, /Missing Backstop HTTP authentication for target "feature1"/);
      assert.match(error.stderr, /LOWER_ENVIR_AUTH_(USER|PASS)/);
      assert.doesNotMatch(error.stderr, /private-fixture/);
      return true;
    });
  }
  // Protected targets carry only a flag. The values must not appear anywhere
  // in the configuration, because Backstop copies scenario URLs to reports.
  const { stdout } = await load('feature1', { LOWER_ENVIR_AUTH_USER: '\"private-fixture-user\"', LOWER_ENVIR_AUTH_PASS: "'private-fixture-pass'" });
  const protectedTarget = JSON.parse(stdout);
  assert.deepEqual({ ...protectedTarget, config: undefined }, { host: 'feature1.edit.mass.gov', user: '', pass: '', httpAuth: true, config: undefined });
  assert.doesNotMatch(protectedTarget.config, /private-fixture/);
  // Production is public. Stage uses the credentials only when they are set,
  // so local runs without them still work.
  // Stage without credentials warns that CI may get 503 responses.
  for (const [target, host] of [['test', 'stage.mass.gov'], ['prod', 'www.mass.gov']]) {
    const { stdout: publicTarget, stderr } = await load(target);
    assert.deepEqual({ ...JSON.parse(publicTarget), config: undefined }, { host, user: '', pass: '', httpAuth: false, config: undefined });
    if (target === 'test') assert.match(stderr, /LOWER_ENVIR_AUTH_USER and LOWER_ENVIR_AUTH_PASS are not set\. stage\.mass\.gov may answer unauthenticated requests from CircleCI with 503/);
    else assert.equal(stderr, '');
  }
  const values = { LOWER_ENVIR_AUTH_USER: 'private-fixture-user', LOWER_ENVIR_AUTH_PASS: 'private-fixture-pass' };
  for (const [target, host, httpAuth] of [['test', 'stage.mass.gov', true], ['prod', 'www.mass.gov', false]]) {
    const { stdout: withCredentials, stderr } = await load(target, values);
    const parsed = JSON.parse(withCredentials);
    assert.deepEqual({ ...parsed, config: undefined }, { host, user: '', pass: '', httpAuth, config: undefined });
    assert.doesNotMatch(parsed.config, /private-fixture/);
    assert.equal(stderr, '');
  }
  await assert.rejects(load('tugboat', {}).then(() => {}), /--tugboat must be specified/);
  const embedded = promisify(execFile)(process.execPath, ['-e', script, '--', '--target=tugboat', '--tugboat=https://user:secret@preview.example.test'], { env });
  await assert.rejects(embedded, error => {
    assert.match(error.stderr, /Do not put credentials in Backstop URLs/);
    assert.doesNotMatch(error.stderr, /secret/);
    return true;
  });
});

test('Backstop cachebusters preserve queries and decision-tree fragments without adding credentials to URLs', async () => {
  const script = `const config = require(${JSON.stringify(path.join(__dirname, '../backstop'))}); console.log(JSON.stringify(config.scenarios.filter(s => ['DecisionTreeBranch', 'OrgsUpcomingEvents'].includes(s.label)).map(s => ({ label: s.label, url: s.url }))));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, '--', '--target=feature1', '--cachebuster'], {
    env: { ...process.env, LOWER_ENVIR_AUTH_USER: 'fixture%40@user', LOWER_ENVIR_AUTH_PASS: 'fixture:%#/?pass' }
  });
  for (const scenario of JSON.parse(stdout)) {
    const url = new URL(scenario.url);
    assert.equal(url.username, '');
    assert.equal(url.password, '');
    assert.equal(url.hostname, 'feature1.edit.mass.gov');
    assert.ok(url.searchParams.get('cachebuster'));
    if (scenario.label === 'DecisionTreeBranch') assert.equal(url.hash, '#s=125376');
    else assert.equal(url.searchParams.get('_page'), '1');
  }
});

test('local Backstop authentication loads its env file and preserves nonempty existing credentials', async () => {
  const root = fs.mkdtempSync(path.join(directory, 'backstop-auth-'));
  fs.mkdirSync(path.join(root, 'backstop'));
  fs.mkdirSync(path.join(root, '.ddev'));
  const bin = path.join(root, 'node_modules/.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(root, '.ddev/.env'), 'LOWER_ENVIR_AUTH_USER="fixture-user"\nLOWER_ENVIR_AUTH_PASS="fixture password #1"\n');
  fs.writeFileSync(path.join(bin, 'playwright'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'backstop'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ userMatches: process.env.LOWER_ENVIR_AUTH_USER === process.env.BACKSTOP_TEST_EXPECTED_USER, passMatches: process.env.LOWER_ENVIR_AUTH_PASS === "fixture password #1", args: process.argv.slice(2), cwd: process.cwd() }));\n', { mode: 0o755 });
  const command = path.join(__dirname, '../../.ddev/commands/web/backstop');
  const env = { ...process.env, DDEV_APPROOT: root, BACKSTOP_TEST_EXPECTED_USER: 'fixture-user' };
  delete env.LOWER_ENVIR_AUTH_USER;
  delete env.LOWER_ENVIR_AUTH_PASS;
  for (const values of [{}, { LOWER_ENVIR_AUTH_USER: '', LOWER_ENVIR_AUTH_PASS: '' }, { LOWER_ENVIR_AUTH_USER: 'existing-user', BACKSTOP_TEST_EXPECTED_USER: 'existing-user' }]) {
    const { stdout } = await promisify(execFile)('bash', [command, 'test', '--target=feature1', '--cachebuster'], { env: { ...env, ...values } });
    assert.deepEqual(JSON.parse(stdout), {
      userMatches: true, passMatches: true,
      args: ['--config=backstop.js', 'test', '--target=feature1', '--cachebuster'], cwd: path.join(root, 'backstop')
    });
  }
});

test('CircleCI forced references capture the requested reference site without publishing a shared baseline', async () => {
  const yaml = require('js-yaml');
  const config = yaml.load(fs.readFileSync(path.join(__dirname, '../../.circleci/config.yml'), 'utf8'));
  const job = config.jobs.backstop_test;
  const invocation = config.workflows.backstop_compare.jobs.find(step => step.backstop_test).backstop_test;
  const forced = job.steps.find(step => step.when?.condition === '<< parameters.force-reference >>').when.steps;
  const command = forced.find(step => step.run?.name === 'Capture Backstop Reference Screenshots').run.command;
  const root = fs.mkdtempSync(path.join(directory, 'ci-reference-'));
  const cwd = path.join(root, 'backstop');
  const executable = path.join(root, 'node_modules/.bin/backstop');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  for (const [reference, target, tugboat] of [['prod', 'test', ''], ['test', 'tugboat', 'https://preview.example.test/?a=1&b=2']]) {
    const pipeline = { reference, target, tugboat, list: 'all', viewport: 'desktop', 'force-reference': true, cachebuster: false };
    const parameters = Object.fromEntries(Object.entries(job.parameters).map(([name, definition]) => {
      const key = invocation[name]?.match(/^<< pipeline\.parameters\.([\w-]+) >>$/)?.[1];
      return [name, key ? pipeline[key] : definition.default];
    }));
    assert.equal(parameters['force-reference'], true);
    assert.equal(parameters.reference, reference);
    const expanded = command.replace(/<< parameters\.([\w-]+) >>/g, (_, key) => parameters[key]);
    const { stdout } = await promisify(execFile)('bash', ['-eu', '-c', expanded], { cwd, env: { ...process.env, CACHEBUSTER: '' } });
    const args = JSON.parse(stdout);
    assert.ok(args.includes(`--target=${reference}`), stdout);
    assert.ok(!args.includes(`--target=${target}`), stdout);
    assert.ok(args.includes(`--tugboat=${tugboat}`), stdout);
  }
  assert.ok(!JSON.stringify(job).includes('Save Build Number'));
  // A standalone snapshot may also explicitly opt out of publishing its build.
  const snapshot = config.jobs.backstop_reference;
  const snapshotInvocation = config.workflows.backstop_snapshot.jobs.find(step => step.backstop_reference).backstop_reference;
  const pipeline = { target: 'prod', list: 'all', viewport: 'all', 'save-build': false };
  const parameters = Object.fromEntries(Object.entries(snapshot.parameters).map(([name, definition]) => {
    const key = snapshotInvocation[name]?.match(/^<< pipeline\.parameters\.([\w-]+) >>$/)?.[1];
    return [name, key ? pipeline[key] : definition.default];
  }));
  const publish = snapshot.steps.find(step => step.run?.name === 'Save Build Number').run.command
    .replace(/<< parameters\.([\w-]+) >>/g, (_, key) => parameters[key]);
  const bin = path.dirname(executable);
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho publishing-shared-baseline\n', { mode: 0o755 });
  const { stdout } = await promisify(execFile)('bash', ['-eu', '-c', publish], { cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(stdout, '', 'save-build=false must prevent the shared-baseline update');
});

test('homepage content masks preserve real content on other pages', async () => {
  let homepage = false;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__split-columns__column"><div class="ma__rich-text" id="unrelated">Important page content</div></div><div class="ma__featured-item__title-container"><span>Feature title</span></div><div class="ma__press-listing__secondary-item"><div class="ma__press-teaser__details">Press details</div></div>' + homepageNewsFixture(), homepage ? "document.body.classList.add('is-front');" : ''));
    return true;
  };
  const scenario = { label: 'content-masks', url: `${origin}/page`, captureTimeout: 4000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('#unrelated').textContent(), 'Important page content');
    assert.equal(await page.locator('.news-title').first().textContent(), 'original headline 0');
    assert.equal(await page.locator('.ma__featured-item__title-container').textContent(), 'Feature title');
    assert.equal(await page.locator('.ma__press-teaser__details').textContent(), 'Press details');
  });
  homepage = true;
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('#unrelated').textContent(), 'Important page content');
    assert.equal((await page.locator('.news-title').first().textContent()).trim(), 'Latest news from Massachusetts');
  });
});

test('homepage news preserves DOM nodes, classes, links and responsive layout while normalizing reference and test content', async () => {
  let version = 'reference';
  handle = (request, response) => {
    // The fixture image must come from the repository, not the target site.
    if (request.url === homepageNewsImagePath) throw new Error('The fixture image was requested from the site');
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<style>
      .ma__split-columns__container { display:grid; grid-template-columns:repeat(3,1fr); gap:20px }
      .ma__image { display:block; width:100%; height:auto }
      .ma__visually-hidden { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0,0,0,0) }
      @media(max-width:480px) { .ma__split-columns__container { grid-template-columns:1fr } }
      </style>${homepageNewsFixture(version)}`, "document.body.classList.add('is-front');"));
    return true;
  };
  const structure = page => page.evaluate(() => [...document.querySelectorAll('.ma__stacked-row__section *')].map(element => ({
    tag: element.tagName,
    attributes: [...element.attributes].filter(attribute => !['src', 'alt'].includes(attribute.name)).map(attribute => [attribute.name, attribute.value])
  })));
  for (const size of [viewport, { label: 'phone', width: 360, height: 480 }]) {
    let previous;
    for (const isReference of [true, false]) {
      version = isReference ? 'reference' : 'test';
      const scenario = { label: 'homepage-news', url: `${origin}/page`, captureTimeout: 5000 };
      const screenshot = await capture(scenario, async page => {
        const before = await structure(page);
        await page.evaluate(() => { window.originalNewsNodes = [...document.querySelectorAll('.ma__stacked-row__section *')]; });
        await ready(page, scenario, size);
        assert.deepEqual(await structure(page), before);
        assert.equal(await page.evaluate(() => [...document.querySelectorAll('.ma__stacked-row__section *')].every((node, index) => node === window.originalNewsNodes[index])), true);
        const images = await page.locator('.ma__image').evaluateAll(images => images.map(image => ({ source: image.currentSrc, alt: image.alt, complete: image.complete, natural: image.naturalWidth })));
        assert.equal(images.length, 3);
        assert.ok(images.every(image => image.source === `${origin}${homepageNewsImagePath}` && image.complete && image.natural === 1600 && image.alt === 'Fixed news image for visual comparison.'));
        assert.equal(await page.locator('.ma__visually-hidden').first().textContent(), ' (external link)');
        assert.equal(await page.locator('.summary a').evaluateAll(links => links.every(link => link.textContent.trim())), true);
        const columns = await page.locator('.ma__split-columns__column').evaluateAll(columns => columns.map(column => ({ x: column.getBoundingClientRect().x, y: column.getBoundingClientRect().y })));
        if (size.width > 480) assert.equal(columns[0].y, columns[1].y);
        else { assert.equal(columns[0].x, columns[1].x); assert.ok(columns[1].y > columns[0].y); }
        assert.equal(await page.locator('h5, article[style]').count(), 0);
        return page.screenshot({ fullPage: true });
      }, size, async () => {}, isReference);
      if (previous) assertSameImage(screenshot, previous, 'Different news content must produce the same fixture screenshot');
      previous = screenshot;
      assert.equal(report(scenario.label, size, isReference).outcome, 'ready');
      assert.deepEqual(report(scenario.label, size, isReference).homepageNews, { state: 'normalized' });
    }
  }
});

test('an unexpected homepage news structure is masked or skipped with a diagnostic instead of failing', async () => {
  let content;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(content, "document.body.classList.add('is-front');"));
    return true;
  };
  let previous;
  for (const [script, state] of [
    ['document.querySelector(".ma__image").remove()', 'masked'],
    ['document.querySelector("h3").remove()', 'masked'],
    ['document.querySelector(".ma__rich-text").lastChild.textContent = ""', 'masked'],
    ['document.querySelector(".ma__stacked-row__section").remove()', 'skipped'],
    ['document.querySelector(".ma__split-columns__container").replaceChildren()', 'skipped']
  ]) {
    content = homepageNewsFixture() + `<script>${script}</script>`;
    const scenario = { label: 'missing-homepage-news', url: `${origin}/page`, captureTimeout: 3000 };
    const screenshot = await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.locator('[data-backstop-news-mask]').count(), state === 'masked' ? 3 : 0);
      assert.equal(await page.locator('.news-title').count(), 0, 'Original headlines must not remain visible');
      return page.screenshot({ fullPage: true });
    });
    const result = report(scenario.label);
    assert.equal(result.outcome, 'ready');
    assert.equal(result.homepageNews.state, state);
    assert.ok(result.homepageNews.reason);
    // Different broken structures produce the same masked capture.
    if (state === 'masked') {
      if (previous) assertSameImage(screenshot, previous);
      previous = screenshot;
    }
  }
});

test('video placeholders follow delayed iframe resizing without changing page layout', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<iframe width="320" height="180" src="https://player.vimeo.com/video/123"></iframe>', "setTimeout(() => { document.querySelector('iframe').height = '260'; }, 700);"));
    return true;
  };
  const scenario = { label: 'resized-video', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.deepEqual(await page.locator('[data-backstop-video-placeholder]').boundingBox(), await page.locator('iframe').boundingBox());
  }, viewport, page => page.route('https://player.vimeo.com/**', route => route.fulfill({ contentType: 'text/html', body: '<button>Play</button>' })));
});

test('video UI checks are independent of identical visual placeholders in reference and test captures', async () => {
  for (const provider of ['https://player.vimeo.com/video/123', 'https://www.youtube.com/embed/123', 'https://www.youtube-nocookie.com/embed/123']) {
    let previous;
    let mediaRequests = 0;
    handle = (request, response) => {
      if (request.url !== '/page') return false;
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(html(`<iframe width="320" height="180" src="${provider}"></iframe><script src="https://www.googletagmanager.com/gtm.js"></script>`));
      return true;
    };
    const scenario = { label: 'video-player', url: `${origin}/page`, captureTimeout: 10000 };
    for (const isReference of [true, false]) {
      const screenshot = await capture(scenario, async page => {
        const original = await page.locator('iframe').boundingBox();
        await ready(page, scenario, viewport);
        const placeholder = page.locator('[data-backstop-video-placeholder]');
        assert.equal(await placeholder.count(), 1);
        assert.deepEqual(await placeholder.boundingBox(), original);
        assert.equal(await page.evaluate(() => window.analyticsRan), undefined);
        if (isReference) {
          const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
          assert.equal(await frame.evaluate(() => window.playClicked), undefined);
          assert.equal(await frame.locator('video').evaluate(video => video.paused), true);
        }
        return page.screenshot({ fullPage: true });
      }, viewport, async page => {
        await page.route(`${new URL(provider).origin}/**`, route => route.fulfill({
          status: isReference ? 200 : 401, contentType: 'text/html',
          body: isReference ? '<video preload="auto" src="https://cdn.vimeocdn.com/never-play.mp4"></video><button aria-label="Play video" onclick="window.playClicked=true">Play</button>' : '<body>Provider challenge</body>'
        }));
        await page.route('https://cdn.vimeocdn.com/**', route => { mediaRequests++; return route.fulfill({ contentType: 'video/mp4', body: '' }); });
        await page.route('https://www.googletagmanager.com/**', route => route.fulfill({ contentType: 'text/javascript', body: 'window.analyticsRan = true;' }));
      }, isReference);
      const result = report(scenario.label, viewport, isReference);
      assert.equal(result.outcome, 'ready');
      assert.equal(result.state.videoPlayers[0].state, 'placeholder');
      assert.equal(result.state.videoPlayers[0].playerCheck, isReference ? 'rendered' : 'unverified');
      if (!isReference) assert.match(result.state.videoPlayers[0].message, /HTTP 401/);
      if (previous) assertSameImage(screenshot, previous);
      previous = screenshot;
    }
    assert.equal(mediaRequests, 0, 'Video bytes must not be requested from the provider');
  }
});

test('a blank player is reported as unverified while its placeholder allows the page comparison', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="js-ma-responsive-iframe"><iframe width="320" height="auto" src="https://player.vimeo.com/video/123"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'blank-video', url: `${origin}/page`, captureTimeout: 10000 };
  await capture(scenario, page => ready(page, scenario, viewport), viewport,
    page => page.route('https://player.vimeo.com/**', route => route.fulfill({ contentType: 'text/html', body: '<body>Loading</body>' })));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.state.videoPlayers[0].state, 'placeholder');
  assert.equal(result.state.videoPlayers[0].playerCheck, 'unverified');
});

test('full-page captures include real cross-origin Tableau pixels without changing layout or viewport', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div style="height:900px"></div>' +
      '<div class="ma_tableau_container" data-tableau-state="ready" style="margin-left:80px;width:300px"><iframe style="display:block;border:0" width="300" height="160" src="https://public.tableau.com/views/fixture/red"></iframe></div>' +
      '<div style="height:900px"></div>' +
      '<div class="ma_tableau_container" data-tableau-state="ready" style="position:relative;margin-left:120px;width:300px"><iframe style="display:block;border:0" width="300" height="800" src="https://public.tableau.com/views/fixture/blue"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'tableau-pixels', url: `${origin}/page`, captureTimeout: 10000 };
  await capture(scenario, async page => {
    const rectangles = () => page.locator('.ma_tableau_container').evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    }));
    const original = await rectangles();
    await ready(page, scenario, viewport);
    assert.deepEqual(await rectangles(), original);
    assert.deepEqual(page.viewportSize(), { width: viewport.width, height: viewport.height });
    const pixels = PNG.sync.read(await page.screenshot({ fullPage: true }));
    const expected = [[200, 30, 60, 255], [30, 60, 200, 255]];
    const snapshots = page.locator('img[data-backstop-tableau-snapshot]');
    assert.equal(await snapshots.count(), 2);
    for (let index = 0; index < 2; index++) {
      const rect = await snapshots.nth(index).boundingBox();
      assert.equal(rect.x, original[index].x);
      assert.equal(rect.y, original[index].y);
      const offset = ((Math.round(rect.y) + (index === 0 ? 60 : 700)) * pixels.width + Math.round(rect.x) + 50) * 4;
      assert.deepEqual([...pixels.data.subarray(offset, offset + 4)], expected[index]);
    }
  }, viewport, page => page.route('https://public.tableau.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<style>body{margin:0}</style><canvas width="300" height="${route.request().url().endsWith('/red') ? 160 : 800}"></canvas><img width="1" height="1"><div style="background-image:url('');width:1px;height:1px"></div><script>const context=document.querySelector('canvas').getContext('2d');context.fillStyle='white';context.fillRect(0,0,300,800);context.fillStyle='${route.request().url().endsWith('/red') ? 'rgb(200,30,60)' : 'rgb(30,60,200)'}';context.fillRect(25,20,80,750);</script>`
  })));
  assert.deepEqual(report(scenario.label).state.tableaus.map(viz => viz.snapshots), [1, 1]);
});

test('third-party iframe server and network failures become placeholders listed in diagnostics', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Embedded document" width="300" height="200" src="https://frames.example.test/document"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'failed-iframe', url: `${origin}/page`, captureTimeout: 5000 };
  for (const status of [500, 'abort']) {
    await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.locator('img[data-backstop-iframe-snapshot]').count(), 0);
      assert.deepEqual(await page.locator('[data-backstop-iframe-placeholder]').boundingBox(), await page.locator('iframe').boundingBox());
    }, viewport, page => page.route('https://frames.example.test/**', route => status === 'abort'
      ? route.abort('failed') : route.fulfill({ status, contentType: 'text/html', body: '<h1>Unavailable</h1>' })));
    const result = report(scenario.label);
    assert.equal(result.outcome, 'ready');
    assert.equal(result.state.iframes[0].state, 'unavailable');
    if (status !== 'abort') assert.equal(result.state.iframes[0].status, String(status));
    assert.equal(result.embedFailures.length, 1);
    assert.equal(result.embedFailures[0].source, 'https://frames.example.test/document');
    assert.match(result.embedFailures[0].reason, status === 'abort' ? /Navigation failed/ : new RegExp(`HTTP ${status}`));
  }
});

test('a failing iframe served by the site under test still fails the capture', async () => {
  handle = (request, response) => {
    if (request.url === '/frame') { response.writeHead(500, { 'content-type': 'text/html' }); response.end('<h1>Server error</h1>'); return true; }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Own page" width="300" height="200" src="/frame"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'failed-first-party-iframe', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await assert.rejects(ready(page, scenario, viewport), /Content iframe failed: .*HTTP 500/);
    assert.equal(await page.locator('[data-backstop-iframe-placeholder]').count(), 0);
  });
  const result = report(scenario.label);
  assert.equal(result.outcome, 'readiness-failure');
  assert.equal(result.stage, 'content iframes');
  assert.equal(result.state.iframes[0].state, 'error');
  assert.deepEqual(result.retries, [], 'A deterministic failure is not retried');
});

test('a rendered iframe 404 page appears in both reference and test screenshots', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div style="height:1200px"></div><div class="ma__iframe__container js-ma-responsive-iframe" style="margin-left:30px"><iframe title="Missing document" style="display:block;border:0" width="300" height="200" src="https://frames.example.test/missing"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'iframe-404', url: `${origin}/page`, captureTimeout: 8000 };
  let previous;
  for (const isReference of [true, false]) {
    const screenshot = await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      const snapshot = page.locator('img[data-backstop-iframe-snapshot]');
      assert.equal(await snapshot.count(), 1);
      const rect = await snapshot.boundingBox();
      const buffer = await page.screenshot({ fullPage: true });
      const image = PNG.sync.read(buffer);
      const offset = ((Math.round(rect.y) + 120) * image.width + Math.round(rect.x) + 20) * 4;
      assert.deepEqual([...image.data.subarray(offset, offset + 4)], [240, 220, 210, 255]);
      const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
      assert.equal(await frame.locator('h1').textContent(), '404 Not Found');
      return buffer;
    }, viewport, page => page.route('https://frames.example.test/**', route => route.fulfill({
      status: 404, contentType: 'text/html',
      body: '<style>body{margin:0;background:rgb(240,220,210)}</style><h1>404 Not Found</h1><p>This document does not exist.</p>'
    })), isReference);
    const result = report(scenario.label, viewport, isReference);
    assert.equal(result.outcome, 'ready');
    assert.equal(result.state.iframes[0].status, '404');
    assert.equal(result.state.iframes[0].state, 'error-page');
    assert.equal(result.state.iframes[0].snapshot, true);
    if (previous) assertSameImage(screenshot, previous);
    previous = screenshot;
  }
});

test('a lazy content iframe waits for its application and images and appears in the full-page screenshot', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div style="height:1200px"></div><div class="ma__iframe__container js-ma-responsive-iframe" style="margin-left:30px"><iframe loading="lazy" title="Embedded document" style="display:block;border:0" width="300" height="800" src="https://frames.example.test/document"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'ready-iframe', url: `${origin}/page`, captureTimeout: 8000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    const snapshot = page.locator('img[data-backstop-iframe-snapshot]');
    assert.equal(await snapshot.count(), 1);
    assert.deepEqual(page.viewportSize(), { width: viewport.width, height: viewport.height });
    const rect = await snapshot.boundingBox();
    const image = PNG.sync.read(await page.screenshot({ fullPage: true }));
    const offset = ((Math.round(rect.y) + 700) * image.width + Math.round(rect.x) + 50) * 4;
    assert.deepEqual([...image.data.subarray(offset, offset + 4)], [30, 150, 120, 255]);
  }, viewport, page => page.route('https://frames.example.test/**', async route => {
    if (route.request().url().endsWith('/image.svg')) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    }
    return route.fulfill({ contentType: 'text/html', body: '<style>body{margin:0}</style><div id="app" aria-busy="true" style="height:800px">Loading<img src="/image.svg"></div><script>document.querySelector("img").onload=()=>{const app=document.querySelector("#app");app.style.background="rgb(30,150,120)";app.setAttribute("aria-busy","false");};</script>' });
  }));
  assert.equal(report(scenario.label).state.iframes[0].snapshot, true);
  assert.equal(report(scenario.label).state.iframes[0].status, '200');
});

test('iframe snapshots stay aligned when embed scripts scroll the parent during bitmap decoding', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<h1>Page header</h1><div style="height:900px"></div><div class="js-ma-responsive-iframe" style="margin-left:30px"><iframe width="300" height="800" src="https://frames.example.test/form"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'scrolling-iframe', url: `${origin}/page`, captureTimeout: 7000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.deepEqual(await page.locator('img[data-backstop-iframe-snapshot]').boundingBox(), await page.locator('iframe').boundingBox());
    assert.equal(await page.evaluate(() => window.scrollDuringDecode), true);
  }, viewport, async page => {
    await page.addInitScript(() => {
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = async function () {
        await decode.call(this);
        if (this.dataset.backstopIframeSnapshot) {
          window.scrollDuringDecode = true;
          window.scrollTo({ top: 0, behavior: 'instant' });
        }
      };
    });
    await page.route('https://frames.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<style>body{margin:0;background:green}</style><form><label>Form field<input></label></form>' }));
  });
});

test('Gravity Forms waits for visible initialized fields and iframe resizing before freezing the form', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="js-ma-responsive-iframe"><iframe class="js-gf-iframe" width="300" height="200" src="https://frames.example.test/gravity"></iframe></div>', "window.addEventListener('message', event => { if (event.data === 'form-ready') document.querySelector('iframe').height = '800'; });"));
    return true;
  };
  const scenario = { label: 'delayed-gravity', url: `${origin}/page`, captureTimeout: 7000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    const snapshot = page.locator('img[data-backstop-iframe-snapshot]');
    const rect = await snapshot.boundingBox();
    assert.equal(rect.height, 804);
    assert.deepEqual(rect, await page.locator('iframe').boundingBox());
    const png = PNG.sync.read(await page.screenshot({ fullPage: true }));
    const offset = ((Math.round(rect.y) + 100) * png.width + Math.round(rect.x) + 100) * 4;
    assert.deepEqual([...png.data.subarray(offset, offset + 4)], [0, 128, 0, 255]);
  }, viewport, page => page.route('https://frames.example.test/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><style>body{margin:0} .gform_wrapper{display:none} form{height:800px;background:green}</style>
    <div id="loading">Loading form</div><div class="gform_wrapper"><form><label>Ready field<input></label></form></div>
    <script>setTimeout(() => { document.querySelector('#loading').remove(); document.querySelector('.gform_wrapper').style.display='block'; setTimeout(() => parent.postMessage('form-ready','*'), 150); }, 2700);</script>` })));
  assert.equal(report(scenario.label).state.iframes[0].formState, 'ready');
});

test('a third-party Gravity form that never initializes becomes a placeholder at its deadline', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="js-ma-responsive-iframe"><iframe class="js-gf-iframe" width="300" height="200" src="https://frames.example.test/gravity"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'pending-gravity', url: `${origin}/page`, captureTimeout: 5000, embedTimeout: 1500 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('img[data-backstop-iframe-snapshot]').count(), 0);
    assert.equal(await page.locator('[data-backstop-iframe-placeholder]').count(), 1);
  }, viewport, page => page.route('https://frames.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>Loading form<div class="gform_wrapper" style="display:none"><form><input></form></div>' })));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.state.iframes[0].formState, 'loading');
  assert.equal(result.state.iframes[0].state, 'unavailable');
  assert.match(result.embedFailures[0].reason, /deadline|Timeout/);
});

test('an empty successful third-party iframe is not captured as content', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="js-ma-responsive-iframe"><iframe width="300" height="200" src="https://frames.example.test/empty"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'empty-iframe', url: `${origin}/page`, captureTimeout: 4000, embedTimeout: 1000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('img[data-backstop-iframe-snapshot]').count(), 0);
    assert.equal(await page.locator('[data-backstop-iframe-placeholder]').count(), 1);
  }, viewport, page => page.route('https://frames.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' })));
  assert.equal(report(scenario.label).outcome, 'ready');
  assert.equal(report(scenario.label).state.iframes[0].state, 'unavailable');
});

test('empty image sources are skipped even though the browser resolves image.src to the document URL', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<img class="ma__image" alt="" src="" width="100" height="100"><img width="10" height="10" src="   ">'));
    return true;
  };
  const scenario = { label: 'empty-image-source', url: `${origin}/page`, captureTimeout: 4000 };
  await capture(scenario, async page => {
    assert.equal(await page.locator('img.ma__image').evaluate(image => image.src), scenario.url);
    await ready(page, scenario, viewport);
  });
  assert.equal(report(scenario.label).outcome, 'ready');
  assert.ok(report(scenario.label).state.images.every(image => image.source !== scenario.url));
});

test('scenario selectors are initialized before readiness can fail, preserving the document reference filename', () => {
  const config = require('../backstop');
  const { generateTestPair } = require('backstopjs/core/util/engineTools');
  const scenario = config.scenarios.find(scenario => scenario.label === 'PersonBoardMember');
  const engineConfig = {
    _fileNameTemplate: '{configId}_{scenarioLabel}_{selectorIndex}_{selectorLabel}_{viewportIndex}_{viewportLabel}',
    _outputFileFormatSuffix: '.png', _configId: config.id,
    _bitmapsTestPath: '/tmp/test', _bitmapsReferencePath: '/tmp/reference', screenshotDateTime: 'run'
  };
  const size = { label: 'desktop', vIndex: 0 };
  // Match Backstop's engine-error path, which joins the configured selectors.
  const failure = generateTestPair(engineConfig, scenario, size, scenario.label, scenario.label, 0, scenario.selectors.join('__'));
  const success = generateTestPair(engineConfig, scenario, size, scenario.label, scenario.label, 0, 'document');
  assert.equal(failure.reference, success.reference);
  assert.equal(failure.fileName, 'regression_PersonBoardMember_0_document_0_desktop.png');
});

test('scrolling past feedback does not deadlock image-wrap captures, and intentionally hidden buttons remain hidden', async () => {
  let intentionallyHidden = false;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<div style="height:1800px">Page content</div><button class="ma__fixed-feedback-button" style="position:fixed;right:0;top:100px;${intentionallyHidden ? 'display:none' : ''}">Feedback</button>`, "window.addEventListener('scroll', () => { document.querySelector('.ma__fixed-feedback-button').style.visibility = scrollY > 50 ? 'hidden' : 'visible'; });"));
    return true;
  };
  const scenario = { label: 'InfoDetailsImageWrapRight', url: `${origin}/page`, captureTimeout: 5000 };
  for (const hidden of [false, true]) {
    intentionallyHidden = hidden;
    await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.equal(await page.locator('.ma__fixed-feedback-button').isVisible(), !hidden);
    });
    assert.equal(report(scenario.label).outcome, 'ready');
  }
});

test('embed timeouts identify the specific readiness check, and a stuck Caspio widget is recorded instead', async () => {
  let content;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(content));
    return true;
  };
  content = '<div class="csv-table">Loading CSV</div>';
  const scenario = { label: 'pending-embed', url: `${origin}/page`, captureTimeout: 2500, captureRetries: 0 };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: CSV tables/));
  assert.equal(report(scenario.label).stage, 'CSV tables');
  // Caspio is a third-party service: the capture continues at embedTimeout.
  content = '<div class="ma__caspio">Loading form</div>';
  const caspio = { label: 'pending-caspio', url: `${origin}/page`, captureTimeout: 3000, embedTimeout: 500 };
  await capture(caspio, page => ready(page, caspio, viewport));
  const result = report(caspio.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.embedFailures, [{ type: 'caspio', reason: 'Did not finish before the embed deadline (embedTimeout 500ms)' }]);
});

function serveResizer(request, response) {
  if (request.url !== '/iframe-resizer.js') return false;
  response.writeHead(200, { 'content-type': 'application/javascript' });
  response.end(fs.readFileSync(path.join(__dirname, '../../docroot/themes/custom/mass_theme/overrides/js/iframe_resizer_parent.js'), 'utf8'));
  return true;
}

test('stuck third-party embeds share one embed deadline and are captured as placeholders', async () => {
  // Two resizable frames that never answer and a Caspio widget that never
  // renders. Waited for one after another, each would take embedTimeout.
  handle = (request, response) => {
    if (serveResizer(request, response)) return true;
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__caspio">Loading form</div>' +
      [1, 2].map(index => `<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Stuck ${index}" width="300" height="auto" src="https://frames.example.test/stuck-${index}"></iframe></div>`).join('') +
      '<script src="/iframe-resizer.js"></script>'));
    return true;
  };
  const scenario = { label: 'stuck-embeds', url: `${origin}/page`, captureTimeout: 10000, embedTimeout: 3000, captureRetries: 0 };
  let elapsed;
  await capture(scenario, async page => {
    const started = Date.now();
    await ready(page, scenario, viewport);
    elapsed = Date.now() - started;
    assert.equal(await page.locator('[data-backstop-iframe-placeholder]').count(), 2);
    assert.deepEqual(await page.locator('iframe').evaluateAll(frames => frames.map(frame => frame.getAttribute('height'))), ['auto', 'auto']);
  }, viewport, page => page.route('https://frames.example.test/**', () => {}));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.retries, []);
  assert.deepEqual(result.embedFailures.map(failure => [failure.type, failure.source || null, /embed deadline/.test(failure.reason)]), [
    ['caspio', null, true],
    ['iframe', 'https://frames.example.test/stuck-1', true],
    ['iframe', 'https://frames.example.test/stuck-2', true]
  ]);
  assert.ok(elapsed < 8000, `The embed waits must share one deadline (took ${elapsed}ms)`);
});

test('a first-party frame that iFrame Resizer never resizes fails the capture, a third-party one gives up at the embed deadline', async () => {
  handle = (request, response) => {
    if (serveResizer(request, response)) return true;
    if (request.url === '/own-frame') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><p>Own form</p>'); return true; }
    if (!['/own', '/third-party'].includes(request.url)) return false;
    const source = request.url === '/own' ? '/own-frame' : 'https://forms.example.test/form';
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Form" width="300" height="auto" src="${source}"></iframe></div><script src="/iframe-resizer.js"></script>`));
    return true;
  };
  const prepare = page => page.route('https://forms.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div style="height:900px;background:green">Tall form that never reports its height</div>' }));
  const own = { label: 'own-resizer', url: `${origin}/own`, captureTimeout: 2500, embedTimeout: 500, captureRetries: 0 };
  await capture(own, page => assert.rejects(ready(page, own, viewport), /Readiness: iframe resizing\] Capture readiness exceeded/));
  assert.equal(report(own.label).stage, 'iframe resizing');
  const thirdParty = { label: 'third-party-resizer', url: `${origin}/third-party`, captureTimeout: 6000, embedTimeout: 1000, captureRetries: 0 };
  await capture(thirdParty, async page => {
    await ready(page, thirdParty, viewport);
    assert.equal(await page.locator('[data-backstop-iframe-placeholder]').count(), 1);
    assert.equal(await page.locator('iframe').getAttribute('height'), 'auto', 'The parent script check must not change the layout');
  }, viewport, prepare);
  const result = report(thirdParty.label);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.state.iframes[0].state, 'unavailable');
  assert.equal(result.embedFailures.length, 1);
  assert.equal(result.embedFailures[0].source, 'https://forms.example.test/form');
  assert.match(result.embedFailures[0].reason, /Not resized by iFrame Resizer before the embed deadline/);
});

test('frames that are never resized because the iFrame Resizer parent script is missing fail the capture', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Form" width="300" height="auto" src="https://forms.example.test/form"></iframe></div>'));
    return true;
  };
  const scenario = { label: 'missing-resizer', url: `${origin}/page`, captureTimeout: 6000, embedTimeout: 1000 };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: iframe resizing\] iFrame Resizer did not resize any frame/),
    viewport, page => page.route('https://forms.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Form</p>' })));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'readiness-failure');
  assert.deepEqual(result.retries, [], 'A broken parent script is not retried');
});

test('TOC readiness waits for all generated links and targets on desktop and collapsed mobile, in reference and test captures', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<style>.ma__sticky-toc { display:none } @media(max-width:480px) { .ma__sticky-toc__column { display:none } }</style>
      <main id="article"><section class="ma__sticky-toc" data-parent="#article" data-sections="h2" data-min-to-show="2">
      <h2 class="ma__sticky-toc__title">Table of contents</h2><div class="ma__sticky-toc__column"><ul></ul></div></section>
      <h2 id="first">First<span class="ma__visually-hidden"> context</span></h2><h2 id="second">Second</h2><h2>Contact</h2><h2>Related</h2></main>`, `
      const toc = document.querySelector('.ma__sticky-toc');
      const list = toc.querySelector('ul');
      setTimeout(() => {
        toc.style.display = 'block';
        document.querySelector('main').classList.add('toc-parent');
        document.querySelector('#first').classList.add('sticky-toc-jump-target');
        list.innerHTML = '<li><a href="#first">First</a></li>';
      }, 300);
      setTimeout(() => {
        document.querySelector('#second').classList.add('sticky-toc-jump-target');
        list.insertAdjacentHTML('beforeend', '<li><a href="#second">Second</a></li><li><a href="#contact">Contact</a></li>');
      }, 1700);
      setTimeout(() => {
        const contact = document.querySelectorAll('main > h2')[2];
        contact.id = 'contact';
        contact.classList.add('sticky-toc-jump-target');
        window.tocFinished = true;
      }, 2700);
    `));
    return true;
  };
  for (const size of [viewport, { label: 'phone', width: 360, height: 480 }]) {
    const scenario = { label: 'delayed-toc', url: `${origin}/page`, captureTimeout: 6000 };
    const isReference = size === viewport;
    await capture(scenario, async page => {
      await ready(page, scenario, size);
      assert.equal(await page.evaluate(() => window.tocFinished), true);
      assert.equal(await page.locator('.ma__sticky-toc__column').isVisible(), size === viewport);
    }, size, async () => {}, isReference);
    const state = report(scenario.label, size, isReference).state.tableOfContents[0];
    assert.equal(state.ready, true);
    assert.equal(state.shouldRender, true);
    assert.deepEqual(state.links.map(link => link.target), ['#first', '#second', '#contact']);
  }
});

test('TOCs below the minimum, including empty ones, wait for JS to hide them without requiring links', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<style>.ma__sticky-toc { display:none }</style>
      <main id="short"><section class="ma__sticky-toc" data-parent="#short" data-sections="h2" data-min-to-show="2"><div class="ma__sticky-toc__column"><ul></ul></div></section><h2>First</h2><h2>Contact</h2><h2>Related</h2></main>
      <div id="empty"><section class="ma__sticky-toc" data-parent="#empty" data-sections="h2"></section></div>
      <nav class="ma__toc--hierarchy">Server-rendered binder contents</nav>`, `
      setTimeout(() => {
        document.querySelectorAll('.ma__sticky-toc').forEach(toc => { toc.style.display = 'none'; });
        window.tocFinished = true;
      }, 1700);
    `));
    return true;
  };
  const scenario = { label: 'short-toc', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.evaluate(() => window.tocFinished), true);
  });
  const tocs = report(scenario.label).state.tableOfContents;
  assert.equal(tocs.length, 2);
  assert.ok(tocs.every(toc => toc.ready && !toc.shouldRender && !toc.links.length));
});

test('a TOC that never initializes fails at its named step with pending links in diagnostics', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<main><section class="ma__sticky-toc" data-parent="main" data-sections="h2" style="display:none"><div class="ma__sticky-toc__column"><ul></ul></div></section><h2 id="one">One</h2><h2 id="two">Two</h2><h2 id="three">Three</h2></main>`));
    return true;
  };
  const scenario = { label: 'pending-toc', url: `${origin}/page`, captureTimeout: 2500, captureRetries: 0 };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: table of contents/));
  const diagnostic = report(scenario.label);
  assert.equal(diagnostic.stage, 'table of contents');
  assert.equal(diagnostic.state.tableOfContents[0].ready, false);
  assert.deepEqual(diagnostic.state.tableOfContents[0].expectedTargets, ['one', 'two', 'three']);
});

test('horizontal sticky navigation stays below the banner without covering content at different viewport heights', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<style>
      .page-banner { height:200px; background:#ccc }
      .ma__sticky-nav--horizontal { position:relative; margin-top:-20px; margin-bottom:20px; height:50px }
      .ma__sticky-nav--horizontal[data-sticky=middle], .ma__sticky-nav--horizontal[data-sticky=bottom] { position:fixed; top:0; bottom:auto; margin:0 }
      .ma__sticky-nav::before { content:'false'; display:none }
      @media(max-width:480px) { .ma__sticky-nav::before { content:'true' } }
      </style><div class="pre-content"><div class="page-banner">Banner</div><div class="ma__details__sticky-nav"><nav class="ma__sticky-nav ma__sticky-nav--horizontal" data-sticky="top"><span class="ma__sticky-nav__link is-title">Table of Contents</span><a class="ma__sticky-nav__link is-active" href="#featured">Featured</a><a class="ma__sticky-nav__link" href="#last">Last section</a></nav></div></div>
      <main id="featured" style="height:1800px">Featured items</main>`, `
      window.addEventListener('scroll', () => {
        document.querySelector('nav').dataset.sticky = scrollY > 0 ? 'middle' : 'top';
        document.querySelector('a[href="#last"]').classList.add('is-active');
      });
    `));
    return true;
  };
  for (const size of [viewport, { ...viewport, height: 1100 }, { label: 'phone', width: 360, height: 480 }]) {
    const scenario = { label: 'OrgElectedOfficial', url: `${origin}/page`, captureTimeout: 5000 };
    await capture(scenario, async page => {
      await ready(page, scenario, size);
      const banner = await page.locator('.page-banner').boundingBox();
      const nav = await page.locator('nav').boundingBox();
      const content = await page.locator('main').boundingBox();
      assert.equal(nav.y, banner.y + banner.height - 20);
      assert.ok(content.y >= nav.y + nav.height);
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.equal(await page.locator('.ma__sticky-nav__link.is-active:not(.is-title)').count(), 0);
      assert.equal(await page.locator('.is-title.is-active').count(), size.width <= 480 ? 1 : 0);
    }, size);
    const nav = report(scenario.label, size).state.stickyNavigation[0];
    assert.equal(nav.position, 'relative');
    assert.equal(nav.box[1], 180);
  }
});

test('transitions that are already running end before capture', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div id="fade" style="width:200px;height:50px;background:rgb(0,128,0);opacity:0;transition:opacity 60s linear"></div>',
      "requestAnimationFrame(() => requestAnimationFrame(() => { document.querySelector('#fade').style.opacity = '1'; }));"));
    return true;
  };
  const scenario = { label: 'running-transition', url: `${origin}/page`, captureTimeout: 5000 };
  await capture(scenario, async page => {
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#fade')).opacity > 0);
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('#fade').evaluate(element => getComputedStyle(element).opacity), '1');
    const pixels = PNG.sync.read(await page.screenshot({ fullPage: true }));
    const box = await page.locator('#fade').boundingBox();
    const offset = ((Math.round(box.y) + 10) * pixels.width + Math.round(box.x) + 10) * 4;
    assert.deepEqual([...pixels.data.subarray(offset, offset + 4)], [0, 128, 0, 255]);
  });
});

test('a stalled third-party image is recorded and captured at its deadline instead of failing the capture', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<img id="local" width="100" height="40" src="/local.svg"><img id="remote" width="100" height="40" src="https://images.example.test/stalled.svg"><div id="remote-background" style="width:100px;height:40px;background-image:url(https://images.example.test/background.svg)"></div>'));
    return true;
  };
  const scenario = { label: 'stalled-third-party-image', url: `${origin}/page`, captureTimeout: 6000, thirdPartyImageTimeout: 1000 };
  const started = Date.now();
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    assert.equal(await page.locator('#local').evaluate(image => image.complete && image.naturalWidth > 0), true);
    assert.equal(await page.locator('#remote').evaluate(image => image.complete), false);
  }, viewport, page => page.route('https://images.example.test/**', () => {}));
  assert.ok(Date.now() - started < 6000, 'The stalled image must not hold the capture until the capture deadline');
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.imageErrors.map(image => [image.element, image.thirdParty, /deadline/.test(image.error)]), [['remote', true, true], ['remote-background', true, true]]);
  assert.equal(result.state.images.find(image => image.element === 'local').thirdParty, false);
});

test('stalled images from the site or from www.mass.gov fail the capture, while images from other hosts such as forms.mass.gov are captured at their deadline', async () => {
  let image;
  const pending = [];
  handle = (request, response) => {
    if (request.url === '/stalled.svg') { pending.push(response); return true; }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html(`<img id="image" width="100" height="40" src="${image}">`));
    return true;
  };
  // Content links to production by absolute URL, so on stage the same image
  // can come from www.mass.gov. It must be as strict as the site's own.
  const prepare = page => Promise.all([page.route('https://www.mass.gov/**', () => {}), page.route('https://forms.mass.gov/**', () => {})]);
  try {
    for (const source of [`${origin}/stalled.svg`, 'https://www.mass.gov/files/stalled.svg']) {
      image = source;
      const scenario = { label: 'stalled-first-party-image', url: `${origin}/page`, captureTimeout: 2500, thirdPartyImageTimeout: 300, captureRetries: 0 };
      await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Capture readiness exceeded 2500ms/), viewport, prepare);
      const result = report(scenario.label);
      assert.equal(result.outcome, 'readiness-failure');
      const state = result.state.images.find(entry => entry.element === 'image');
      assert.deepEqual([state.source, state.thirdParty, state.state], [source, false, 'loading']);
    }
  } finally { pending.forEach(response => response.end()); }
  image = 'https://forms.mass.gov/stalled.svg';
  const scenario = { label: 'stalled-forms-image', url: `${origin}/page`, captureTimeout: 5000, thirdPartyImageTimeout: 300 };
  await capture(scenario, page => ready(page, scenario, viewport), viewport, prepare);
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.imageErrors.map(entry => [entry.source, entry.thirdParty]), [['https://forms.mass.gov/stalled.svg', true]]);
});

// Collects console.warn lines while task runs.
async function warnings(task) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try { await task(); } finally { console.warn = original; }
  return lines;
}

test('soft outcomes print one warning line each, and image failures inside captured frames are listed', async () => {
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="ma__caspio">Loading form</div>' +
      '<img id="remote" width="100" height="40" src="https://images.example.test/stalled.svg"><img id="other" width="100" height="40" src="https://images.example.test/other.svg">' +
      '<div class="ma__iframe__container js-ma-responsive-iframe"><iframe title="Document" width="300" height="200" src="https://frames.example.test/document"></iframe></div>' +
      homepageNewsFixture() + '<script>document.querySelector(".ma__image").remove()</script>', "document.body.classList.add('is-front');"));
    return true;
  };
  const scenario = { label: 'soft-outcomes', url: `${origin}/page`, captureTimeout: 8000, embedTimeout: 500, thirdPartyImageTimeout: 500 };
  const lines = await warnings(() => capture(scenario, page => ready(page, scenario, viewport), viewport, async page => {
    await page.route('https://images.example.test/**', () => {});
    await page.route('https://frames.example.test/**', route => route.request().url().endsWith('/missing.svg')
      ? route.fulfill({ status: 404, body: '' })
      : route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Embedded document</p><img width="20" height="20" src="/missing.svg">' }));
  }));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  for (const kind of ['[Embed]', '[Images]', '[Homepage news]']) {
    assert.equal(lines.filter(line => line.startsWith(kind)).length, 1, `${kind} once in: ${lines.join('\n')}`);
  }
  assert.match(lines.find(line => line.startsWith('[Images]')), /3 image\(s\)/);
  assert.ok(result.imageErrors.some(entry => entry.frame === 'https://frames.example.test/document' && entry.source === 'https://frames.example.test/missing.svg' && entry.status === 404));
  assert.equal(result.state.iframes[0].snapshot, true);
});

test('a timeout gets one more attempt on a reloaded page, and the abandoned attempt stops', async () => {
  let requests = 0;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    requests++;
    response.writeHead(200, { 'content-type': 'text/html' });
    // Request 1 is the warmup. The first browser document never finishes its
    // CSV table; the reloaded one does.
    response.end(html(requests <= 2 ? '<div class="csv-table">Loading CSV</div>' : '<p>Loaded</p>'));
    return true;
  };
  const scenario = { label: 'retried-capture', url: `${origin}/page`, captureTimeout: 3000 };
  // The abandoned attempt is waiting for the CSV table when the page reloads.
  // The reloaded document has none, so that wait ends; the attempt must stop
  // there instead of running the later steps on the new page.
  const resizing = readiness.iframeResizing;
  const attempts = [];
  readiness.iframeResizing = (page, scenario, attempt) => {
    attempts.push(attempt);
    return resizing(page, scenario, attempt);
  };
  try {
    await capture(scenario, async page => {
      await ready(page, scenario, viewport);
      assert.equal(await page.locator('p').textContent(), 'Loaded');
      await page.waitForTimeout(500);
    });
  } finally { readiness.iframeResizing = resizing; }
  assert.equal(attempts.length, 1, 'Only the second attempt may reach the steps after the CSV tables');
  assert.equal(attempts[0].signal.aborted, false);
  assert.equal(requests, 3);
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.retries.map(retry => retry.stage), ['CSV tables']);
  // A persistent timeout still fails after the second attempt.
  requests = 0;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    requests++;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<div class="csv-table">Loading CSV</div>'));
    return true;
  };
  await capture(scenario, page => assert.rejects(ready(page, scenario, viewport), /Readiness: CSV tables/));
  assert.equal(requests, 3);
  assert.equal(report(scenario.label).outcome, 'readiness-failure');
  assert.equal(report(scenario.label).retries.length, 1);
});

test('an abandoned attempt leaves the retried page and its diagnostics alone', async () => {
  let documents = 0;
  handle = (request, response) => {
    if (request.url === '/busy-frame') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><div aria-busy="true">Loading</div>'); return true; }
    if (request.url !== '/page') return false;
    documents++;
    response.writeHead(200, { 'content-type': 'text/html' });
    // Request 1 is the warmup. The first browser document waits for a frame
    // that never finishes, until the capture deadline. The reloaded document
    // hides that frame, so the second attempt never processes it: anything
    // set on it can only come from the abandoned attempt.
    response.end(html(`<div class="ma__iframe__container"${documents > 2 ? ' style="display:none"' : ''}><iframe title="Busy" width="300" height="100" src="/busy-frame"></iframe></div>`));
    return true;
  };
  const scenario = { label: 'abandoned-attempt', url: `${origin}/page`, captureTimeout: 3000 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    // Give the abandoned attempt time to act if it were still running.
    await page.waitForTimeout(1000);
    assert.deepEqual(await page.locator('iframe').evaluate(element => ({ ...element.dataset })), {});
    assert.equal(await page.locator('[data-backstop-iframe-placeholder], img[data-backstop-iframe-snapshot]').count(), 0);
  });
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.retries.map(retry => retry.stage), ['content iframes']);
  assert.deepEqual(result.embedFailures, []);
});

test('an attempt abandoned between navigation retries does not reload the retried page', async () => {
  let requests = 0;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    requests++;
    // 1 is the warmup. The first browser document and the navigation retry
    // get a 500; the reload for the second attempt and later get the page.
    response.writeHead(requests === 2 || requests === 3 ? 500 : 200, { 'content-type': 'text/html' });
    response.end(html('<p>Loaded</p>'));
    return true;
  };
  // The capture deadline passes while the navigation step waits two seconds
  // before its next reload.
  const scenario = { label: 'abandoned-navigation', url: `${origin}/page`, captureTimeout: 1800 };
  await capture(scenario, async page => {
    await ready(page, scenario, viewport);
    await page.waitForTimeout(2000);
  });
  assert.equal(requests, 4, 'The abandoned navigation step must not reload the page again');
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.retries.map(retry => retry.stage), ['navigation']);
});

test('embed failures of an abandoned attempt are not reported for the attempt that replaced it', async () => {
  let documents = 0;
  handle = (request, response) => {
    if (request.url !== '/page') return false;
    documents++;
    response.writeHead(200, { 'content-type': 'text/html' });
    // Request 1 is the warmup. The first browser document has a stuck Caspio
    // widget and a CSV table that never finishes; the reloaded one has neither.
    response.end(html(documents <= 2 ? '<div class="ma__caspio">Loading form</div><div class="csv-table">Loading CSV</div>' : '<p>Loaded</p>'));
    return true;
  };
  const scenario = { label: 'reset-embed-failures', url: `${origin}/page`, captureTimeout: 3000, embedTimeout: 300 };
  await capture(scenario, page => ready(page, scenario, viewport));
  const result = report(scenario.label);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.retries.map(retry => retry.stage), ['CSV tables']);
  assert.deepEqual(result.embedFailures, []);
});

test('a hanging stylesheet ends one stylesheet check at its timeout so the caller can retry', async () => {
  let pending;
  handle = (request, response) => {
    if (request.url === '/page') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><html><head><link rel="stylesheet" href="/hanging.css"></head><body></body></html>'); return true; }
    if (request.url === '/hanging.css') { pending = response; return true; }
    return false;
  };
  const scenario = { label: 'hanging-stylesheet', url: `${origin}/page` };
  try {
    await capture(scenario, async page => {
      const started = Date.now();
      await assert.rejects(readiness.styles(page, scenario, { timeout: 500 }), error => error.name === 'TimeoutError' && /within 500ms/.test(error.message));
      assert.ok(Date.now() - started < 3000);
    });
  } finally { pending?.end(); }
});

test('the Tableau readiness hook only instruments the top-level document', async () => {
  handle = (request, response) => {
    if (request.url === '/frame') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><p>Embedded</p>'); return true; }
    if (request.url !== '/page') return false;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(html('<iframe src="/frame"></iframe>'));
    return true;
  };
  const scenario = { label: 'tableau-frames', url: `${origin}/page` };
  await capture(scenario, async page => {
    const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
    await frame.waitForLoadState('domcontentloaded');
    const accessor = target => target.evaluate(() => typeof Object.getOwnPropertyDescriptor(window, 'tableau')?.get);
    assert.equal(await accessor(page), 'function');
    assert.equal(await accessor(frame), 'undefined');
  });
});
