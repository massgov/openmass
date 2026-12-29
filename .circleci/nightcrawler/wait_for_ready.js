const request = require('request-promise');

const CACHE_BUSTER = '_nightcrawler_readiness';

function deadlineError() {
  const error = new Error('Readiness deadline exceeded');
  error.deadline = true;
  return error;
}

// Avoid accepting an old cached page as evidence of readiness.
function cacheBusted(url, hop) {
  const busted = new URL(url);
  busted.searchParams.set(CACHE_BUSTER, `${Date.now()}-${hop}`);
  return busted.toString();
}

/**
 * Wait for stable HTTP readiness before collecting crawl results.
 * The deadline includes requests and delays, even if a request hangs.
 */
async function waitForReady(base, requestOptions, {
  timeout = 600000,
  interval = 5000,
  requiredSuccesses = 3,
  maxRedirects = 5,
  log = console.log,
} = {}) {
  const deadline = Date.now() + timeout;
  const origin = new URL(base).origin;
  let successes = 0;
  let lastResult = 'No response received';

  // One request, aborted when the overall deadline passes.
  async function send(uri) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw deadlineError();
    const probe = request({
      ...requestOptions,
      uri,
      headers: {
        ...requestOptions.headers,
        'Cache-Control': 'no-cache',
      },
      timeout: Math.min(requestOptions.timeout || 15000, remaining),
      resolveWithFullResponse: true,
      simple: false,
      // Redirects are followed below, so every hop gets its own cache buster.
      followRedirect: false,
    });
    let timer;
    try {
      return await Promise.race([
        probe,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            reject(deadlineError());
            probe.abort();
          }, remaining);
        }),
      ]);
    }
    finally {
      clearTimeout(timer);
    }
  }

  // Follows redirects within the target origin. A redirect to another origin
  // or a malformed Location is returned as it is and does not count as
  // readiness: another site's successful response says nothing about this one.
  async function probe() {
    let uri = cacheBusted(base, 0);
    let response;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      response = await send(uri);
      const location = response.headers.location;
      if (response.statusCode < 300 || response.statusCode >= 400 || !location) break;
      if (!URL.canParse(location, uri)) break;
      const next = new URL(location, uri);
      if (next.origin !== origin) break;
      uri = cacheBusted(next, hop + 1);
    }
    return response;
  }

  log(`Waiting for ${base} to become ready (up to ${timeout / 1000}s).`);

  while (Date.now() < deadline) {
    try {
      const response = await probe();
      lastResult = `HTTP ${response.statusCode}`;
      successes = response.statusCode >= 200 && response.statusCode < 300
        ? successes + 1
        : 0;
    }
    catch (error) {
      successes = 0;
      // A probe cut off by the overall deadline says nothing new about the
      // site; keep the last real answer for the error message.
      if (!error.deadline || !lastResult.startsWith('HTTP')) lastResult = error.message;
    }

    if (successes === requiredSuccesses && Date.now() < deadline) {
      log(`HTTP readiness confirmed for ${base}.`);
      return;
    }

    log(`Readiness: ${lastResult} (${successes}/${requiredSuccesses} consecutive successes).`);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(interval, deadline - Date.now()))));
  }

  throw new Error(`Site ${base} did not become ready within ${timeout / 1000}s. Last probe: ${lastResult}. Crawl was not started.`);
}

module.exports = waitForReady;
