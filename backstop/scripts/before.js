const readiness = require('./readiness');
const homepageNews = require('./homepage-news');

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
      return route.fallback({ headers: { ...route.request().headers(), authorization } });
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
    await readiness.warmup(browserContext, url.href, scenario.expectedStatus ?? 200, authorization ? { headers: { authorization } } : {});
  } catch (error) {
    readiness.save(page, { outcome: 'readiness-failure', stage: 'warmup', error: error.message });
    throw error;
  }
};
