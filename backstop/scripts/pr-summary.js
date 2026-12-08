// Summarizes a Backstop comparison in Markdown and keeps it as one comment on
// the open pull request of the branch, so a run can be judged without
// downloading CircleCI artifacts. Runs as the last step of the CircleCI
// backstop_test job, after store_artifacts, so the links already work. It
// never fails the job: every problem is logged and the exit code stays 0.
//
// node backstop/scripts/pr-summary.js --reference=prod --target=test [--dry-run] [--output=summary.md]
const fs = require('node:fs');
const path = require('node:path');
const { safeUrl, safeMessage } = require('./diagnostic-utils');

const MARKER = '<!-- backstop-summary -->';
// GitHub rejects comments over 65536 characters.
const BODY_LIMIT = 60000;
// GitHub's image proxy (camo) does not serve images over about 5 MB, so larger
// diff images are linked instead of shown.
const INLINE_IMAGE_BYTES = 5 * 1000 * 1000;
const TOKEN_VARIABLE = 'GITHUB_MASSGOV_BOT_TOKEN';

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match) args[match[1]] = match[2] ?? true;
  }
  return args;
}

// The newest runs/<timestamp>/report.json; null when Backstop wrote none.
function latestReport(backstopDir) {
  const runs = path.join(backstopDir, 'runs');
  let names;
  try { names = fs.readdirSync(runs).sort().reverse(); } catch { return null; }
  for (const name of names) {
    const file = path.join(runs, name, 'report.json');
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return null;
}

// Public artifact URL of the backstop folder of this job. The job uuid in
// artifact URLs is CIRCLE_WORKFLOW_JOB_ID.
function artifactBase(env) {
  if (!env.CIRCLE_WORKFLOW_JOB_ID) return null;
  return `https://output.circle-artifacts.com/output/job/${encodeURIComponent(env.CIRCLE_WORKFLOW_JOB_ID)}/artifacts/${encodeURIComponent(env.CIRCLE_NODE_INDEX || '0')}/backstop/`;
}

// Image paths in report.json are relative to backstop/report/.
function artifactUrl(base, relative) {
  if (!base || !relative) return null;
  const url = new URL(relative, `${base}report/`);
  return url.href.startsWith(base) ? safeUrl(url.href) : null;
}

function fileSize(backstopDir, relative) {
  if (!relative) return null;
  const file = path.resolve(backstopDir, 'report', relative);
  if (!file.startsWith(path.resolve(backstopDir) + path.sep)) return null;
  try { return fs.statSync(file).size; } catch { return null; }
}

// Same file name rule as monitor() in readiness.js.
// The newest capture that failed its readiness checks, for runs that ended
// before Backstop wrote a report (a failed preflight, for example).
function failureReason(backstopDir) {
  const directory = path.join(backstopDir, 'diagnostics');
  let newest = null;
  let files = [];
  try { files = fs.readdirSync(directory).filter(file => file.endsWith('.json')); } catch { return null; }
  for (const file of files) {
    try {
      const full = path.join(directory, file);
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (data.outcome !== 'readiness-failure') continue;
      const time = fs.statSync(full).mtimeMs;
      if (!newest || time > newest.time) newest = { time, data };
    } catch { /* Skip unreadable files. */ }
  }
  if (!newest) return null;
  const { scenario, viewport, stage, error } = newest.data;
  const text = safeMessage(String(error || 'no error message')).replace(/[`\r\n]+/g, ' ').slice(0, 300);
  return `${scenario || 'a capture'}${viewport ? ` (${viewport})` : ''} failed at ${stage || 'an unknown step'}: ${text}`;
}

function diagnostics(backstopDir, kind, pair) {
  const name = `${kind}-${pair.label}-${pair.viewportLabel}`.replace(/[^a-zA-Z0-9_.-]/g, '_');
  try { return JSON.parse(fs.readFileSync(path.join(backstopDir, 'diagnostics', `${name}.json`), 'utf8')); } catch { return null; }
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const unique = values => [...new Set(values.filter(Boolean))];

// Soft outcomes a capture recorded, e.g. "1 image failed (404)".
function captureNotes(diagnostic) {
  if (!diagnostic) return [];
  const notes = [];
  if (diagnostic.outcome === 'readiness-failure') notes.push(`readiness failed at ${diagnostic.stage || 'an unknown step'}`);
  if (diagnostic.retries?.length) notes.push(count(diagnostic.retries.length, 'retry', 'retries'));
  if (diagnostic.embedFailures?.length) {
    notes.push(`${count(diagnostic.embedFailures.length, 'embed')} not loaded (${unique(diagnostic.embedFailures.map(failure => failure.type)).join(', ')})`);
  }
  if (diagnostic.imageErrors?.length) {
    const reasons = unique(diagnostic.imageErrors.map(image => image.status || (/deadline/.test(image.error) ? 'timeout' : 'error')));
    notes.push(`${count(diagnostic.imageErrors.length, 'image')} failed (${reasons.join(', ')})`);
  }
  if (['masked', 'skipped'].includes(diagnostic.homepageNews?.state)) notes.push(`homepage news ${diagnostic.homepageNews.state}`);
  if (diagnostic.credentialRedirects?.length) notes.push(`${count(diagnostic.credentialRedirects.length, 'redirect')} without credentials`);
  return notes;
}

const clip = (value, max) => {
  const result = String(value ?? '').replace(/\s+/g, ' ').trim();
  return result.length > max ? `${result.slice(0, max - 3)}...` : result;
};

// Text for HTML: no markup.
const html = (value, max = 200) => clip(value, max).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Text for Markdown, also inside a table cell: no markup or pipes.
const text = (value, max = 200) => html(value, max).replace(/\|/g, '&#124;').replace(/[[\]`*_\\]/g, character => `\\${character}`);

// A code span, which also keeps "@name" in messages from notifying anyone.
const code = (value, max = 200) => `\`${clip(value, max).replace(/`/g, "'").replace(/\|/g, '\\|')}\``;

