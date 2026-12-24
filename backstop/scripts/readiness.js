const fs = require('node:fs');
const path = require('node:path');
const { safeUrl, safeMessage, redact } = require('./diagnostic-utils');

const captures = new WeakMap();
const transient = status => status === 408 || status === 429 || status >= 500;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const videoSelector = 'iframe[src*="player.vimeo.com/video/"], iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]';
const contentIframeSelector = '.js-ma-responsive-iframe iframe, .ma__iframe__container iframe';
const timeoutError = message => Object.assign(new Error(message), { name: 'TimeoutError' });
// An error caused by an embed itself: an HTTP error, a failed navigation or a
// frame that is missing. Together with timeouts, only these turn a
// third-party embed into a placeholder; any other error fails the capture.
const embedError = message => Object.assign(new Error(message), { embed: true });
const embedCaused = error => error?.embed === true || error?.name === 'TimeoutError';
// Only timeouts and network errors are retried, including a stylesheet that
// failed with a network error. Deterministic failures (a stylesheet with an
// HTTP error or the wrong content type, an unexpected status after the
// navigation retries) are not.
const retryable = error => error?.name === 'TimeoutError' || /net::ERR_/.test(error?.message || '');
// Content links to production by absolute URL, so on stage, Tugboat or a
// feature environment the same image or frame can come from www.mass.gov.
// These hosts are first-party together with the host under test, so an
// element is strict or soft in the same way on every target. forms.mass.gov
// and all other hosts are third-party.
const productionHosts = ['www.mass.gov', 'mass.gov'];
const firstPartyHosts = page => [...new Set([new URL(page.url()).hostname, ...productionHosts])];
const isExternal = (source, hosts) => {
  try {
    const url = new URL(source);
    return /^https?:$/.test(url.protocol) && !hosts.includes(url.hostname);
  } catch { return false; }
};

// guard() gives every readiness attempt its own attempt object and passes it
// to the steps. Before it reloads the page for a retry, it aborts the signal
// of the abandoned attempt. Steps check their own attempt's signal before
// they change the page or record diagnostics, and work on element handles,
// which never resolve into the reloaded document. So an abandoned attempt
// cannot touch the retried page or the next attempt's diagnostics.
function createAttempt(scenario = {}) {
  const captureTimeout = scenario.captureTimeout ?? 90000;
  return {
    signal: { aborted: false },
    // Image failures inside captured frames, kept for the diagnostics.
    frameImages: [],
    embedTimeout: scenario.embedTimeout ?? 30000,
    // Waits for third-party content end here at the latest, which leaves the
    // rest of the capture deadline for the steps after the embeds.
    embedLimit: Date.now() + captureTimeout - Math.min(10000, captureTimeout / 4),
    embedDeadline: undefined,
    embedFailures: []
  };
}

// All embed waits of an attempt (Caspio, iFrame Resizer, content iframes and
// Gravity Forms) share one deadline: embedTimeout from the first of them, but
// no later than embedLimit. Stuck embeds therefore cannot add up past the
// capture deadline, and an embed that already timed out is not waited for
// again.
function embedDeadline(attempt) {
  attempt.embedDeadline ??= Math.min(Date.now() + attempt.embedTimeout, attempt.embedLimit);
  return attempt.embedDeadline;
}

function check(signal) {
  if (signal?.aborted) throw Object.assign(new Error('Readiness attempt was cancelled for a retry'), { name: 'CancelledError' });
}

// Waits for a browser condition in a page or frame. Without a deadline it
// waits up to the capture deadline (the page's default timeout). After the
// deadline the condition is checked once, without waiting, so content that is
// already there is still captured.
async function waitUntil(target, condition, deadline, message) {
  if (deadline === undefined) {
    await target.waitForFunction(condition);
  } else if (deadline > Date.now()) {
    await target.waitForFunction(condition, undefined, { timeout: deadline - Date.now() });
  } else if (!await target.evaluate(condition).catch(() => false)) {
    throw timeoutError(message);
  }
}

// Serializable browser function: covers an element with a neutral box of the
// same size, used for embeds whose content is not compared.
function coverWithPlaceholder(element, { label, marker, icon = false }) {
  const placeholder = document.createElement('div');
  placeholder.dataset[marker] = 'true';
  placeholder.setAttribute('role', 'img');
  placeholder.setAttribute('aria-label', label);
  placeholder.style.cssText = 'all: initial; position: absolute; left: 0; top: 0; box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: #eee; border: 1px solid #ccc; color: #555; font: 14px Arial, sans-serif; pointer-events: none; z-index: 1;';
  if (icon) {
    const triangle = document.createElement('span');
    triangle.style.cssText = 'all: initial; width: 0; height: 0; border-top: 16px solid transparent; border-bottom: 16px solid transparent; border-left: 25px solid #555;';
    placeholder.append(triangle);
  }
  placeholder.append(document.createTextNode(label));
  element.parentElement.appendChild(placeholder);
  const align = () => {
    const rect = element.getBoundingClientRect();
    placeholder.style.width = `${rect.width}px`;
    placeholder.style.height = `${rect.height}px`;
    placeholder.style.left = '0px';
    placeholder.style.top = '0px';
    const origin = placeholder.getBoundingClientRect();
    placeholder.style.left = `${rect.left - origin.left}px`;
    placeholder.style.top = `${rect.top - origin.top}px`;
  };
  new ResizeObserver(align).observe(element);
  align();
}

