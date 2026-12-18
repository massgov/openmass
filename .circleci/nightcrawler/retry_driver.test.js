const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const RetryDriver = require('./retry_driver');

async function serve(t, statuses) {
  let index = 0;
  const server = http.createServer((req, res) => {
    const status = statuses[Math.min(index++, statuses.length - 1)];
    res.writeHead(status);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/page`, requests: () => index };
}

function driver(waits = []) {
  return new RetryDriver({}, { delays: [15000, 30000], log: () => {}, wait: async ms => { waits.push(ms); } });
}

for (const status of [502, 503, 504]) {
  test(`repeats a request answered with ${status} and keeps the final response`, async t => {
    const site = await serve(t, [status, status, 200]);
    const waits = [];
    const d = driver(waits);
    const response = await d.fetch({ url: site.url });
    assert.equal(response.statusCode, 200);
    assert.equal(site.requests(), 3);
    assert.deepEqual(waits, [15000, 30000]);
    assert.deepEqual(d.collect(response).retriedAfter, [status, status]);
  });
}

test('reports a status that stays unavailable after the last repeat', async t => {
  const site = await serve(t, [503]);
  const d = driver();
  const response = await d.fetch({ url: site.url });
  assert.equal(response.statusCode, 503);
  assert.equal(site.requests(), 3);
  assert.deepEqual(d.collect(response).retriedAfter, [503, 503]);
});

test('does not repeat an application error or a normal response', async t => {
  for (const status of [500, 404, 200]) {
    const site = await serve(t, [status, 200]);
    const waits = [];
    const d = driver(waits);
    const response = await d.fetch({ url: site.url });
    assert.equal(response.statusCode, status);
    assert.equal(site.requests(), 1);
    assert.deepEqual(waits, []);
    assert.deepEqual(d.collect(response).retriedAfter, []);
  }
});

// Run the real crawler config with a fake driver response to check the report.
function loadCrawler() {
  const filename = require.resolve('./nightcrawler');
  const context = {
    module: { exports: {} },
    process: { argv: [], env: {} },
    console: { log: () => {} },
    require: name => {
      if (name === './wait_for_ready') return async () => {};
      if (name === './fetch_urls') return async () => [];
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

test('the crawler uses the retry driver, lists a recovered page as a warning and fails on a persistent 503', async () => {
  const crawler = loadCrawler();
  assert.equal(crawler.driver.constructor.name, 'RetryDriver');
  const responses = {
    'http://mass-web/recovered': { statusCode: 200, statusMessage: 'OK', retriedAfter: [503] },
    'http://mass-web/down': { statusCode: 503, statusMessage: 'Service Unavailable', retriedAfter: [503, 503] },
    'http://mass-web/fine': { statusCode: 200, statusMessage: 'OK', retriedAfter: [] },
  };
  crawler.driver.fetch = async req => ({ ...responses[req.url], timingPhases: { firstByte: 10 } });
  for (const url of Object.keys(responses)) crawler.enqueue({ url, group: ['node'] });
  const report = await crawler.work(1);
  const analysis = await crawler.analyze(report);
  const results = Object.fromEntries(analysis.results.map(result => [result.url, result]));
  assert.equal(results['http://mass-web/recovered'].level, 1);
  assert.match(results['http://mass-web/recovered'].message, /Recovered after HTTP 503/);
  assert.equal(results['http://mass-web/down'].level, 2);
  assert.equal(results['http://mass-web/fine'].level, 0);
  assert.equal(analysis.metrics.get('retried').value, 1);
  assert.equal(analysis.metrics.get('retried').level, 1);
  assert.equal(analysis.metrics.get('500s').value, 1);
  assert.equal(analysis.hasFailures(), true);
});