const link = (label, url) => url ? `[${label}](<${url}>)` : label;

function sizeChange(diff) {
  const difference = diff?.dimensionDifference;
  if (!difference) return '-';
  const signed = value => `${value > 0 ? '+' : ''}${value} px`;
  const parts = [];
  if (difference.width) parts.push(`width ${signed(difference.width)}`);
  if (difference.height) parts.push(`height ${signed(difference.height)}`);
  return parts.join(', ') || 'none';
}

function failures(report, backstopDir, base) {
  return report.tests.filter(test => test.status !== 'pass').map(({ pair }) => {
    const notes = ['test', 'reference'].flatMap(kind => {
      const list = captureNotes(diagnostics(backstopDir, kind, pair));
      return list.length ? [`${kind}: ${list.join(', ')}`] : [];
    });
    return {
      label: pair.label,
      viewport: pair.viewportLabel,
      url: pair.url ? safeUrl(pair.url) : null,
      mismatch: pair.diff?.misMatchPercentage,
      size: sizeChange(pair.diff),
      error: pair.engineErrorMsg ? safeMessage(String(pair.engineErrorMsg)).split('\n')[0] : null,
      notes,
      reference: artifactUrl(base, pair.reference),
      test: artifactUrl(base, pair.test),
      diff: artifactUrl(base, pair.diffImage),
      diffBytes: fileSize(backstopDir, pair.diffImage),
    };
  }).sort((a, b) => Boolean(b.error) - Boolean(a.error) || Number(b.mismatch || 0) - Number(a.mismatch || 0));
}

function context(options, env, report) {
  const base = artifactBase(env);
  const firstUrl = report?.tests?.find(test => test.pair?.url)?.pair.url;
  let targetHost = null;
  try { targetHost = firstUrl ? new URL(firstUrl).host : null; } catch {}
  const referenceJob = options.forceReference ? null
    : env[`BACKSTOP_REF_${options.reference}_${options.list || 'all'}_${options.viewport || 'all'}`];
  const jobUrl = env.CIRCLE_BUILD_URL ? safeUrl(env.CIRCLE_BUILD_URL) : null;
  const project = `${env.CIRCLE_PROJECT_USERNAME || 'massgov'}/${env.CIRCLE_PROJECT_REPONAME || 'openmass'}`;
  return {
    project,
    reference: options.reference || 'unknown',
    target: options.target || 'unknown',
    targetHost,
    forceReference: options.forceReference,
    referenceJob: /^\d+$/.test(referenceJob || '') ? referenceJob : null,
    jobNumber: env.CIRCLE_BUILD_NUM,
    jobUrl,
    reportUrl: artifactUrl(base, 'index.html') || jobUrl,
    base,
  };
}

