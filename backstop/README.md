Backstop Visual Regression Testing
==================================

Visual regression tests are run manually before and after release. Before
release, we capture reference screenshots from production, then compare those
screenshots to the staging environment.

Following release, we smoke test by checking the same production URLS to ensure
they look the same.

> **Note:**  This test will not catch any functional test steps or Javascript
> changes. The following items would not be tested by Backstop: dropdown,
> accordion, table of contents, or menu within a page. These need to be manually
> checked to see if any visual regression has happened to these items. (e.g.
> organization subnav dropdown, mobile view of the menu, info details, table of
> contents, or contact accordion.)
>
> We are expecting to see changes in some instances. Pages may change from the
> "reference" screenshots based on either code level changes or content level
> changes. It's up to you to use your judgment on whether these changes are
> expected/acceptable or not.

## Options

```
--target=local  # Choose local, test (stage), prod (default), feature#, or tugboat.
--list=all      # The supported scenario list (default).
--viewport=all  # Default viewports: all (default) or desktop.

--cachebuster   # Appends a cache busting query string to URLs of pages to be tested.
```

Scenarios are defined in `all.json`. Individual scenarios can override the
default viewports through their `screens` or `viewports` settings.
`--cachebuster` is off by default. It adds a random query parameter to page URLs;
image and stylesheet URLs keep their normal cache behavior.
Existing query parameters and decision-tree fragments are preserved.

## Usage

- For protected environments (`feature1`, `cd`, etc.), add the HTTP Basic
  credentials used by the browser login to the gitignored `.ddev/.env` file:

  ```dotenv
  LOWER_ENVIR_AUTH_USER="your-http-username"
  LOWER_ENVIR_AUTH_PASS="your-http-password"
  ```

  `ddev backstop` reads this file on each run; no restart is required. Existing
  nonempty container environment values take precedence. These credentials are
  separate from SSH keys configured by `ddev auth ssh`. Production (`prod`)
  does not use these credentials. Stage (`test`) uses them when they are set:
  Drupal does not ask for them there, but the edge answers unauthenticated
  requests from CircleCI with 503. If reference
  generation succeeded and the test stopped on missing credentials, keep those
  references and rerun only the test.
  The credentials go to the target origin only and are never added to scenario
  URLs, because Backstop copies those URLs into `report.json` and the HTML
  report, which CircleCI stores as artifacts. See "Credentials" below for how
  they are sent.
- BackstopJS runs in DDEV's web container using the versions pinned in
  `package.json` and `yarn.lock`. Run `ddev yarn install --frozen-lockfile`
  before the first test. The `ddev backstop` command downloads the matching
  Chromium build once and keeps it in DDEV's persistent global cache.
- Before doing any testing, you will need to capture the "reference" screenshots,
  or the screenshots you want to use as the baseline for comparison. These
  reference screenshots will usually come from the production environment. Take
  screen captures of production pages with
  `ddev backstop reference --target=prod --list=all`
  Reference screenshots can also be captured from a Tugboat environment with
  `ddev backstop reference --target=tugboat --viewport=desktop --tugboat=https://your-preview.tugboat.qa/`
- Take screen captures of local pages to compare
  `ddev backstop test --target=local --list=all`
- Open the report from the comparison
  `ddev backstop-results`

## Modifying Tests

You can change the pages that are captured by editing the `all.json` file in
this directory. We _do not_ want to test every page on the site, as this type of
testing is very slow, but it is good to have one or two "representative samples"
of all the different page variations on the site.

## Running Backstop in CircleCI

CircleCI installs the versions of BackstopJS and Playwright pinned in
`package.json` and `yarn.lock`, downloads the matching Chromium build, and runs
Backstop directly in the pinned `cimg/node:24.22.1-browsers` executor. Local
runs use the same project dependencies and Chromium build inside DDEV's web
container instead of maintaining a separate Backstop image.

`drush ma:ci:backstop-snapshot` will run Backstop and store the screenshots to be
used later by `drush ma:ci:backstop-compare` e.g.
```
drush ma:ci:backstop-snapshot --target=prod
drush ma:ci:backstop-compare --reference=prod --target=test
```

