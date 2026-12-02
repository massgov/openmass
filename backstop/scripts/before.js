const readiness = require('./readiness');
const homepageNews = require('./homepage-news');

module.exports = async (page, scenario, viewport, isReference, browserContext, config = {}) => {
  const capture = readiness.monitor(page, scenario, viewport, isReference, config);
  require('./responsive-image-capture')(page);
  await page.addInitScript(require('./tableau-readiness'));
  if (scenario.label === 'Homepage') await page.addInitScript(require('./homepage-banner'));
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
    return route.fallback();
  });

  if (process.env.MASS_BYPASS_RATE_LIMIT) {
    await browserContext.setExtraHTTPHeaders({ 'mass-bypass-rate-limit': process.env.MASS_BYPASS_RATE_LIMIT });
  }

  const url = new URL(isReference && scenario.referenceUrl || scenario.url);
  if (scenario.httpAuth) {
    // Context credentials survive absolute redirects and also apply to the
    // warmup request client. Scope them to the target origin only, and keep
    // them out of the URL, which Backstop copies into its reports.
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
    await readiness.warmup(browserContext, url.href, scenario.expectedStatus ?? 200);
  } catch (error) {
    readiness.save(page, { outcome: 'readiness-failure', stage: 'warmup', error: error.message });
    throw error;
  }
};