function monitor(page, scenario, viewport, isReference, config = {}) {
  const capture = {
    scenario: scenario.label, viewport: viewport.label,
    url: safeUrl(isReference && scenario.referenceUrl || scenario.url),
    expectedStatus: scenario.expectedStatus ?? 200,
    requests: [], errors: [], blocked: new Set(), stylesheets: new Map(), frameResponses: new WeakMap(),
    embedFailures: [], frameImages: [], retries: [],
    // Redirects within the target origin that the browser followed without
    // the up-front credentials (see before.js), as diagnostics and as URLs.
    credentialRedirects: [], redirectHops: new Set(),
    directory: config.diagnosticsPath || path.resolve(__dirname, '../diagnostics'),
    name: `${isReference ? 'reference' : 'test'}-${scenario.label}-${viewport.label}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
  };
  captures.set(page, capture);
  page.on('response', response => {
    const request = response.request();
    if (request.isNavigationRequest()) capture.frameResponses.set(request.frame(), { status: response.status(), url: response.url() });
    if (request.resourceType() === 'stylesheet') capture.stylesheets.set(response.url(), { status: response.status(), contentType: response.headers()['content-type'] || '' });
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      // A previous attempt's failed CSS must not invalidate the next document
      // while its replacement stylesheet is still loading.
      capture.stylesheets.clear();
      capture.navigation = { status: response.status(), url: safeUrl(response.url()) };
    }
    if (response.status() >= 400) capture.requests.push({ type: request.resourceType(), status: response.status(), url: safeUrl(response.url()) });
  });
  page.on('requestfailed', request => {
    if (request.isNavigationRequest()) capture.frameResponses.set(request.frame(), { error: request.failure()?.errorText });
    // Chromium also reports an HTTP error stylesheet as failed (net::ERR_ABORTED)
    // after its response; keep the status, which decides whether to retry.
    if (request.resourceType() === 'stylesheet') capture.stylesheets.set(request.url(), { ...capture.stylesheets.get(request.url()), error: request.failure()?.errorText });
    if (!capture.blocked.has(request.url())) capture.requests.push({ type: request.resourceType(), url: safeUrl(request.url()), error: request.failure()?.errorText });
  });
  // Do not serialize console arguments: Tableau tokens can appear in SDK logs.
  page.on('pageerror', error => capture.errors.push({ name: error.name, message: safeMessage(error.message) }));
  page.on('close', () => {
    if (!capture.finished) save(page, { outcome: 'readiness-failure', stage: 'navigation', error: 'Capture closed before readiness completed' });
  });
  return capture;
}

// An image that failed or timed out, for imageErrors. frame is the URL of
// the captured iframe that contains it, if any.
function imageError(capture, image, frame) {
  const entry = { frame, element: image.element, source: image.source, thirdParty: image.thirdParty };
  if (image.state === 'timeout') return { ...entry, error: 'Third-party image did not finish loading before its deadline' };
  const failure = capture.requests.findLast(request => request.url === safeUrl(image.source));
  return { ...entry, status: failure?.status, error: failure?.error || 'Image failed to load or decode' };
}

function save(page, details) {
  const capture = captures.get(page);
  if (!capture) return;
  capture.finished = true;
  fs.mkdirSync(capture.directory, { recursive: true });
  const { directory, name, blocked, finished, stylesheets, frameResponses, redirectHops, frameImages, ...diagnostic } = capture;
  const imageErrors = [
    ...(details.state?.images || []).filter(image => image.state === 'error' || image.state === 'timeout').map(image => imageError(capture, image)),
    ...frameImages.map(image => imageError(capture, image, safeUrl(image.frame)))
  ];
  fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify({ ...diagnostic, ...details, imageErrors }, redact, 2));
  summarize(capture, imageErrors);
}

// Prints one warning line per kind of soft outcome of a capture, so the CI log
// shows what the JSON diagnostics record. Retries are announced when they
// happen.
function summarize(capture, imageErrors) {
  const label = `${capture.scenario} (${capture.viewport})`;
  const list = items => items.slice(0, 3).join('; ') + (items.length > 3 ? `; and ${items.length - 3} more` : '');
  if (capture.embedFailures.length) {
    console.warn(`[Embed] ${label}: ${capture.embedFailures.length} third-party embed(s) captured as a placeholder or as they are: ${list(capture.embedFailures.map(failure => `${failure.type}${failure.source ? ` ${failure.source}` : ''} (${safeMessage(failure.reason)})`))}`);
  }
  if (imageErrors.length) {
    const shown = source => String(source).startsWith('data:') ? '[inline image]' : safeUrl(source);
    console.warn(`[Images] ${label}: ${imageErrors.length} image(s) failed or did not finish and are captured as they are: ${list(imageErrors.map(image => `${shown(image.source)} (${image.status || image.error})`))}`);
  }
  if (capture.homepageNews?.state === 'masked' || capture.homepageNews?.state === 'skipped') {
    console.warn(`[Homepage news] ${label}: ${capture.homepageNews.state}: ${capture.homepageNews.reason}`);
  }
  if (capture.credentialRedirects.length) {
    console.warn(`[Auth] ${label}: ${capture.credentialRedirects.length} redirect(s) within the target origin were followed by the browser without the up-front credentials: ${list(capture.credentialRedirects.map(hop => `${hop.from} -> ${hop.to}`))}`);
  }
}

// Adds a value to the capture diagnostics, e.g. the homepage news outcome.
function note(page, key, value) {
  const capture = captures.get(page);
  if (capture) capture[key] = value;
}

// Waits for a third-party widget that renders into the page itself. When it
// does not finish before the embed deadline, the capture continues with the
// widget as it is and the failure is listed in embedFailures.
async function thirdPartyWidget(page, scenario, type, condition, attempt = createAttempt(scenario)) {
  try {
    await waitUntil(page, condition, embedDeadline(attempt), `${type} did not finish before the embed deadline`);
  } catch (error) {
    check(attempt.signal);
    if (error.name !== 'TimeoutError') throw error;
    attempt.embedFailures.push({ type, reason: `Did not finish before the embed deadline (embedTimeout ${attempt.embedTimeout}ms)` });
  }
}

// Gives up after the given number of attempts or after maxWait milliseconds,
// whichever comes first. maxWait includes the requests themselves, so slow or
// hanging responses reduce the number of attempts instead of adding to the wait.
async function warmup(context, url, expectedStatus = 200, { attempts = 3, delay = 1000, maxDelay = Infinity, maxWait = Infinity, timeout = 15000, headers } = {}) {
  const deadline = Date.now() + maxWait;
  let lastAnswer;
  for (let attempt = 1; ; attempt++) {
    let status;
    let failure;
    try {
      // Playwright treats a zero timeout as no timeout.
      const response = await context.request.get(url, { timeout: Math.max(1, Math.min(timeout, deadline - Date.now())), headers });
      status = response.status();
      await response.dispose();
      if (status === expectedStatus) return;
      failure = lastAnswer = new Error(`Expected HTTP ${expectedStatus}, received ${status} at ${safeUrl(url)}`);
    } catch (error) {
      failure = new Error(`Warmup request failed (${error.name}) at ${safeUrl(url)}`);
    }
    if (attempt === attempts || status !== undefined && !transient(status)) throw failure;
    const wait = Math.min(delay * 2 ** (attempt - 1), maxDelay);
    if (Date.now() + wait >= deadline) {
      // The last request may have been cut short by the deadline, which says
      // nothing about the site; report the last real answer when there is one.
      throw new Error(`Site was not ready within ${maxWait / 1000}s. ${(lastAnswer ?? failure).message}`);
    }
    console.warn(`[Readiness] Warmup attempt ${attempt} failed; retrying ${safeUrl(url)}`);
    await pause(wait);
  }
}

async function navigation(page, scenario, { attempts = 3, delay = 1000, attempt: run } = {}) {
  const capture = captures.get(page);
  // Each reload below is checked first: an attempt abandoned while it waits
  // between navigation retries must not reload the retried page.
  for (let attempt = 1, hops = 0; ;) {
    check(run?.signal);
    const status = capture?.navigation?.status;
    if (status === (scenario.expectedStatus ?? 200)) return;
    // The browser followed a redirect within the target origin without the
    // credentials (see before.js), and the target rejected that hop, e.g.
    // stage answers 503. A reload requests the redirect target itself, which
    // goes through the route and carries the credentials.
    const current = new URL(page.url());
    current.hash = '';
    if (capture?.redirectHops.delete(current.href) && hops++ < 5) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      continue;
    }
    if (status === undefined || !transient(status) || attempt >= attempts) {
      throw new Error(`Expected HTTP ${scenario.expectedStatus ?? 200}, received ${status ?? 'no main document response'}`);
    }
    await pause(delay * 2 ** (attempt - 1));
    check(run?.signal);
    attempt++;
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
}

// Waits until every active linked stylesheet has loaded. timeout bounds one
// call, so a caller that retries (the CI preflight) gets a real next attempt.
async function styles(page, scenario, { timeout, attempt } = {}) {
  if (scenario.skipStylesheets) return;
  const signal = attempt?.signal;
  const deadline = timeout === undefined ? undefined : Date.now() + timeout;
  while (true) {
    check(signal);
    if (deadline !== undefined && Date.now() >= deadline) throw timeoutError(`Stylesheets did not finish loading within ${timeout}ms`);
    const links = await page.evaluate(() => [...document.querySelectorAll('link[rel~="stylesheet"]')]
      .filter(link => !link.disabled && matchMedia(link.media || 'all').matches)
      .map(link => ({ url: link.href, sheet: !!link.sheet })));
    const responses = captures.get(page)?.stylesheets;
    for (const link of links) {
      const response = responses?.get(link.url);
      // An HTTP error or the wrong content type fails at once. Only a network
      // error without a response carries net::ERR_ and is retried.
      if (response?.status >= 400) throw new Error(`Stylesheet failed: ${safeUrl(link.url)} (HTTP ${response.status})`);
      if (response?.status && !/text\/css/i.test(response.contentType)) throw new Error(`Stylesheet failed: ${safeUrl(link.url)} (content type ${response.contentType || 'missing'})`);
      if (response?.error) throw new Error(`Stylesheet failed: ${safeUrl(link.url)} (${response.error})`);
    }
    if (links.length && links.every(link => link.sheet && (/^(data:|blob:)/.test(link.url) || responses?.has(link.url)))) return;
    await page.waitForTimeout(100);
  }
}

async function scrollPage(page, attempt) {
  // Visit each viewport, rather than jumping to the footer and missing lazy
  // images/IntersectionObservers in the middle. Bound growing/infinite pages.
  const signal = attempt?.signal;
  for (let index = 0; index < 200; index++) {
    check(signal);
    const bottom = await page.evaluate(() => {
      window.scrollBy(0, Math.max(100, innerHeight * 0.8));
      return scrollY + innerHeight >= document.documentElement.scrollHeight;
    });
    await page.waitForTimeout(75);
    if (bottom) return;
  }
  throw new Error('Page did not reach the bottom after 200 scroll steps');
}

async function homepageBanner(page, attempt) {
  const signal = attempt?.signal;
  await page.waitForFunction(() => ['selected', 'ready', 'error'].includes(window.__backstopHomepageBanner?.state));
  check(signal);
  const selection = await page.evaluate(() => window.__backstopHomepageBanner);
  if (selection.state === 'error') throw new Error(selection.error);
  await page.waitForFunction(() => {
    const image = window.drupalSettings.homepage_background_images[0];
    const source = matchMedia('(min-width: 801px)').matches ? image.image_url : image.image_url_mobile;
    const expected = new URL(source, document.baseURI).href;
    // The banner that shows the selected image, whatever its generated ID.
    const banner = [...document.querySelectorAll('body.is-front .ma__search-banner')]
      .find(element => getComputedStyle(element).backgroundImage.includes(expected));
    if (!banner) return false;
    const text = html => {
      const node = document.createElement('div');
      node.innerHTML = html || '';
      return node.textContent.replace(/\s+/g, ' ').trim();
    };
    const creditLocation = banner.querySelector('.ma__banner-credit__image-name');
    const creditAuthor = banner.querySelector('.ma__banner-credit__image-author');
    return creditLocation && creditAuthor && text(creditLocation.innerHTML) === text(image.image_location) && text(creditAuthor.innerHTML) === text(image.image_credit);
  });
  check(signal);
  await page.evaluate(() => { window.__backstopHomepageBanner.state = 'ready'; });
}

async function videoPlayers(page, attempt) {
  const capture = captures.get(page);
  const signal = attempt?.signal;
  let index = 0;
  for (const iframe of await page.$$(videoSelector)) {
    check(signal);
    if (!await iframe.isVisible()) continue;
    if (await iframe.getAttribute('data-backstop-video-state') === 'placeholder') continue;
    index++;
    const source = safeUrl(await iframe.evaluate(element => element.src));
    let playerCheck = 'unverified';
    let message;
    try {
      await iframe.scrollIntoViewIfNeeded();
      const frame = await iframe.contentFrame();
      if (!frame) throw new Error('Frame not attached');
      const response = capture.frameResponses.get(frame);
      if (response?.error) throw new Error(`Navigation failed (${response.error})`);
      if (response?.status >= 400) throw new Error(`HTTP ${response.status}`);
      await frame.getByRole('button', { name: /\b(play|pause)\b/i }).first().waitFor({ state: 'visible', timeout: 5000 });
      await frame.evaluate(() => document.querySelectorAll('video').forEach(video => video.pause()));
      playerCheck = 'rendered';
      message = 'Player controls rendered; playback was not tested';
      fs.mkdirSync(capture.directory, { recursive: true });
      await iframe.screenshot({ path: path.join(capture.directory, `${capture.name}-video-${index}.png`), timeout: 2000 }).catch(() => {});
    } catch (error) {
      check(signal);
      const failure = capture.requests.findLast(request => request.url === source && request.status);
      message = failure ? `HTTP ${failure.status}` : error.name === 'TimeoutError' ? 'Player controls were not visible within 5 seconds' : safeMessage(error.message);
    }
    check(signal);
    const log = playerCheck === 'rendered' ? console.log : console.warn;
    log(`[Video check] ${capture.scenario}: ${source} - ${playerCheck}: ${message}`);
    await iframe.evaluate((element, result) => {
      element.dataset.backstopVideoCheck = result.playerCheck;
      element.dataset.backstopVideoMessage = result.message;
    }, { playerCheck, message });
    if (await iframe.getAttribute('data-backstop-video-state') === 'placeholder') continue;
    await iframe.evaluate(coverWithPlaceholder, { label: 'Video', marker: 'backstopVideoPlaceholder', icon: true });
    // Keep the original frame and its layout; no provider content is needed.
    await iframe.evaluate(element => {
      element.style.setProperty('opacity', '0', 'important');
      element.dataset.backstopVideoState = 'placeholder';
    });
  }
}

// Tableau is a third-party embed. A visualization that reported an error or
// made no progress is covered with a placeholder and listed in diagnostics,
// instead of failing the whole capture. A failure message rendered by the site
// itself (.ma_tableau_error, for example when the token endpoint fails) stays
// visible as page content and is listed with the reason site-error.
async function tableauPlaceholders(page, attempt = createAttempt()) {
  const { signal } = attempt;
  check(signal);
  const failures = await page.evaluate(() => {
    const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
    return [...document.querySelectorAll('.ma_tableau_container')].filter(visible).flatMap(container => {
      if (container.dataset.backstopTableauState) return [];
      const embed = container.querySelector('iframe, tableau-viz, [data-tableau-url]');
      const source = embed?.getAttribute('src') || embed?.dataset?.tableauUrl || '';
      if (container.querySelector('.ma_tableau_error')) {
        container.dataset.backstopTableauState = 'site-error';
        return [{ type: 'tableau', source, reason: 'site-error' }];
      }
      // timeout or api-unavailable, set by markStuckTableau().
      const reason = container.dataset.backstopTableauTimeout || (container.dataset.tableauState === 'error' ? 'error' : '');
      if (!reason) return [];
      // Keep the container and its layout; hide the partial visualization.
      [...container.children].forEach(child => child.style.setProperty('visibility', 'hidden', 'important'));
      container.dataset.backstopTableauState = 'placeholder';
      return [{ type: 'tableau', source, reason }];
    });
  });
  for (const container of await page.$$('.ma_tableau_container[data-backstop-tableau-state="placeholder"]:not([data-backstop-tableau-covered])')) {
    check(signal);
    await container.evaluate(coverWithPlaceholder, { label: 'Tableau visualization unavailable', marker: 'backstopTableauPlaceholder' });
    await container.evaluate(element => { element.dataset.backstopTableauCovered = 'true'; });
  }
  check(signal);
  for (const failure of failures) {
    attempt.embedFailures.push({ ...failure, source: safeUrl(new URL(failure.source || page.url(), page.url()).href) });
  }
  return failures.length;
}

async function tableauSnapshots(page, scenario = {}, attempt = createAttempt(scenario)) {
  for (const iframe of await page.$$('.ma_tableau_container:not([data-backstop-tableau-state]) iframe')) {
    check(attempt.signal);
    if (!await iframe.isVisible() || await iframe.getAttribute('data-backstop-tableau-snapshot')) continue;
    await iframe.scrollIntoViewIfNeeded();
    const frame = await iframe.contentFrame();
    if (!frame) throw new Error('Tableau frame was not attached');
    await frameSnapshot(iframe, frame, { containerSelector: '.ma_tableau_container', marker: 'backstopTableauSnapshot', attempt, hosts: firstPartyHosts(page), thirdPartyImageTimeout: scenario.thirdPartyImageTimeout });
  }
}

async function gravityForm(iframe, frame, deadline, attempt) {
  const { signal } = attempt;
  check(signal);
  await iframe.evaluate(element => { element.dataset.backstopFormState = 'loading'; });
  await waitUntil(frame, () => {
    const visible = element => element && element.getClientRects().length &&
      getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).opacity !== '0';
    const wrapper = document.querySelector('.gform_wrapper');
    const form = wrapper?.querySelector('form');
    return visible(wrapper) && visible(form) &&
      [...form.querySelectorAll('input:not([type="hidden"]), select, textarea, button')].some(visible) &&
      ![...document.querySelectorAll('.gform_ajax_spinner, .gform-loader, .gform-theme-spinner, [data-js="gform-loader"]')].some(visible);
  }, deadline, 'Gravity form did not initialize before the embed deadline');
  // Gravity may reveal the form before iFrame Resizer's next height message.
  // Do not freeze a small loading frame and clip the initialized form below it.
  while (true) {
    check(signal);
    const contentHeight = await frame.evaluate(() => Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
    if (await iframe.evaluate(element => element.clientHeight) >= contentHeight - 2) break;
    if (deadline !== undefined && Date.now() >= deadline) throw timeoutError('Gravity form frame did not resize to the form before the embed deadline');
    await frame.waitForTimeout(100);
  }
  check(signal);
  await iframe.evaluate(element => { element.dataset.backstopFormState = 'ready'; });
}

async function frameSnapshot(iframe, frame, { containerSelector, marker, deadline, attempt, hosts, thirdPartyImageTimeout }) {
  // External frames aren't part of our monitored document/CSS responses. A
  // frame that has rendered gets two more seconds after the embed deadline to
  // settle: that is capture work, not waiting for the embed. Images inside
  // the frame are first-party or third-party by the hosts of the page.
  const state = await assets(frame, { skipStylesheets: true, thirdPartyImageTimeout }, { stableFor: 500, deadline: deadline === undefined ? undefined : Math.max(deadline, Date.now() + 2000), attempt, hosts });
  check(attempt.signal);
  attempt.frameImages.push(...state.images.filter(image => image.state === 'error' || image.state === 'timeout').map(image => ({ ...image, frame: frame.url() })));
  await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // Capture cross-origin content while visible: Chromium may omit it from
  // the full-page shot even when the embedded application has finished loading.
  const bitmap = await iframe.screenshot({ animations: 'disabled', timeout: 10000 });
  check(attempt.signal);
  await iframe.evaluate(async (element, { source, containerSelector, marker }) => {
    let owner = element;
    while (!owner.closest(containerSelector) && owner.getRootNode().host) owner = owner.getRootNode().host;
    const container = owner.closest(containerSelector);
    if (!container) throw new Error('Iframe container was not found');
    let rect = element.getBoundingClientRect();
    const image = document.createElement('img');
    image.src = source;
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.dataset[marker] = 'true';
    image.style.cssText = `all: initial; position: absolute; left: 0; top: 0; width: ${rect.width}px; height: ${rect.height}px; z-index: 1; pointer-events: none;`;
    container.appendChild(image);
    await image.decode();
    // Embed messages/focus handlers can scroll the parent while decoding.
    // Measure both elements in the same current coordinate system.
    rect = element.getBoundingClientRect();
    const origin = image.getBoundingClientRect();
    image.style.left = `${rect.left - origin.left}px`;
    image.style.top = `${rect.top - origin.top}px`;
    // Retain the iframe in the flow, including its dimensions and selectors.
    element.style.setProperty('opacity', '0', 'important');
    element.dataset[marker] = 'true';
  }, { source: `data:image/png;base64,${bitmap.toString('base64')}`, containerSelector, marker });
}

const resizeSelector = '.js-ma-responsive-iframe iframe[height=auto]:not([data-backstop-video-state="placeholder"]):not([data-backstop-embed-timeout])';

// Waits for iFrame Resizer to size each responsive frame with height=auto. A
// first-party frame keeps the capture waiting. Third-party frames get the
// shared embed deadline; then they are listed in embedFailures and marked, so
// contentIframeSnapshots() covers them without waiting again.
async function iframeResizing(page, scenario = {}, attempt = createAttempt(scenario)) {
  const { signal } = attempt;
  const hosts = firstPartyHosts(page);
  let deadline;
  while (true) {
    check(signal);
    const pending = await page.$$eval(resizeSelector, frames => frames.map(iframe => iframe.src));
    if (!pending.length) return;
    deadline ??= embedDeadline(attempt);
    if (Date.now() >= deadline && pending.every(source => isExternal(source, hosts))) break;
    await page.waitForTimeout(100);
  }
  // The parent script is ours (iframe_resizer_parent.js); the framed pages
  // are not. When no frame on the page was resized, make sure the parent
  // script still handles a resize message before blaming the frames.
  if (!await page.$('.js-ma-responsive-iframe iframe[data-resized]') && await parentIgnoresResize(page, signal)) {
    throw new Error('iFrame Resizer did not resize any frame, and its parent script did not handle a resize message (iframe_resizer_parent.js)');
  }
  check(signal);
  const reason = `Not resized by iFrame Resizer before the embed deadline (embedTimeout ${attempt.embedTimeout}ms)`;
  const sources = await page.$$eval(resizeSelector, (frames, reason) => frames.map(iframe => {
    iframe.dataset.backstopEmbedTimeout = reason;
    return iframe.src;
  }), reason);
  for (const source of sources) attempt.embedFailures.push({ type: 'iframe', source: safeUrl(source), reason });
}

// Sends a resize message from a pending frame, as iFrame Resizer's script in
// the framed page would, with the frame's current height so that the layout
// does not change, and undoes the resize. Returns true when the parent script
// did not react. When no frame has loaded a document that can send the
// message, there is nothing to conclude and it returns false.
async function parentIgnoresResize(page, signal) {
  const capture = captures.get(page);
  for (const iframe of await page.$$(resizeSelector)) {
    check(signal);
    const frame = await iframe.contentFrame();
    // Playwright waits for the document of a frame that is still navigating.
    if (!frame || !capture?.frameResponses.get(frame)?.status) continue;
    const height = await iframe.evaluate(element => element.clientHeight);
    const sent = await Promise.race([
      frame.evaluate(height => { parent.postMessage({ height }, '*'); return true; }, height).catch(() => false),
      pause(1000).then(() => false)
    ]);
    if (!sent) continue;
    for (const stop = Date.now() + 1000; Date.now() < stop;) {
      check(signal);
      if (await iframe.evaluate(element => element.hasAttribute('data-resized'))) {
        await iframe.evaluate(element => {
          element.setAttribute('height', 'auto');
          element.removeAttribute('data-resized');
        });
        return false;
      }
      await pause(50);
    }
    return true;
  }
  return false;
}

// Third-party content iframes are embeds: when one fails or does not render
// before the embed deadline, it is covered with a placeholder and listed in
// diagnostics. A first-party frame still fails the capture, as does any
// failure that is not caused by the embed.
async function contentIframeSnapshots(page, scenario = {}, attempt = createAttempt(scenario)) {
  let count = 0;
  const capture = captures.get(page);
  const { signal } = attempt;
  const hosts = firstPartyHosts(page);
  for (const iframe of await page.$$(contentIframeSelector)) {
    check(signal);
    if (!await iframe.isVisible() || await iframe.evaluate(element => element.matches('iframe[src*="vimeo.com/"], iframe[src*="youtube.com/"], iframe[src*="youtube-nocookie.com/"]') || !!element.closest('.ma_tableau_container'))) continue;
    count++;
    const { source, timedOut } = await iframe.evaluate(element => ({ source: element.src, timedOut: element.dataset.backstopEmbedTimeout }));
    check(signal);
    if (capture.blocked.has(source)) {
      await iframe.evaluate(element => { element.dataset.backstopIframeState = 'blocked'; });
      continue;
    }
    const external = isExternal(source, hosts);
    await iframe.evaluate(element => { element.dataset.backstopIframeState = 'loading'; });
    try {
      // An embed that timed out in an earlier wait is not waited for again.
      if (timedOut) throw embedError(timedOut);
      const deadline = external ? embedDeadline(attempt) : undefined;
      await iframe.scrollIntoViewIfNeeded();
      const frame = await iframe.contentFrame();
      if (!frame) throw embedError('Frame was not attached');
      while (true) {
        check(signal);
        const response = capture.frameResponses.get(frame);
        if (response?.status) await iframe.evaluate((element, status) => { element.dataset.backstopIframeStatus = status; }, String(response.status));
        if (response?.error) throw embedError(`Navigation failed (${response.error})`);
        // Capture a rendered 404 page as content so it appears in the visual
        // comparison. Other errors stop this frame: a third-party frame becomes
        // a placeholder below, a first-party frame fails the capture.
        if (response?.status >= 400 && response.status !== 404) throw embedError(`HTTP ${response.status}`);
        if ((response?.status >= 200 && (response.status < 300 || response.status === 404) && frame.url() !== 'about:blank') || await iframe.getAttribute('srcdoc') !== null) break;
        if (deadline !== undefined && Date.now() >= deadline) throw timeoutError('Embedded content did not load before the embed deadline');
        await page.waitForTimeout(100);
      }
      await waitUntil(frame, () => {
        const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
        return document.readyState === 'complete' && document.body &&
          ![...document.querySelectorAll('[aria-busy="true"], [role="progressbar"]')].some(visible) &&
          (document.body.innerText.trim().length > 0 || [...document.querySelectorAll('img[src], canvas, svg, video, input, button')].some(visible));
      }, deadline, 'Embedded content did not render before the embed deadline');
      if (await iframe.evaluate(element => element.matches('.js-gf-iframe') && element.dataset.backstopIframeStatus !== '404')) {
        await gravityForm(iframe, frame, deadline, attempt);
      }
      await frameSnapshot(iframe, frame, { containerSelector: '.js-ma-responsive-iframe, .ma__iframe__container', marker: 'backstopIframeSnapshot', deadline, attempt, hosts, thirdPartyImageTimeout: scenario.thirdPartyImageTimeout });
      check(signal);
      await iframe.evaluate(element => {
        element.dataset.backstopIframeState = element.dataset.backstopIframeStatus === '404' ? 'error-page' : 'ready';
      });
    } catch (error) {
      // An abandoned attempt stops here, before it changes anything.
      check(signal);
      if (!embedCaused(error)) throw error;
      const reason = safeMessage(error.message.split('\n')[0]);
      if (external) {
        await iframe.evaluate(coverWithPlaceholder, { label: 'Embedded content unavailable', marker: 'backstopIframePlaceholder' });
        await iframe.evaluate((element, reason) => {
          element.style.setProperty('opacity', '0', 'important');
          element.dataset.backstopIframeState = 'unavailable';
          element.dataset.backstopIframeReason = reason;
        }, reason);
        // A frame that timed out earlier was listed by that wait.
        if (!timedOut) attempt.embedFailures.push({ type: 'iframe', source: safeUrl(source), reason });
        continue;
      }
      await iframe.evaluate(element => { element.dataset.backstopIframeState = 'error'; }).catch(() => {});
      throw new Error(`Content iframe failed: ${safeUrl(source)} (${reason})`);
    }
  }
  return count;
}

// Serializable browser function: marks the visible Tableau visualizations
// that are still loading at the Tableau deadline as stuck, and returns the
// ones the site never started although the Tableau API is there. The API
// comes from public.tableau.com and is third-party; starting a visualization
// is our code (tableau_token_handler.js for v3, tableau_settings.js for v2).
function markStuckTableau() {
  const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
  const loading = [...document.querySelectorAll('.ma_tableau_container')].filter(container => visible(container) &&
    !container.dataset.backstopTableauState && !container.dataset.backstopTableauTimeout &&
    !container.querySelector('.ma_tableau_error') && (container.dataset.tableauState || 'loading') === 'loading');
  const connected = container => container.classList.contains('tableau-connected-apps') || !!container.querySelector('.ma_tableau_placeholder');
  const started = container => !!container.dataset.tableauState || !!container.querySelector('tableau-viz, iframe');
  // v3 loads one visualization at a time, so one that started and is stuck
  // holds back the ones after it.
  const queueHeld = loading.some(container => connected(container) && started(container));
  const neverStarted = [];
  for (const container of loading) {
    if (!started(container)) {
      const api = connected(container) ? !!customElements.get('tableau-viz') : typeof window.tableau?.Viz === 'function';
      if (!api) {
        container.dataset.backstopTableauTimeout = 'api-unavailable';
        continue;
      }
      if (!connected(container) || !queueHeld) {
        neverStarted.push(container.querySelector('[data-tableau-url]')?.dataset.tableauUrl || location.href);
        continue;
      }
    }
    container.dataset.backstopTableauTimeout = 'timeout';
  }
  return neverStarted;
}

// Serializable browser function shared by polling and failure diagnostics.
function snapshot({ tableOfContentsOnly = false, thirdPartyImageTimeout = 10000, firstPartyHosts = [location.hostname] } = {}) {
  const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
  const describe = element => element.id || element.className?.baseVal || element.className || element.tagName;
  const box = element => {
    const rect = element.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height].map(number => Math.round(number * 10) / 10);
  };
  // Mayflower starts with an empty, CSS-hidden TOC and populates it from the
  // configured headings. A hidden container (or just its first link) isn't
  // evidence that initialization has finished. Keep collapsed mobile links in
  // this check, and use the component's own minimum-section rule.
  const tableOfContents = [...document.querySelectorAll('.ma__sticky-toc')].map(toc => {
    const parent = toc.dataset.parent && toc.closest(toc.dataset.parent);
    const headings = parent && toc.dataset.sections ? [...parent.querySelectorAll(toc.dataset.sections)].filter(heading => !heading.matches('.ma__sticky-toc__title')) : [];
    const sections = headings.map(heading => {
      const copy = heading.cloneNode(true);
      copy.querySelectorAll('.ma__visually-hidden').forEach(hidden => hidden.remove());
      return { heading, title: copy.textContent.trim().toLowerCase() };
    });
    const count = sections.filter(section => !['related', 'contact'].includes(section.title)).length;
    const shouldRender = count >= (Number(toc.dataset.minToShow) || 3);
    // Contact is excluded from the minimum, but still receives a link.
    const expected = sections.filter(section => section.title && section.title !== 'related').map(section => section.heading);
    const anchors = [...toc.querySelectorAll('.ma__sticky-toc__column ul a')];
    const complete = anchors.length === expected.length && expected.every((heading, index) =>
      heading.id && heading.classList.contains('sticky-toc-jump-target') &&
      anchors[index].getAttribute('href') === `#${heading.id}` && anchors[index].textContent.trim());
    return {
      parent: toc.dataset.parent, sections: toc.dataset.sections, shouldRender,
      ready: !!parent && !!toc.dataset.sections && (shouldRender
        ? toc.style.display === 'block' && parent.classList.contains('toc-parent') && complete
        : toc.style.display === 'none'),
      expectedTargets: expected.map(heading => heading.id),
      display: getComputedStyle(toc).display, box: box(toc),
      links: anchors.map(anchor => ({ target: anchor.getAttribute('href'), text: anchor.textContent.trim(), box: box(anchor), display: getComputedStyle(anchor).display, visibility: getComputedStyle(anchor).visibility }))
    };
  });
  if (tableOfContentsOnly) return tableOfContents;
  const cache = window.__backstopImageDecodes ||= new WeakMap();
  const backgrounds = window.__backstopBackgroundDecodes ||= new Map();
  const now = performance.now();
  // Images not served by the site under test or production (see
  // productionHosts). A stalled request to another host must not hold the
  // capture until the capture deadline.
  const thirdParty = source => {
    try {
      const url = new URL(source, document.baseURI);
      return /^https?:$/.test(url.protocol) && !firstPartyHosts.includes(url.hostname);
    } catch { return false; }
  };
  const decode = (image, key, store) => {
    const source = image.currentSrc || image.src;
    let entry = store.get(key);
    if (!entry || entry.source !== source || entry.state === 'retry') {
      // Keep the time of the first attempt across decode retries of a source.
      entry = { source, state: 'loading', since: entry?.source === source ? entry.since : now };
      store.set(key, entry);
      image.decode().then(() => { entry.state = image.naturalWidth > 0 ? 'ready' : 'error'; }, () => {
        // A responsive source can change during decode. Retry while the new
        // request is pending; broken images report complete with zero width.
        entry.state = image.complete ? 'error' : 'retry';
      });
    }
    // First-party images keep waiting: a stalled one is a real problem and
    // still fails at the capture deadline. A third-party image is recorded as
    // a timeout and captured as it is.
    if ((entry.state === 'loading' || entry.state === 'retry') && thirdParty(source) && now - entry.since >= thirdPartyImageTimeout) {
      entry.state = 'timeout';
    }
    return entry.state;
  };
  const images = [...document.images].filter(image => visible(image) && (image.currentSrc || image.getAttribute('src')?.trim())).map(image => ({
    element: describe(image), source: image.currentSrc || image.src, thirdParty: thirdParty(image.currentSrc || image.src),
    fallbackSource: image.closest('picture') || image.hasAttribute('srcset') ? image.src : undefined,
    state: decode(image, image, cache), complete: image.complete,
    natural: [image.naturalWidth, image.naturalHeight], box: box(image),
    fit: getComputedStyle(image).objectFit, position: getComputedStyle(image).objectPosition
  }));
  const banners = [];
  for (const video of [...document.querySelectorAll('video[poster]')].filter(visible)) {
    if (!video.poster) continue;
    let entry = backgrounds.get(video.poster);
    if (!entry) {
      const image = new Image();
      image.src = video.poster;
      entry = { image };
      backgrounds.set(video.poster, entry);
    }
    images.push({ element: `${describe(video)}:poster`, source: video.poster, thirdParty: thirdParty(video.poster),
      state: decode(entry.image, entry.image, cache), box: box(video) });
  }
  for (const element of document.querySelectorAll('body *')) {
    if (!visible(element)) continue;
    for (const pseudo of [null, '::before', '::after']) {
      const style = getComputedStyle(element, pseudo);
      if (pseudo && (style.content === 'none' || style.content === 'normal')) continue;
      if (style.backgroundImage === 'none') continue;
      const sources = [...style.backgroundImage.matchAll(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/g)].map(match => match[1] || match[2] || match[3]).filter(Boolean);
      for (const source of sources) {
        let entry = backgrounds.get(source);
        if (!entry) {
          const image = new Image();
          image.src = source;
          entry = { image };
          backgrounds.set(source, entry);
        }
        images.push({ element: `${describe(element)}${pseudo || ''}`, source, thirdParty: thirdParty(source),
          state: decode(entry.image, entry.image, cache), box: box(element),
          natural: [entry.image.naturalWidth, entry.image.naturalHeight] });
      }
      if (sources.length) banners.push({ element: `${describe(element)}${pseudo || ''}`, sources, box: box(element), size: style.backgroundSize, position: style.backgroundPosition });
    }
  }
  // States: loading, ready, error (load error), timeout (no progress, marked
  // by assets()), placeholder (covered after error or timeout) and site-error
  // (the site rendered its own failure message, which stays visible).
  const tableaus = [...document.querySelectorAll('.ma_tableau_container')].filter(visible).map(element => ({
    element: describe(element),
    state: element.dataset.backstopTableauState || (element.querySelector('.ma_tableau_error') ? 'site-error'
      : element.dataset.backstopTableauTimeout ? 'timeout' : element.dataset.tableauState || 'loading'),
    // The site created the visualization: a <tableau-viz> or iframe exists,
    // or the v2 API reported it.
    started: !!element.dataset.tableauState || !!element.querySelector('tableau-viz, iframe'),
    box: box(element),
    snapshots: element.querySelectorAll('img[data-backstop-tableau-snapshot]').length
  }));
  return {
    height: document.documentElement.scrollHeight,
    fonts: document.fonts.status,
    fontErrors: [...document.fonts].filter(font => font.status === 'error').map(font => font.family),
    styles: [...document.querySelectorAll('link[rel~="stylesheet"]')].filter(link => !link.disabled && matchMedia(link.media || 'all').matches).map(link => ({ source: link.href, ready: !!link.sheet })),
    images, banners, tableaus, tableOfContents,
    homepageBanner: window.__backstopHomepageBanner || null,
    stickyNavigation: [...document.querySelectorAll('.ma__sticky-nav')].map(element => ({ position: getComputedStyle(element).position, box: box(element) })),
    videoPlayers: [...document.querySelectorAll('iframe[data-backstop-video-state]')].map(element => ({ source: element.src, state: element.dataset.backstopVideoState, playerCheck: element.dataset.backstopVideoCheck, message: element.dataset.backstopVideoMessage, box: box(element) })),
    iframes: [...document.querySelectorAll('.js-ma-responsive-iframe iframe, .ma__iframe__container iframe')].map(element => ({ source: element.src, title: element.title, state: element.dataset.backstopIframeState || 'loading', status: element.dataset.backstopIframeStatus, formState: element.dataset.backstopFormState, snapshot: !!element.dataset.backstopIframeSnapshot, box: box(element) })),
    footer: [...document.querySelectorAll('.ma__footer-new')].map(box),
    feedback: [...document.querySelectorAll('.ma__fixed-feedback-button')].map(element => ({ display: getComputedStyle(element).display, visibility: getComputedStyle(element).visibility, box: box(element) }))
  };
}