If you want to run a specific branch you're working on to test changes, you can
use the `--ci-branch` parameter.
```
drush ma:ci:backstop-snapshot --target=prod --ci-branch=your-branch
```

To create new references and test them in the same job, you can force new reference
images to be created by adding `--force-reference` e.g. to test changes you've been
making to backstop related code:
```
drush ma:ci:backstop-compare --reference=prod --target=test --force-reference --ci-branch=your-branch
```

With `--force-reference`, references come from `--reference` and test screenshots
come from `--target` (`test` means stage.mass.gov). These references stay within
the comparison job and do not update the shared production baseline.

### Results in the pull request

After a comparison, `backstop_test` posts a summary to the open pull request
of the branch that CircleCI checked out. For `ma:ci:backstop-compare` that is
`--ci-branch`, `develop` by default. The summary is one comment that starts
with `<!-- backstop-summary -->`, and every later run edits it instead of adding
another one.

- When all screenshots match, the comment is one line with links to the job
  and the HTML report.
- Otherwise it gives the pass and fail counts, a link to the HTML report and a
  table of the failed screenshots, sorted with capture errors first, then by
  mismatch. Each row has the scenario URL, the mismatch, the size change (test
  minus reference), the capture error if there was one, what the diagnostics
  recorded for the test and reference captures (failed images, embeds that
  did not load, retries, masked homepage news, redirects without credentials)
  and links to the reference, test and diff images. The diff images of the
  first six failures are shown in the comment. GitHub's image proxy does not
  show images over about 5 MB, so larger diff images are only linked. The
  table stops at 30 rows and points to the HTML report for the rest.
- When Backstop wrote no report (for example after a failed preflight), the
  comment says so in one line.
- Without an open pull request, for example in the nightly `deploy_cd` run on
  `develop`, the summary is only printed in the job log.

The links point to the job artifacts, which are public and stay as long as
CircleCI keeps artifacts. The step runs after `store_artifacts`, also when the
test failed, and posts with the `GITHUB_MASSGOV_BOT_TOKEN` project variable,
the token Danger uses. If posting fails, the step logs why and the job result
does not change.

To check the summary of a local run without posting it:

```bash
node backstop/scripts/pr-summary.js --reference=prod --target=local --dry-run --output=/tmp/backstop-summary.md
```

Outside CircleCI the summary has no artifact links.

## Credentials

Protected targets send HTTP credentials with the first request to the target
origin, because some environments (stage) answer unauthenticated requests with
503 instead of a 401 challenge:

- Warmup requests use Playwright's API request context with an
  `Authorization` header. It keeps the header on redirects within the target
  origin and drops it on redirects to other origins.
- In the browser, every request to the target origin (documents, styles,
  scripts, images, frames) is sent by `route.fetch()` with the header and
  without following redirects, and the response is handed to the browser with
  `route.fulfill()`. Requests to other origins are never given the header.
  Playwright would apply a header set with `route.fallback()` or
  `route.continue()` to every redirect hop, including hops to other hosts, so
  those are not used.
- The browser follows a redirect itself, and Playwright does not route
  redirect hops, so the hop carries no up-front credentials. A hop to another
  origin therefore never sees them. A hop within the target origin gets them
  from the browser context credentials (scoped to the target origin) when the
  target answers with a 401 challenge. When it answers with something else,
  such as stage's 503, readiness reloads the redirect target, which is a new
  request and carries the header. Such redirects are listed under
  `credentialRedirects` in diagnostics and print an `[Auth]` warning. A
  stylesheet or image that redirects within stage would still fail, so point
  scenarios and assets at final URLs where possible.
- Request cookies (including `im-bypass`), cookies set by the site, and the
  `mass-bypass-rate-limit` header behave as in a normal browser request.

## Capture readiness and diagnostics

Reference and test captures use the same readiness checks. Each page must return
its configured `expectedStatus` (200 by default; the intentional 404 scenario
sets 404). Warmup and actual browser navigation make up to three attempts when
the response is a transient failure (408, 429 or 5xx). Unexpected document 4xx
responses and persistent document server errors fail capture.

