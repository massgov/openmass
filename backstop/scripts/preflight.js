const { chromium } = require('playwright');
const config = require('../backstop');
const before = require('./before');
const readiness = require('./readiness');
const { safeMessage } = require('./diagnostic-utils');

// Each stylesheet check is bounded, so a hanging stylesheet uses up one of the
// six checks instead of the whole preflight.
async function preflight({ stylesheetTimeout = 10000 } = {}) {
  const representative = config.scenarios.find(scenario => scenario.label === 'Homepage') ||
    config.scenarios.find(scenario => (scenario.expectedStatus ?? 200) === 200);
  if (!representative) throw new Error('No representative page configured for readiness checks');
  const scenario = { ...representative, label: `preflight-${representative.label}`, captureTimeout: 120000 };
  const browser = await chromium.launch({ headless: true, args: config.engineOptions.args });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await before(page, scenario, config.viewports[0], false, context);
    await readiness.guard(page, scenario, async (step, attempt) => {
      page.setDefaultTimeout(10000);
      page.setDefaultNavigationTimeout(15000);
      let consecutive = 0;
      for (let check = 1; check <= 6; check++) {
        let stage = 'document';
        try {
          await step('preflight document', async () => {
            const response = await page.goto(scenario.url, { waitUntil: 'domcontentloaded' });
            if (response.status() !== 200) throw new Error(`Representative page returned HTTP ${response.status()}`);
          });
          stage = 'stylesheets';
          await step('preflight stylesheets', () => readiness.styles(page, scenario, { timeout: stylesheetTimeout, attempt }));
          consecutive++;
          if (consecutive === 2) return { consecutiveSuccessfulChecks: consecutive };
        } catch (error) {
          consecutive = 0;
          // The first line carries the status or the failed check; URLs and
          // tokens in it are redacted.
          console.warn(`[Readiness] Preflight attempt ${check} failed at the ${stage} check: ${safeMessage(`${error.name}: ${error.message.split('\n')[0]}`)}`);
        }
        await page.waitForTimeout(1000);
      }
      throw new Error('Site failed to pass two consecutive document and stylesheet checks');
    }, { retries: 0 });
    console.log('[Readiness] Site passed two consecutive document and stylesheet checks');
  } finally {
    await browser.close();
  }
}

if (require.main === module) preflight().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = preflight;