function environments(ctx) {
  return `reference \`${ctx.reference}\` with test \`${ctx.target}\`${ctx.targetHost ? ` (${text(ctx.targetHost)})` : ''}`;
}

function job(ctx) {
  return ctx.jobNumber ? link(`job ${ctx.jobNumber}`, ctx.jobUrl) : link('CircleCI job', ctx.jobUrl);
}

function references(ctx) {
  if (ctx.forceReference) return 'References were captured in this job.';
  if (ctx.referenceJob) return `References come from ${link(`job ${ctx.referenceJob}`, `https://circleci.com/gh/${ctx.project}/${ctx.referenceJob}`)}.`;
  return '';
}

function gallery(rows, inline) {
  const shown = rows.filter(row => row.diff).slice(0, inline);
  if (!shown.length) return '';
  const cells = shown.map(row => {
    const caption = html(`${row.label}, ${row.viewport}${row.mismatch ? `, ${row.mismatch}%` : ''}`);
    const url = html(row.diff, Infinity);
    const image = row.diffBytes !== null && row.diffBytes <= INLINE_IMAGE_BYTES
      ? `<a href="${url}"><img src="${url}" width="250" alt="Diff of ${caption}"></a>`
      : `<a href="${url}">diff image</a>${row.diffBytes ? ` (${(row.diffBytes / 1e6).toFixed(1)} MB, too large to show here)` : ''}`;
    return `<td align="center" valign="top">${caption}<br>${image}</td>`;
  });
  const lines = [];
  for (let index = 0; index < cells.length; index += 3) lines.push(`<tr>${cells.slice(index, index + 3).join('')}</tr>`);
  return [
    '<details open>',
    `<summary>Diff images of the first ${count(shown.length, 'failure')}</summary>`,
    '',
    `<table>${lines.join('')}</table>`,
    '',
    '</details>',
  ].join('\n');
}

// Builds the comment. maxRows caps the table; inline caps the diff images.
function render(report, ctx, rows, { maxRows = 30, inline = 6 } = {}) {
  if (!report) {
    const reason = ctx.failure ? `\n\nReason: ${ctx.failure}` : '';
    return `${MARKER}\nBackstop did not finish: ${job(ctx)} produced no comparison report for reference \`${ctx.reference}\` and test \`${ctx.target}\`.${reason}`;
  }
  const total = report.tests.length;
  if (!rows.length) {
    return `${MARKER}\nBackstop passed: all ${total} screenshots match. Compared ${environments(ctx)} in ${job(ctx)} (${link('report', ctx.reportUrl)}).`;
  }
  const errors = rows.filter(row => row.error).length;
  const kinds = errors ? ` (${rows.length - errors} differ, ${count(errors, 'capture error')})` : '';
  const shown = rows.slice(0, maxRows);
  const table = shown.map(row => {
    const notes = [row.error ? `Capture error: ${code(row.error)}` : '', ...row.notes.map(note => text(note, 300))].filter(Boolean).join('<br>');
    const images = [link('reference', row.reference), link('test', row.test), row.diff ? link('diff', row.diff) : ''].filter(Boolean).join(' · ');
    return `| ${link(text(row.label), row.url)} | ${text(row.viewport)} | ${row.mismatch ? `${text(row.mismatch)}%` : '-'} | ${row.size} | ${notes || '-'} | ${images} |`;
  });
  const more = rows.length - shown.length;
  return [
    MARKER,
    `### Backstop failed: ${rows.length} of ${total} screenshots did not match${kinds}`,
    '',
    `${total - rows.length} passed. Compared ${environments(ctx)} in ${job(ctx)}. ${references(ctx)}`.trim(),
    `**${link('Open the HTML report', ctx.reportUrl)}**`,
    '',
    '| Scenario | Viewport | Mismatch | Size change | Notes | Images |',
    '|---|---|---|---|---|---|',
    ...table,
    ...(more > 0 ? ['', `...and ${count(more, 'more failure')} in the ${link('HTML report', ctx.reportUrl)}.`] : []),
    '',
    gallery(shown, inline),
    '',
    '<sub>Mismatch is the share of different pixels. Size change is test minus reference. Notes list what the capture diagnostics recorded. This comment is updated by every Backstop run of the branch.</sub>',
  ].join('\n').replace(/\n{3,}/g, '\n\n');
}