`ready.js` has a 90-second deadline per attempt (`captureTimeout`, in
milliseconds, can be overridden per scenario). Within that deadline it checks
active linked stylesheets, visits each viewport to trigger lazy content, returns
to the top, and waits for image decoding, fonts, Tableau readiness, and one
second of stable image geometry and page height. A capture that times out or
hits a network error (including a stylesheet that fails with a network error)
gets one more attempt on a reloaded page (`captureRetries`, default 1), listed
under `retries` in diagnostics, so with the retry one capture can take about
twice `captureTimeout`. Deterministic failures, such as a stylesheet with an
HTTP error or the wrong content type, or an unexpected document status after
the navigation retries, fail at once and are not retried. Each attempt starts
fresh: an abandoned attempt stops before it changes the reloaded page, and
diagnostics such as `embedFailures` describe the last attempt only.
CSS background images and pseudo-elements are
included. Image crop styles are preserved. Downloaded documents are excluded
from visual scenarios because Chromium's PDF viewer is not reliable here.
Confirmed image load or decode failures count as settled images and retain the
browser's broken-image appearance in the full-page comparison. Other images
must still finish loading and decoding, and layout must stabilize. Broken
images alone do not fail a comparison, including when both environments have
the same broken image; only their visual differences affect the comparison.
Third-party images (`thirdPartyImageTimeout`, 10 seconds by default) are
captured as they are once their deadline passes and are listed in
`imageErrors`, so one stalled third-party request cannot hold the capture until
the capture deadline. First-party images have no separate deadline: one that
never loads still fails the capture.

First-party means the host under test, `www.mass.gov` and `mass.gov`. Content
links to production by absolute URL, so on stage, Tugboat or a feature
environment the same image or frame can load from `www.mass.gov`; counting
those hosts as first-party makes it strict on every target, not only on prod.
`forms.mass.gov` and every other host are third-party. The rule applies to
images (also inside captured frames), iFrame Resizer and content iframes.

CSS animations and transitions are switched off before lazy loading and
measuring. A zero `transition-duration` does not stop a transition that is
already running, so `transition-property: none` is set as well. Every page
screenshot is also taken with Playwright's `animations: 'disabled'`.

Responsive images load and settle using their original markup at each test
viewport. For the full-page screenshot only, the capture hook holds `picture`
source media queries to their current match results, then restores the original
queries in a `finally` block. Chromium can briefly resize the viewport to
1 × 1 inside screenshot capture, selecting a low-resolution mobile fallback
after readiness has already passed. This browser workaround preserves the real
selected source, crop, and layout; image URLs, `srcset`, `sizes`, and resolution
descriptors stay intact. It does not substitute a predetermined image or take
an extra screenshot. Viewport-only screenshots are unaffected. This addresses
media-based picture sources; width-based candidate selection within a `srcset`
is still handled by the browser.
Readiness diagnostics retain both the selected `source` and original
`fallbackSource`.

For the Homepage scenario, a browser initialization hook limits
`homepage_background_images` to the first image alphabetically by site-relative
desktop image path, ignoring the hostname and query string. The site's existing
script renders that entry's desktop/mobile image and real credits. Capture waits
for the background and matching credit markup, then checks image decoding as
usual. Diagnostics record the selected path and URLs. Removing an entry selects
the next available image automatically; different image lists or credit metadata
between environments can still produce real content differences. Review and
regenerate references when the selected banner changes.

Homepage News & updates keeps its real card markup, linked headings, image
wrappers, formatting, and responsive CSS. Only headline/summary text and image
URLs/alt text are normalized. Every card uses `backstop/fixtures/homepage-news.svg`,
which the capture serves from the repository through request interception, so
the comparison does not depend on a file or an image style token on the target
site. Fixed headlines and summaries of different lengths exercise text wrapping.
The expected rich-text card structure is validated before normalization. Editors
can change these cards at any time, so an unexpected structure (a missing image,
linked heading or summary, or a responsive image) does not fail the capture:
every card is replaced by the same fixed block and diagnostics record
`homepageNews: { state: "masked", reason }`. A missing section, or a section
without any cards, is recorded as `skipped`. Both also print a warning. Other
homepage rich text and all
non-homepage content are left intact. Refresh homepage references when adopting
this change from the gray boxes.