async function tableOfContents(page, attempt) {
  const signal = attempt?.signal;
  while (!(await page.evaluate(snapshot, { tableOfContentsOnly: true })).every(toc => toc.ready)) {
    check(signal);
    await page.waitForTimeout(200);
  }
}

async function assets(page, scenario, { stableFor = 1000, deadline, attempt, hosts = firstPartyHosts(page) } = {}) {
  const signal = attempt?.signal;
  // Visualizations load one after another, so measure progress, not age.
  const tableauTimeout = scenario.tableauTimeout ?? 30000;
  let lastSignature;
  let stableSince = Date.now();
  let tableauProgress;
  let tableauSince = Date.now();
  while (true) {
    check(signal);
    await styles(page, scenario, { attempt });
    const state = await page.evaluate(snapshot, { thirdPartyImageTimeout: scenario.thirdPartyImageTimeout ?? 10000, firstPartyHosts: hosts });
    check(signal);
    if (state.fontErrors.length) throw new Error(`Fonts failed to load: ${state.fontErrors.join(', ')}`);
    const progress = JSON.stringify(state.tableaus.map(viz => viz.state));
    if (progress !== tableauProgress) {
      tableauProgress = progress;
      tableauSince = Date.now();
    }
    else if (state.tableaus.some(viz => viz.state === 'loading') && (Date.now() - tableauSince >= tableauTimeout || Date.now() >= attempt?.embedLimit)) {
      // No visualization changed state for tableauTimeout, or the capture
      // deadline is near: the rest are stuck.
      const neverStarted = await page.evaluate(markStuckTableau);
      if (neverStarted.length) {
        throw new Error(`Tableau visualizations never started although the Tableau API loaded; the site's loader (tableau_token_handler.js or tableau_settings.js) did not run or failed: ${neverStarted.map(source => safeUrl(source)).join(', ')}`);
      }
      continue;
    }
    // A confirmed failure is settled browser output for visual comparison.
    // Pending requests/decodes must still finish before measuring stable layout.
    // A third-party image past its deadline is settled even while loading.
    const ready = state.images.every(image => ((image.state === 'ready' || image.state === 'error') && image.complete !== false) || image.state === 'timeout') && state.tableaus.every(viz => viz.state !== 'loading') && state.tableOfContents.every(toc => toc.ready) && state.fonts === 'loaded' && state.styles.every(style => style.ready);
    const signature = JSON.stringify(state);
    if (!ready || signature !== lastSignature) stableSince = Date.now();
    lastSignature = signature;
    if (ready && Date.now() - stableSince >= stableFor) return state;
    if (deadline !== undefined && Date.now() >= deadline) throw timeoutError('Embedded content did not settle before its deadline');
    await page.waitForTimeout(200);
  }
}

