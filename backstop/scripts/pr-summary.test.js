const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { after, test } = require('node:test');
const summary = require('./pr-summary');

const run = '20261203-003843';
const jobId = 'efa1b143-0614-4d61-8d33-650d668bbbc0';
const artifacts = `https://output.circle-artifacts.com/output/job/${jobId}/artifacts/0/backstop/`;
const token = 'ghp_test_token_never_printed';
const directories = [];

after(() => directories.forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));

// One test of report.json, shaped like the reports of CircleCI job 187947.
function pair(label, viewport, { mismatch = '0.00', height = 0, url = `https://stage.mass.gov/${label.toLowerCase()}`, error, diff = true } = {}) {
  const index = { desktop: 0, phone: 1, tablet: 2 }[viewport];
  const fileName = `regression_${label}_0_document_${index}_${viewport}.png`;
  return {
    pair: {
      reference: `../reference/${fileName}`,
      test: `../runs/${run}/${fileName}`,
      selector: 'document',
      fileName,
      label,
      requireSameDimensions: true,
      misMatchThreshold: 0.1,
      url,
      expect: 0,
      viewportLabel: viewport,
      ...(error ? { engineErrorMsg: error } : {}),
      diff: { isSameDimensions: !height, dimensionDifference: { width: 0, height }, misMatchPercentage: mismatch },
      ...(diff && mismatch !== '0.00' ? { diffImage: `../runs/${run}/failed_diff_${fileName}` } : {}),
    },
    status: mismatch === '0.00' && !error ? 'pass' : 'fail',
  };
}

// A backstop folder as the CircleCI job leaves it: report.json, diagnostics
// and diff images (sizes only matter).
function fixture(tests, { diagnostics = {}, images = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backstop-summary-'));
  directories.push(directory);
  if (tests) {
    fs.mkdirSync(path.join(directory, 'runs', run), { recursive: true });
    fs.writeFileSync(path.join(directory, 'runs', run, 'report.json'), JSON.stringify({ testSuite: 'BackstopJS regression', tests, id: 'regression' }));
  }
  fs.mkdirSync(path.join(directory, 'diagnostics'));
  for (const [name, content] of Object.entries(diagnostics)) {
    fs.writeFileSync(path.join(directory, 'diagnostics', `${name}.json`), JSON.stringify(content));
  }
  for (const [name, bytes] of Object.entries(images)) {
    const file = path.join(directory, 'runs', run, name);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, bytes);
  }
  return directory;
}

const passing = () => [pair('404', 'desktop'), pair('Homepage', 'desktop'), pair('Guide', 'phone')];

function failing() {
  return fixture([
    ...passing(),
    pair('OrgBoards', 'desktop', { mismatch: '0.16' }),
    pair('InfoDetails1', 'desktop', { mismatch: '14.03', height: -1314, url: 'https://user:secret@stage.mass.gov/info-details/qag-information-details1?token=abc' }),
    pair('Guide', 'tablet', { mismatch: '0.76' }),
    pair('Tableau', 'desktop', { error: '[Readiness: tableau] Capture readiness exceeded 90000ms at https://user:pw@stage.mass.gov/x', diff: false }),
  ], {
    diagnostics: {
      'test-InfoDetails1-desktop': { outcome: 'ready', imageErrors: [{ element: 'IMG', source: 'https://stage.mass.gov/files/graphic.jpg', status: 404, error: 'Image failed to load or decode' }], embedFailures: [], retries: [] },
      'reference-InfoDetails1-desktop': { outcome: 'ready', imageErrors: [], embedFailures: [], retries: [] },
      'test-Tableau-desktop': { outcome: 'readiness-failure', stage: 'tableau', retries: [{ stage: 'tableau', error: 'timeout' }], embedFailures: [{ type: 'tableau', reason: 'timeout' }, { type: 'iframe', reason: 'error' }], imageErrors: [{ error: 'Third-party image did not finish loading before its deadline' }], credentialRedirects: [{ from: 'a', to: 'b' }] },
      'test-Guide-tablet': { outcome: 'ready', homepageNews: { state: 'masked', reason: 'no image' } },
    },
    images: {
      'failed_diff_regression_InfoDetails1_0_document_0_desktop.png': 1465938,
      'failed_diff_regression_OrgBoards_0_document_0_desktop.png': 14674580,
      'failed_diff_regression_Guide_0_document_2_tablet.png': 3895257,
    },
  });
}