// Renders within GitHub's comment size limit by showing fewer rows.
function summarize(report, ctx, rows, { maxRows = 30, inline = 6, limit = BODY_LIMIT } = {}) {
  let body = render(report, ctx, rows, { maxRows, inline });
  while (body.length > limit && maxRows > 0) {
    maxRows = Math.floor(maxRows / 2);
    body = render(report, ctx, rows, { maxRows, inline: Math.min(inline, maxRows) });
  }
  return body.length > limit ? `${body.slice(0, limit - 30)}\n\n(summary truncated)` : body;
}

function github(apiUrl, token) {
  return async function request(method, resource, body) {
    const response = await fetch(`${apiUrl}${resource}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'openmass-backstop-summary',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${method} ${resource.split('?')[0]} returned HTTP ${response.status}${data?.message ? `: ${data.message}` : ''}`);
    return data;
  };
}

// Edits the earlier summary comment of the pull request, or adds one.
async function upsert(request, repo, number, body) {
  let existing;
  for (let page = 1; page <= 10; page++) {
    const comments = await request('GET', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    existing = comments.filter(comment => comment.body?.startsWith(MARKER)).pop() || existing;
    if (comments.length < 100) break;
  }
  if (existing) {
    const comment = await request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
    return { action: 'updated', url: comment?.html_url };
  }
  const comment = await request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  return { action: 'created', url: comment?.html_url };
}

// Posts the summary to every open pull request of the branch. Returns what it
// did; never throws.
async function post(body, env, log) {
  const owner = env.CIRCLE_PROJECT_USERNAME || 'massgov';
  const repo = `${owner}/${env.CIRCLE_PROJECT_REPONAME || 'openmass'}`;
  const branch = env.CIRCLE_BRANCH;
  if (!branch) {
    log('No branch (CIRCLE_BRANCH is empty), so there is no pull request to comment on.');
    return [];
  }
  if (!env[TOKEN_VARIABLE]) {
    log(`${TOKEN_VARIABLE} is not set, so the summary was not posted.`);
    return [];
  }
  try {
    const request = github((env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''), env[TOKEN_VARIABLE]);
    const pulls = await request('GET', `/repos/${repo}/pulls?state=open&per_page=10&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    if (!pulls.length) {
      log(`No open pull request for ${branch}, so the summary is only in this log.`);
      return [];
    }
    const results = [];
    for (const pull of pulls) {
      try {
        const result = await upsert(request, repo, pull.number, body);
        log(`Backstop summary ${result.action} on pull request ${pull.number}: ${result.url || '(no URL returned)'}`);
        results.push({ number: pull.number, ...result });
      } catch (error) {
        log(`Could not post the Backstop summary to pull request ${pull.number}: ${safeMessage(error.message)}`);
        results.push({ number: pull.number, action: 'failed' });
      }
    }
    return results;
  } catch (error) {
    log(`Could not look up the pull request for ${branch}: ${safeMessage(error.message)}`);
    return [];
  }
}

async function main(argv = process.argv.slice(2), env = process.env, log = console.log) {
  try {
    const args = parseArgs(argv);
    const backstopDir = path.resolve(args['backstop-dir'] || path.join(__dirname, '..'));
    const options = {
      reference: args.reference, target: args.target, list: args.list, viewport: args.viewport,
      forceReference: args['force-reference'] === true || args['force-reference'] === 'true',
    };
    let report = null;
    try { report = latestReport(backstopDir); } catch (error) { log(`Could not read the Backstop report: ${safeMessage(error.message)}`); }
    if (report && !Array.isArray(report.tests)) report = null;
    const ctx = context(options, env, report);
    const rows = report ? failures(report, backstopDir, ctx.base) : [];
    if (!report) ctx.failure = failureReason(backstopDir);
    const body = summarize(report, ctx, rows, {
      maxRows: Number(args.rows) || 30,
      inline: args.inline === undefined ? 6 : Number(args.inline) || 0,
    });
    log(`${body}\n`);
    if (typeof args.output === 'string') fs.writeFileSync(args.output, `${body}\n`);
    if (!args['dry-run']) await post(body, env, log);
  } catch (error) {
    log(`The Backstop summary failed: ${safeMessage(String(error?.message || error))}`);
  }
  return 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; });
}

module.exports = { MARKER, BODY_LIMIT, INLINE_IMAGE_BYTES, main, post, upsert, summarize, render, failures, context, latestReport, artifactBase, artifactUrl, captureNotes };