// Runs a readiness action within the capture deadline. A timeout or network
// error gets one more attempt on a reloaded page (captureRetries, default 1);
// deterministic failures fail at once. The action receives step() and the
// attempt object, which it passes to the readiness functions.
async function guard(page, scenario, action, { retries = scenario.captureRetries ?? 1 } = {}) {
  const timeout = scenario.captureTimeout ?? 90000;
  const capture = captures.get(page);
  page.setDefaultTimeout(timeout);
  page.setDefaultNavigationTimeout(Math.min(timeout, 30000));
  for (let index = 0; ; index++) {
    let timer;
    let stage = 'navigation';
    const attempt = createAttempt(scenario);
    // Diagnostics report the last attempt only.
    if (capture) Object.assign(capture, { embedFailures: attempt.embedFailures, frameImages: attempt.frameImages });
    const step = async (name, task) => {
      check(attempt.signal);
      stage = name;
      const result = await task();
      check(attempt.signal);
      return result;
    };
    try {
      const state = await Promise.race([
        action(step, attempt),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(timeoutError(`Capture readiness exceeded ${timeout}ms`)), timeout); })
      ]);
      save(page, { outcome: 'ready', state });
      return state;
    } catch (error) {
      // Stop the abandoned attempt before the page is reused.
      attempt.signal.aborted = true;
      clearTimeout(timer);
      if (index < retries && retryable(error) && !page.isClosed()) {
        const message = safeMessage(error.message);
        capture?.retries.push({ stage, error: message });
        console.warn(`[Readiness] ${scenario.label}: ${stage} failed (${message}); reloading for one more attempt`);
        try {
          await page.reload({ waitUntil: 'domcontentloaded' });
          continue;
        } catch (reloadError) {
          console.warn(`[Readiness] ${scenario.label}: the reload for the retry failed (${safeMessage(reloadError.message.split('\n')[0])}); reporting the first failure`);
        }
      }
      // Browser errors can include credential-bearing URLs. Persist our own
      // stage and sanitized state rather than SDK error stacks or DOM HTML.
      let diagnosticTimer;
      const state = await Promise.race([
        page.evaluate(snapshot, { firstPartyHosts: firstPartyHosts(page) }).catch(() => null),
        new Promise(resolve => { diagnosticTimer = setTimeout(() => resolve(null), 2000); })
      ]);
      clearTimeout(diagnosticTimer);
      save(page, { outcome: 'readiness-failure', stage, state, error: safeMessage(error.message) });
      if (capture) await page.screenshot({ path: path.join(capture.directory, `${capture.name}.png`), timeout: 2000 }).catch(() => {});
      throw new Error(`[Readiness: ${stage}] ${safeMessage(error.message)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { monitor, save, note, createAttempt, thirdPartyWidget, warmup, navigation, styles, scrollPage, homepageBanner, tableOfContents, videoPlayers, iframeResizing, tableauPlaceholders, tableauSnapshots, contentIframeSnapshots, snapshot, assets, guard };