const ciEnv = (extra = {}) => ({
  CIRCLE_WORKFLOW_JOB_ID: jobId,
  CIRCLE_NODE_INDEX: '0',
  CIRCLE_BUILD_NUM: '187947',
  CIRCLE_BUILD_URL: 'https://circleci.com/gh/massgov/openmass/187947',
  CIRCLE_PROJECT_USERNAME: 'massgov',
  CIRCLE_PROJECT_REPONAME: 'openmass',
  CIRCLE_BRANCH: 'feature/DP-49578-backstop-fixes',
  BACKSTOP_REF_prod_all_all: '187900',
  ...extra,
});

async function build(directory, env = ciEnv(), args = []) {
  const lines = [];
  const code = await summary.main([`--backstop-dir=${directory}`, '--reference=prod', '--target=test', '--list=all', '--viewport=all', '--dry-run', ...args], env, line => lines.push(line));
  assert.equal(code, 0);
  return lines.join('\n');
}

// A local stand-in for the GitHub API that records every request.
async function mockGitHub(route) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url, 'http://localhost');
    const entry = { method: request.method, path: url.pathname, query: url.searchParams, authorization: request.headers.authorization, body: body ? JSON.parse(body) : null };
    requests.push(entry);
    const answer = route(entry) || { status: 404, body: { message: 'Not Found' } };
    response.writeHead(answer.status || 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function post(directory, github, extra = {}) {
  const lines = [];
  const code = await summary.main([`--backstop-dir=${directory}`, '--reference=prod', '--target=test'], ciEnv({ GITHUB_MASSGOV_BOT_TOKEN: token, GITHUB_API_URL: github.url, ...extra }), line => lines.push(line));
  assert.equal(code, 0);
  return lines.join('\n');
}

test('a passing run is one line after the marker, with the job and report links', async () => {
  const body = (await build(fixture(passing()))).trimEnd();
  assert.equal(body.split('\n').length, 2);
  assert.equal(body.split('\n')[0], summary.MARKER);
  assert.match(body, /^Backstop passed: all 3 screenshots match\. Compared reference `prod` with test `test` \(stage\.mass\.gov\) in \[job 187947\]/m);
  assert.ok(body.includes(`(<${artifacts}report/index.html>)`));
  assert.doesNotMatch(body, /\| Scenario/);
});

test('failures are listed with artifact links, size change, capture errors and diagnostics notes', async () => {
  const output = await build(failing());
  assert.match(output, /### Backstop failed: 4 of 7 screenshots did not match \(3 differ, 1 capture error\)/);
  assert.match(output, /3 passed\. Compared reference `prod` with test `test` \(stage\.mass\.gov\) in \[job 187947\]\(<https:\/\/circleci\.com\/gh\/massgov\/openmass\/187947>\)\. References come from \[job 187900\]/);
  const rows = output.split('\n').filter(line => /^\| \[/.test(line));
  // Capture errors first, then by mismatch.
  assert.deepEqual(rows.map(row => row.match(/^\| \[([^\]]+)\]/)[1]), ['Tableau', 'InfoDetails1', 'Guide', 'OrgBoards']);
  const info = rows[1];
  assert.ok(info.includes('| desktop | 14.03% | height -1314 px | test: 1 image failed (404) |'));
  assert.ok(info.includes(`[reference](<${artifacts}reference/regression_InfoDetails1_0_document_0_desktop.png>)`));
  assert.ok(info.includes(`[test](<${artifacts}runs/${run}/regression_InfoDetails1_0_document_0_desktop.png>)`));
  assert.ok(info.includes(`[diff](<${artifacts}runs/${run}/failed_diff_regression_InfoDetails1_0_document_0_desktop.png>)`));
  assert.ok(rows[0].includes('Capture error: `[Readiness: tableau] Capture readiness exceeded 90000ms at https://stage.mass.gov/x`'));
  assert.ok(rows[0].includes('test: readiness failed at tableau, 1 retry, 2 embeds not loaded (tableau, iframe), 1 image failed (timeout), 1 redirect without credentials'));
  assert.ok(rows[2].includes('test: homepage news masked'));
  assert.ok(rows[3].includes('| none | - |'));
});

test('userinfo and tokens never reach the summary', async () => {
  const output = await build(failing(), ciEnv({ CIRCLE_BUILD_URL: 'https://someone:pass@circleci.com/gh/massgov/openmass/187947' }));
  assert.doesNotMatch(output, /user:|secret@|someone|pass@|pw@|token=abc/);
  assert.ok(output.includes('[InfoDetails1](<https://stage.mass.gov/info-details/qag-information-details1?token=%5Bredacted%5D>)'));
  assert.ok(output.includes('(<https://circleci.com/gh/massgov/openmass/187947>)'));
});

test('diff images are shown inline only when GitHub can proxy them', async () => {
  const output = await build(failing());
  const diff = name => `${artifacts}runs/${run}/failed_diff_regression_${name}.png`;
  assert.match(output, /<details open>\n<summary>Diff images of the first 3 failures<\/summary>/);
  assert.ok(output.includes(`<img src="${diff('InfoDetails1_0_document_0_desktop')}" width="250"`));
  assert.ok(output.includes(`<img src="${diff('Guide_0_document_2_tablet')}" width="250"`));
  assert.ok(!output.includes(`<img src="${diff('OrgBoards_0_document_0_desktop')}"`));
  assert.ok(output.includes(`<a href="${diff('OrgBoards_0_document_0_desktop')}">diff image</a> (14.7 MB, too large to show here)`));
  const one = await build(failing(), ciEnv(), ['--inline=1']);
  assert.equal((one.match(/<img /g) || []).length, 1);
});

test('a job without a report says so, links the job and still posts nothing in a dry run', async () => {
  const output = await build(fixture(null));
  assert.match(output, /^Backstop did not finish: \[job 187947\]\(<https:\/\/circleci\.com\/gh\/massgov\/openmass\/187947>\) produced no comparison report for reference `prod` and test `test`\.$/m);
});

test('a job without a report names the failed readiness step from the diagnostics', async () => {
  const output = await build(fixture(null, { diagnostics: {
    'test-preflight-Homepage-desktop': { outcome: 'readiness-failure', scenario: 'preflight-Homepage', viewport: 'desktop', stage: 'warmup', error: 'Expected HTTP 200, received 503 at https://user:secret@stage.mass.gov/' },
    'test-404-desktop': { outcome: 'ready', scenario: '404', viewport: 'desktop' },
  } }));
  assert.match(output, /\n\nReason: preflight-Homepage \(desktop\) failed at warmup: Expected HTTP 200, received 503 at https:\/\/stage\.mass\.gov\/$/m);
  assert.doesNotMatch(output, /secret/);
});

test('a large run stays under the GitHub comment limit and points to the report for the rest', async () => {
  const label = 'A'.repeat(150);
  const tests = Array.from({ length: 400 }, (_, index) => pair(`${label}${index}`, 'desktop', { mismatch: '1.00', url: `https://stage.mass.gov/${'x'.repeat(300)}/${index}` }));
  const directory = fixture(tests);
  const lines = [];
  await summary.main([`--backstop-dir=${directory}`, '--reference=prod', '--target=test', '--dry-run', '--rows=400', `--output=${path.join(directory, 'summary.md')}`], ciEnv(), line => lines.push(line));
  const body = fs.readFileSync(path.join(directory, 'summary.md'), 'utf8').trimEnd();
  assert.ok(body.length <= summary.BODY_LIMIT, `body has ${body.length} characters`);
  assert.ok(body.length < 65536);
  const rows = body.split('\n').filter(line => /^\| \[/.test(line)).length;
  assert.ok(rows > 0 && rows < 400);
  assert.ok(body.includes(`...and ${400 - rows} more failures in the [HTML report](<${artifacts}report/index.html>).`));
});

test('the earlier summary comment is edited instead of adding a new one', async () => {
  const filler = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, body: `Comment ${index}` }));
  const github = await mockGitHub(request => {
    if (request.path === '/repos/massgov/openmass/pulls') return { body: [{ number: 3563 }] };
    if (request.method === 'GET' && request.path === '/repos/massgov/openmass/issues/3563/comments') {
      return { body: request.query.get('page') === '1' ? filler : [{ id: 900, body: `${summary.MARKER}\nBackstop passed: old run` }, { id: 901, body: `Quoting it: ${summary.MARKER}` }] };
    }
    if (request.method === 'PATCH' && request.path === '/repos/massgov/openmass/issues/comments/900') return { body: { html_url: 'https://github.com/massgov/openmass/pull/3563#issuecomment-900' } };
  });
  try {
    const output = await post(failing(), github);
    const pulls = github.requests[0];
    assert.equal(pulls.query.get('head'), 'massgov:feature/DP-49578-backstop-fixes');
    assert.equal(pulls.query.get('state'), 'open');
    assert.ok(github.requests.every(request => request.authorization === `Bearer ${token}`));
    const writes = github.requests.filter(request => request.method !== 'GET');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, 'PATCH');
    assert.ok(writes[0].body.body.startsWith(`${summary.MARKER}\n### Backstop failed: 4 of 7`));
    assert.match(output, /Backstop summary updated on pull request 3563: https:\/\/github\.com\/massgov\/openmass\/pull\/3563#issuecomment-900/);
  } finally { await github.close(); }
});

