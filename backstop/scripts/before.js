const readiness = require('./readiness');
const homepageNews = require('./homepage-news');
const { safeUrl } = require('./diagnostic-utils');

// Sends a target-origin request with the credentials and hands the response
// to the browser as it is, redirects included. Playwright applies headers set
// with route.fallback() or route.continue() to every redirect hop of the
// request, including hops to other hosts, and never routes those hops. Here
// Playwright fetches without following redirects, so the browser follows
// Location itself and the header goes to the target origin only.
async function authenticated(route, authorization, capture, origin) {
  const request = route.request();
  let response;
  try {
    response = await route.fetch({ headers: { ...request.headers(), authorization }, maxRedirects: 0, timeout: 0 });
  } catch (error) {
    // Report the failure the browser would have seen; this also ends the
    // request when the page closes while it is pending.
    const message = String(error.message);
    const reason = /ECONNREFUSED/.test(message) ? 'connectionrefused'
      : /ENOTFOUND|EAI_AGAIN/.test(message) ? 'namenotresolved'
        : /ECONNRESET|socket hang up/.test(message) ? 'connectionreset' : 'failed';
    return route.abort(reason).catch(() => {});
  }
  const location = response.headers().location;
  if (response.status() >= 300 && response.status() < 400 && location) {
    const next = new URL(location, request.url());
    // A hop within the target origin is not routed either, so it goes without
    // the up-front credentials. Targets that answer with a 401 challenge get
    // them from the context credentials; readiness.navigation() reloads a
    // main document whose redirect target rejected the hop.
    if (next.origin === origin) {
      next.hash = '';
      capture.redirectHops.add(next.href);
      capture.credentialRedirects.push({ type: request.resourceType(), from: safeUrl(request.url()), to: safeUrl(next.href) });
    }
  }
  return route.fulfill({ response }).catch(() => {});
}

module.exports = async (page, scenario, viewport, isReference, browserContext, config = {}) => {
  const capture = readiness.monitor(page, scenario, viewport, isReference, config);
  require('./responsive-image-capture')(page);
  await page.addInitScript(require('./tableau-readiness'));
  if (scenario.label === 'Homepage') await page.addInitScript(require('./homepage-banner'));
  const target = new URL(isReference && scenario.referenceUrl || scenario.url);
  // Credentials go with the first request to the target origin and never to
  // other origins. They are kept out of the URL, which Backstop copies into
  // its reports.
  const authorization = scenario.httpAuth ? require('./auth').authorization(target.hostname) : null;
  const banned = [
    'www.googletagmanager.com',
    'script.crazyegg.com',
    'www.google-analytics.com',
    'js-agent.newrelic.com',
    'translate.google.com',
    'foresee.com',
    'bam.nr-data.net',
    'maps.googleapis.com',
    '9p83os0fkf.execute-api.us-east-1.amazonaws.com/v1/waittime',
    'https://massgov.github.io/FWE/PondMaps/dfw-pond-maps-table.html',
  ];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    // The Homepage News & updates fixture image comes from the repository.
    if (new URL(url).pathname === homepageNews.fixture.path) {
      return route.fulfill({ path: homepageNews.fixture.file, contentType: 'image/svg+xml' });
    }
    const matches = banned.filter(ban => url.includes(ban));
    // Load the player UI for its diagnostic check, but don't stream video.
    const videoMedia = route.request().resourceType() === 'media' &&
      /(^|\.)(vimeo\.com|vimeocdn\.com|youtube\.com|youtube-nocookie\.com|googlevideo\.com)$/.test(new URL(url).hostname);
    if (matches.length || videoMedia) {
      capture.blocked.add(url);
      return route.abort();
    }
    if (authorization && new URL(url).origin === target.origin) {
      return authenticated(route, authorization, capture, target.origin);
    }
    return route.fallback();
  });

  if (process.env.MASS_BYPASS_RATE_LIMIT) {
    await browserContext.setExtraHTTPHeaders({ 'mass-bypass-rate-limit': process.env.MASS_BYPASS_RATE_LIMIT });
  }

  const url = target;
  if (scenario.httpAuth) {
    // Context credentials also answer 401 challenges after redirects. Scope
    // them to the target origin only.
    await browserContext.setHTTPCredentials({ ...require('./auth').credentials(url.hostname), origin: url.origin });
  }
  await browserContext.addCookies([
    {
      name: 'im-bypass',
      value: 'true',
      url: url.origin,
    },
  ]);

  try {
    await readiness.warmup(browserContext, url.href, scenario.expectedStatus ?? 200, { ...config.warmup, ...(authorization ? { headers: { authorization } } : {}) });
  } catch (error) {
    readiness.save(page, { outcome: 'readiness-failure', stage: 'warmup', error: error.message });
    throw error;
  }
};
