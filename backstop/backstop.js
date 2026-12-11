// Determine the list of urls to use with backstop
const opt = process.argv.filter(arg=>arg.match(/^--list=/));
const file = opt.length ? opt[0].replace('--list=', '') : 'all';
const withCache = process.argv.filter(arg=>arg.match(/^--cachebuster/)).length > 0;

let pages;

switch (file) {
  case 'all':
    pages = require('./all');
    break;
  default:
    throw new Error('has occurred with' + file + '.');
}

// Determine the environment we're targeting.
const opts = process.argv.filter(arg => arg.match(/^--target=/))
const viewportConfig = process.argv.filter(arg => arg.match(/^--viewport=/))
const viewportArg = viewportConfig.length ? viewportConfig[0].replace('--viewport=', '') : 'all';

const target = opts.length ? opts[0].replace('--target=', '') : 'prod';

// Protected environments receive HTTP credentials in before.js through the
// browser context. Scenarios only carry the httpAuth flag, never the values,
// because Backstop copies scenario URLs into its reports.
let base;
let httpAuth = false;
switch (target) {
  case 'prod':
    base = 'https://www.mass.gov';
    break;
  case 'local':
    base = 'http://mass-web';
    break;
  case 'test':
    // Drupal does not ask for Basic Auth on stage.mass.gov (see
    // docroot/sites/default/settings.acquia.php), but the edge answers
    // unauthenticated requests from CircleCI with 503. Send the credentials
    // when they are configured; local runs without them still work.
    base = 'https://stage.mass.gov';
    httpAuth = require('./scripts/auth').available();
    if (!httpAuth) {
      console.warn('[Backstop] LOWER_ENVIR_AUTH_USER and LOWER_ENVIR_AUTH_PASS are not set. stage.mass.gov may answer unauthenticated requests from CircleCI with 503; set them for CI runs.');
    }
    break;
  case 'tugboat': {
    const tugboat = process.argv.filter(arg => arg.match(/^--tugboat=/))
    if (tugboat.length < 1) {
      throw '--tugboat must be specified with a preview URL if --target=tugboat is set.'
    }
    base = tugboat[0].replace('--tugboat=', '');
    break;
  }
  default:
    // Fail before any capture when the credentials are missing.
    require('./scripts/auth').credentials(target);
    httpAuth = true;
    base = `https://${target}.edit.mass.gov`;
}

const scenarios = pages.map(function(page) {
  let removeSelectors = [];
  const url = new URL(`${base}${page.url}`);
  if (url.username || url.password) {
    throw new Error('Do not put credentials in Backstop URLs; Backstop writes them to its reports. Use LOWER_ENVIR_AUTH_USER and LOWER_ENVIR_AUTH_PASS instead.');
  }
  if (withCache) url.searchParams.set('cachebuster', Math.random().toString(36).substring(7));
  if (page.screens !== undefined) {
    if (page.screens.length > 0 && page.viewports === undefined) {
      page.viewports = page.screens.map(function (screen) {
        let viewport;
        switch (screen) {
          case "desktop":
            viewport = {
              "label": "desktop",
              "width": 1920,
              "height": 1080
            };
            break;
          case "tablet":
            viewport = {
              "label": "tablet",
              "width": 1024,
              "height": 768
            };
            break;
          case "mobile":
            viewport = {
              "label": "phone",
              "width": 360,
              "height": 480
            };
            break;
        }
        return viewport;
      });
    }
  }
  if (!page.showHeaderAlerts) {
    removeSelectors.push('.pre-content .mass-alerts-block');
  }
  if (!page.showGlobalAlerts) {
    removeSelectors.push('.mass-alerts-block[data-alerts-path="/alerts/sitewide"]');
  }
  return {
    ...page,
    // Backstop applies its default after onReadyScript. Set it now so engine
    // failures use the same reference filename as successful document captures.
    selectors: page.selectors?.length ? page.selectors : ['document'],
    url: url.href,
    httpAuth,
    misMatchThreshold: 0.1,
    removeSelectors,
  }
});

const viewports = [
  {
    "label": "desktop",
    "width": 1920,
    "height": 1080
  }
];

if (viewportArg !== 'desktop') {
  viewports.push(
    {
      "label": "phone",
      "width": 360,
      "height": 480
    },
    {
      "label": "tablet",
      "width": 1024,
      "height": 768
    },
  );
}

module.exports = {
    id: 'regression',
    viewports,
    "scenarios": scenarios,
    "paths": {
        "bitmaps_reference": `${__dirname}/reference`,
        "bitmaps_test": `${__dirname}/runs`,
        "engine_scripts": `${__dirname}/scripts`,
        "html_report": `${__dirname}/report`,
        "ci_report": `${__dirname}/report`,
    },
    "onBeforeScript": "before.js",
    "onReadyScript": "ready.js",
    "readyTimeout": 90000,
    "asyncCaptureLimit": 1,
    "report": ["browser", "CI"],
    "engine": "playwright",
    "engineFlags": [],
    "engineOptions": {
        "browser": "chromium",
        "gotoParameters": {
          "waitUntil": "domcontentloaded",
        },
        "ignoreHTTPSErrors": true,
        "args": [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-gpu",
          "--force-device-scale-factor=1",
          "--disable-infobars=true",
          "--hide-scrollbars"
        ]
    },
    "debug": true,
    "debugWindow": false
}