On pages with a JavaScript-generated table of contents, capture waits for every
expected heading link and jump target. Collapsed mobile links are checked too.
Pages below the component's minimum section count must finish initialization
and hide the TOC. TOC links and geometry are included in the final stability
check and diagnostics; an unfinished TOC fails at the `table of contents` step
within the capture deadline.

Horizontal sticky navigation stays in normal flow below its banner during
capture, including after lazy-loading scrolls. Its geometry is included in the
layout stability check so it cannot float over the page content.

The test hooks mark each Tableau container from the public readiness callbacks
and events of both Tableau API versions (`onFirstInteractive`,
`firstinteractive` and `vizloaderror`), so the site needs no test-only code. A
missing spinner is never used as proof that a visualization is ready.

Tableau is a third-party embed. A visualization that reports a load error, or
that is still loading when no visualization has changed state for
`tableauTimeout` (30 seconds by default), is covered with a fixed placeholder of
the same size and listed in `embedFailures` (reason `error` or `timeout`)
instead of failing the capture. The timer measures progress, so a page that
loads its charts one after another is not cut short; it also stops where the
embed waits stop (see below), so it cannot use up the capture deadline. A
failure message rendered by the site itself (`.ma_tableau_error`, for example
when the token endpoint fails) stays visible and is compared as page content;
it is also listed in `embedFailures` with the reason `site-error`.

Starting a visualization is our own code (`tableau_token_handler.js` for
connected apps, `tableau_settings.js` for the v2 API). When the Tableau
deadline passes and a visualization was never started (no `<tableau-viz>`, no
iframe and no v2 `Viz`) although the Tableau API from public.tableau.com is
available, the capture fails with a message that names our loader. If the API
itself did not load, the visualization is covered with the reason
`api-unavailable`. One that waits in the connected-apps queue behind a started
visualization that is stuck is covered as a `timeout`.

After Tableau becomes interactive, Backstop captures each visible visualization
iframe while it is in view and overlays that bitmap for the final full-page
screenshot. This avoids Chromium omitting offscreen cross-origin charts from
full-page captures. The original iframe stays in the layout and the viewport
size is preserved. This only changes the test browser; it does not change the
site or replace Tableau with sample data. Diagnostics include a snapshot count
for each Tableau container.

Regular content iframes (`.js-ma-responsive-iframe` / `.ma__iframe__container`)
must render nonempty content before capture. Successful responses and rendered
HTTP 404 error pages are captured. Backstop waits for their document, images,
fonts, and visible busy indicators, then preserves the rendered frame using
the same capture method. A 404 page appears as received inside the full-page
screenshot, with its HTTP status and `error-page` state retained in diagnostics.
Third-party frames are embeds: another HTTP error, a network failure, an empty
frame, or a frame that does not render before the embed deadline is covered
with a fixed placeholder and listed in `embedFailures`, and the comparison
continues. A first-party frame still fails the capture in those cases, and so
does any other error, which is not caused by the embed. Intentionally blocked
embeds remain excluded.

All embed waits of an attempt share one embed deadline: `embedTimeout` (30
seconds by default) from the first of them, and never later than
`captureTimeout` minus a quarter of it (at most 10 seconds), which is kept for
the steps after the embeds. The waits are the Caspio widgets, iFrame Resizer,
content iframes and Gravity Forms. So several stuck embeds cost one
`embedTimeout` together instead of one each. After the deadline an embed is
checked once without waiting: one that has rendered by then is still captured
(it gets two seconds to settle), and one that already timed out in an earlier
wait is covered without another wait. Caspio widgets, which render into the
page itself, are captured as they are after the deadline and listed in
`embedFailures`.

iFrame Resizer: a first-party frame with `height="auto"` keeps the capture
waiting until it is resized, and fails at the `iframe resizing` step
otherwise. Third-party frames that are not resized by the embed deadline are
listed in `embedFailures`, print a warning and are covered with a placeholder
instead of being captured cropped. The parent script that resizes the frames
is ours (`iframe_resizer_parent.js`). When no frame on the page was resized at
all, readiness sends one resize message from a loaded frame, with the frame's
current height so the layout does not change: if the parent script does not
react, the capture fails as a first-party error. If no frame has loaded, there
is nothing to check and the frames are treated as third-party failures, so a
third-party outage cannot fail the capture.

