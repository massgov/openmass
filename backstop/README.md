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
sets 404). Warmup and actual browser navigation retry transient failures up to
three times. Unexpected document 4xx responses and persistent document server
errors fail capture.

`ready.js` has a shared 90-second deadline (`captureTimeout`, in milliseconds,
can be overridden per scenario). Within that deadline it checks active linked
stylesheets, visits each viewport to trigger lazy content, returns to the top,
and waits for image decoding, fonts, Tableau readiness, and one second of stable
image geometry and page height. A capture that times out or hits a network error
gets one more attempt on a reloaded page (`captureRetries`, default 1), listed
under `retries` in diagnostics. Deterministic failures, such as a failed
stylesheet or an unexpected document status after the navigation retries, fail
at once and are not retried. CSS background images and pseudo-elements are
included. Image crop styles are preserved. Downloaded documents are excluded
from visual scenarios because Chromium's PDF viewer is not reliable here.
Confirmed image load or decode failures count as settled images and retain the
browser's broken-image appearance in the full-page comparison. Other images
must still finish loading and decoding, and layout must stabilize. Broken
images alone do not fail a comparison, including when both environments have
the same broken image; only their visual differences affect the comparison.
Images from other hosts than the site under test (`thirdPartyImageTimeout`,
10 seconds by default) are captured as they are once their deadline passes and
are listed in `imageErrors`, so one stalled third-party request cannot hold
the capture until the shared deadline. Images served by the site itself have
no separate deadline: a first-party image that never loads still fails the
capture.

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
`homepageNews: { state: "masked", reason }`. A missing section is recorded as
`skipped`. Both also print a warning. Other homepage rich text and all
non-homepage content are left intact. Refresh homepage references when adopting
this change from the gray boxes.

On pages with a JavaScript-generated table of contents, capture waits for every
expected heading link and jump target. Collapsed mobile links are checked too.
Pages below the component's minimum section count must finish initialization
and hide the TOC. TOC links and geometry are included in the final stability
check and diagnostics; an unfinished TOC fails at the `table of contents` step
within the shared deadline.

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
the same size and listed in `embedFailures` instead of failing the capture. The
timer measures progress, so a page that loads its charts one after another is
not cut short. A failure message rendered by the site itself
(`.ma_tableau_error`, for example when the token endpoint fails) stays visible
and is compared as page content.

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
Frames from other hosts are third-party embeds: another HTTP error, a network
failure, an empty frame, or a frame that does not render within `embedTimeout`
(30 seconds by default) is covered with a fixed placeholder and listed in
`embedFailures`, and the comparison continues. A frame served by the site under
test still fails the capture in those cases. Intentionally blocked embeds remain
excluded. The iFrame Resizer wait gives up on third-party frames after
`embedTimeout` as well; a first-party frame keeps the capture waiting. Caspio
widgets, which render into the page itself, are captured as they are after
`embedTimeout` and listed in `embedFailures`.

Gravity Forms embeds (`.js-gf-iframe`) must show initialized fields with no
visible loading spinner, and the iframe must resize to fit the form before its
bitmap is captured. Diagnostics include `formState`. Snapshot alignment is
measured after bitmap decoding so embed-triggered scrolling cannot move the
form over the page header. A third-party form that does not initialize within
`embedTimeout` becomes a placeholder.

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
Each stylesheet check is limited to 10 seconds, so a hanging stylesheet uses up
one attempt instead of the whole preflight. Run it locally with:

```bash
ddev exec node backstop/scripts/preflight.js --target=local
```

Each capture writes a JSON file under `backstop/diagnostics/` with document
status, failed requests, image URLs and dimensions, background crop styles,
and Tableau states. The `imageErrors` list records confirmed image failures,
including the affected element, URL, and HTTP status when available; these are
informational and do not cause engine errors. `embedFailures` lists third-party
embeds that were captured as placeholders, with the reason, and `retries` lists
attempts that were repeated after a timeout. Readiness failures also save a
diagnostic screenshot and appear as engine errors in Backstop rather than
ordinary visual differences.
Intentionally blocked third-party requests are excluded from failed-request
logs. Credentials and sensitive URL query parameters are redacted. CircleCI
stores diagnostics as artifacts, including when readiness fails.

Run the controlled Chromium checks with:

```bash
ddev exec node --test backstop/scripts/readiness.test.js
```

They need `docroot/core` (run `composer install` first) and run on every pull
request in the CircleCI `test_backstop_scripts` job.

These cover delayed and lazy images, responsive image changes, stable repeated
captures at desktop/mobile sizes, failed CSS/images, HTTP status handling, and
both Tableau API generations. After changing capture behavior, review and
regenerate reference images before using them for a release comparison.