test('a pull request without a summary gets a new comment', async () => {
  const github = await mockGitHub(request => {
    if (request.path === '/repos/massgov/openmass/pulls') return { body: [{ number: 12 }] };
    if (request.method === 'GET') return { body: [{ id: 5, body: 'LGTM' }] };
    if (request.method === 'POST' && request.path === '/repos/massgov/openmass/issues/12/comments') return { status: 201, body: { html_url: 'https://github.com/massgov/openmass/pull/12#issuecomment-6' } };
  });
  try {
    const output = await post(fixture(passing()), github);
    const writes = github.requests.filter(request => request.method !== 'GET');
    assert.deepEqual(writes.map(request => request.method), ['POST']);
    assert.match(writes[0].body.body, /^<!-- backstop-summary -->\nBackstop passed: all 3 screenshots match\./);
    assert.match(output, /Backstop summary created on pull request 12/);
  } finally { await github.close(); }
});

test('without an open pull request (nightly develop) the summary is only printed', async () => {
  const github = await mockGitHub(request => request.path === '/repos/massgov/openmass/pulls' ? { body: [] } : null);
  try {
    const output = await post(failing(), github, { CIRCLE_BRANCH: 'develop' });
    assert.deepEqual(github.requests.map(request => request.path), ['/repos/massgov/openmass/pulls']);
    assert.ok(output.startsWith(`${summary.MARKER}\n### Backstop failed`));
    assert.match(output, /No open pull request for develop, so the summary is only in this log\./);
  } finally { await github.close(); }
});