Gravity Forms embeds (`.js-gf-iframe`) must show initialized fields with no
visible loading spinner, and the iframe must resize to fit the form before its
bitmap is captured. Diagnostics include `formState`. Snapshot alignment is
measured after bitmap decoding so embed-triggered scrolling cannot move the
form over the page header. A third-party form that does not initialize before
the embed deadline becomes a placeholder.

Vimeo and YouTube iframe areas receive the same fixed Video placeholder in
reference and test captures, preserving the original dimensions. Before masking
each frame, a separate check waits up to five seconds for visible play/pause
controls without clicking Play. It records `playerCheck: rendered` or
`playerCheck: unverified` in diagnostics and logs, and saves a player screenshot
when controls render. Provider HTTP errors or timeouts produce warnings while
visual comparison continues. Media requests to video providers are blocked.
Placeholders follow iframe resizing while keeping the original page layout.
This verifies player UI separately from video playback and keeps comparisons
independent of provider challenges, poster changes, and playback. Regenerate
references with this behavior before comparing.

CircleCI runs a representative page and stylesheet preflight before reference
and test jobs, requiring two consecutive successful checks out of six attempts.
Before those checks the preflight waits for the target to answer: right after a
deploy stage can answer 503 for several minutes, so it retries failed requests
and transient statuses (5xx, 408, 429) for up to ten minutes. The limit is
wall-clock time: on a slow or unstable connection it makes fewer attempts, but
does not wait longer. Any other unexpected status fails at once. The page and
stylesheet checks that follow have their own two minute limit, so the preflight
of one target fails after about twelve minutes at most.
Each stylesheet check is limited to 10 seconds, so a hanging stylesheet uses up
one attempt instead of the whole preflight. A failed attempt logs which check
failed (document or stylesheets) and why, such as the HTTP status or the
timeout, with URLs and tokens redacted. Run it locally with:

```bash
ddev exec node backstop/scripts/preflight.js --target=local
```

Each capture writes a JSON file under `backstop/diagnostics/` with document
status, failed requests, image URLs and dimensions, background crop styles,
and Tableau states. The `imageErrors` list records confirmed image failures and
third-party images that did not finish, including the affected element, URL,
HTTP status when available, and `frame` for images inside a captured iframe;
these are informational and do not cause engine errors. `embedFailures` lists
third-party embeds captured as placeholders (iframes, Tableau, frames iFrame
Resizer did not resize) or as they are (Caspio widgets, Tableau `site-error`),
with the reason. `retries` lists attempts that were repeated after a timeout or
a network error, and `credentialRedirects` lists redirects followed without
credentials. Each kind of soft outcome (embeds, images, masked or skipped
homepage news, credential redirects) also prints one warning line per capture
in the log; retries are announced when they happen. Readiness failures also
save a diagnostic screenshot and appear as engine errors in Backstop rather
than ordinary visual differences.
Intentionally blocked third-party requests are excluded from failed-request
logs. Credentials and sensitive URL query parameters are redacted. CircleCI
stores diagnostics as artifacts, including when readiness fails.

Run the controlled Chromium checks with:

```bash
ddev exec node --test backstop/scripts/readiness.test.js
```

They need `docroot/core` (run `composer install` first) and run in the CircleCI
`test_backstop_scripts` job on every pull request and branch build, except on
`release/`, `hotfix/`, `mayflower/` and `mayflower-dev-` branches and `master`.

These cover delayed and lazy images, responsive image changes, stable repeated
captures at desktop/mobile sizes, failed CSS/images, HTTP status handling,
credentials and redirects, retries and abandoned attempts, embed deadlines and
placeholders, and both Tableau API generations. After changing capture behavior, review and
regenerate reference images before using them for a release comparison.

The tests of the pull request summary need no browser or `docroot/core` and run
in the same CircleCI job:

```bash
node --test backstop/scripts/pr-summary.test.js
```