test('a failed post is logged and does not fail the job', async () => {
  const github = await mockGitHub(request => {
    if (request.path === '/repos/massgov/openmass/pulls') return { body: [{ number: 7 }] };
    if (request.method === 'GET') return { body: [] };
    return { status: 403, body: { message: 'Resource not accessible by integration' } };
  });
  try {
    const output = await post(failing(), github);
    assert.match(output, /Could not post the Backstop summary to pull request 7: POST \/repos\/massgov\/openmass\/issues\/7\/comments returned HTTP 403: Resource not accessible by integration/);
    assert.ok(!output.includes(token));
  } finally { await github.close(); }
});

test('a missing token or branch skips posting', async () => {
  const github = await mockGitHub(() => ({ body: [] }));
  try {
    assert.match(await post(failing(), github, { GITHUB_MASSGOV_BOT_TOKEN: '' }), /GITHUB_MASSGOV_BOT_TOKEN is not set, so the summary was not posted\./);
    assert.match(await post(failing(), github, { CIRCLE_BRANCH: '' }), /No branch \(CIRCLE_BRANCH is empty\)/);
    assert.equal(github.requests.length, 0);
  } finally { await github.close(); }
});

test('the command exits 0 and keeps the token out of the log when GitHub is unreachable', async () => {
  // A port that was just free: connections are refused.
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(__dirname, 'pr-summary.js'), `--backstop-dir=${failing()}`, '--reference=prod', '--target=test'], {
    env: { PATH: process.env.PATH, ...ciEnv({ GITHUB_MASSGOV_BOT_TOKEN: token, GITHUB_API_URL: `http://127.0.0.1:${port}` }) },
  });
  assert.ok(stdout.startsWith(`${summary.MARKER}\n### Backstop failed: 4 of 7`));
  assert.match(stdout, /Could not look up the pull request for feature\/DP-49578-backstop-fixes: fetch failed/);
  assert.ok(!`${stdout}${stderr}`.includes(token));
});

test('the command exits 0 even when the report is unreadable', async () => {
  const directory = fixture([]);
  fs.writeFileSync(path.join(directory, 'runs', run, 'report.json'), '{ not json');
  const output = await build(directory);
  assert.match(output, /Could not read the Backstop report/);
  assert.match(output, /Backstop did not finish/);
});
