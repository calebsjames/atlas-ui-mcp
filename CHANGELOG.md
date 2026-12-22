# Changelog

## Unreleased

### ECS-1213 — a `section` on a concrete route, computed styles from `check_page`, query strings in `apiCalls`

- **`capture_flow` dropped a step's `section` when its `route` was a concrete
  path.** `{ route: "/prescriber/7f3a…", section: "Remote Kits" }` matches no
  route pattern (`/prescriber/:id`), so it was opened as an unmapped route
  and the section was ignored: no reveal clicks, no warning, the default
  section on screen, and the next action timed out. The same step with
  `url`, with the pattern as `route`, or `render_component` on a component
  inside the section, did reveal it. A concrete path is now matched to its
  route and its `section` revealed with the same clicks (rail, then tab);
  `render_component`'s `route` takes the same path. A later `section`-only
  step also knows the page.
  - A `section` on a route that is in no route map is an error saying so
    (as it already was for `url`).
  - A `section` of a routed page whose component the catalog does not hold
    is a step `warning`; it was dropped silently.
- **`check_page` / `render_component` `measure` reads the computed styles you
  name.** It took selectors only and returned display, position, overflow,
  z-index and font-size whatever was asked. An entry may now be
  `{selector, properties}`, and `measureProperties: [...]` applies to every
  entry that names none (alias `properties`). A bare selector list works as
  before. A malformed entry is an error before the browser starts.
- **Each `apiCalls` entry carries `query`**, the call's query string
  (`"?needsAttention=true"`), when it has one; `path` is unchanged. The list
  now dedupes by method + path + query, at most 5 queries per path, still 30
  calls.
- **An unmatched `captureBodies` pattern lists what was called.** The warning
  ends with the API calls the page did make (`METHOD /path`, deduplicated,
  first 20), also as `captureBodies.observed`, so `**/orders*` against
  `/orders/paginated/overview` is corrected without a second call.

## 3.3.0 — 2026-12-09

### Added

- **Call log.** Every tool call appends one JSON line to
  `~/.atlas/calls/atlas-ui-<YYYY-MM>.jsonl` (`ATLAS_CALL_LOG_DIR` moves it,
  `ATLAS_CALL_LOG=off` disables it): start time, tool, argument names, the
  arguments cut at 400 characters, duration, `ok` / `error`, result length,
  `empty` (the call succeeded and found nothing; derived per tool, `null`
  where the result does not say), and the checkout and branch that answered.
  Credential-like keys, text typed by `fill` / `select` actions and mocked
  response bodies are redacted first; results and login configuration are
  never written. Local file only; a write failure never affects the call.
  See README → Call log.

- **Git worktrees.** The server was started with one workspace path, and
  every worktree of a repository inherits the same MCP config, so a session
  working in a worktree was answered about the main checkout's code.
  - A server started inside a linked worktree of the configured repository
    now answers from that worktree (`ATLAS_FOLLOW_WORKTREE=0` opts out).
  - Every tool takes **`root`**: another worktree's path, directory name or
    branch, checked against `git worktree list`; anything else is refused.
  - Every response ends with a **`meta`** item: `workspaceRoot`, `branch`,
    `head`, `dirtyFiles`, `source`, `catalogScannedAt`. The tool's own result
    is unchanged.
  - Config, catalog cache and file watcher are per checkout: one watcher per
    checkout, started on first use; at most three extra checkouts stay
    loaded (least recently used is dropped, as is a removed worktree).
  - A worktree without its own `.atlas-ui.json` / `.env` uses the configured
    checkout's.
  - `server_info` reports `checkout` and `roots` (the worktrees).
- **Browser tools know which checkout the dev server serves.** A browser
  result's `meta.devServer` names the checkout the process on the dev-server
  port runs from; when it is not the checkout whose source answered,
  `meta.warning` starts with `MIXED CHECKOUTS`, and when it cannot tell for a
  call that chose its checkout, it says so. New per-call **`baseUrl`**
  (browser tools, `server_info`) drives another local dev server; loopback
  origins only. Each base URL has its own browser session.
- **Server instructions** describing `root`, `meta` and `baseUrl`.

### Changed

- With no workspace configured, the server uses the git checkout it was
  started in (when it has a `package.json`) before falling back to the
  directory two levels above the server.
- The workspace root is reported as its real path (symlinks resolved).

### Fixed

- **Stopping the file watcher did not release its file watches.** The stop
  function only set a flag, so the OS watches stayed open until the next file
  event, and every watcher restart (`server_info {refresh: true}`) left a
  full set behind. They are now closed at once.
- **Asking for a browser profile that is not configured** said only
  "Unknown loginAs". The error now gives the `browser.profiles` entry to add,
  the file it goes in, the `.env` variables it needs and the `reset_login`
  call that loads it.
- **A login whose `${ENV_VAR}` was not set** launched the browser, ran the
  login twice and blamed `browser.login` whatever the profile. It is now
  refused before the browser starts, naming the profile and the variables,
  and is not remembered as a failed login.
- **The workspace `.env` was read once at startup**, so credentials added for
  a new profile needed a server restart although `reset_login` said none was
  needed. `reset_login` and `server_info {refresh: true}` re-read it; values
  the `.env` set earlier are updated, real environment variables are never
  overridden.
- **A worktree with no `.env`** could not sign in when the MCP config named
  the worktree itself. Credentials are now looked up in the checkout's own
  `.env`, then the configured checkout's, then the repository's main
  worktree's.
- **A login that timed out said only "check selectors, success check, and
  credentials"**, also when the backend behind the dev server was not
  running. The error now names what the page's traffic showed during the
  login: the server did not answer, it refused the sign-in (with the status),
  the browser blocked the call (CORS, naming the origin to allow), or nothing
  was submitted. New `login.successTimeoutMs` (default 15000).
- **An unknown `section`** listed every valid id with no hint. The error now
  leads with the closest ones ("Did you mean …?").
- A per-call `baseUrl` beyond the two extra browser sessions a checkout
  keeps no longer closes a session that has a call in flight (it would fail
  with "page, context or browser has been closed"); only idle sessions make
  room.

## 3.2.0 — 2026-12-08

ECS-983 below, plus ECS-715 and ECS-619 (unreleased until now).

### ECS-983 — ambiguous `within`, `nth` over hidden matches, a shared browser, re-login gaps, placeholder ids, sections switched by a child, the final URL, clipped overflow

From a review of the Studio agent's self-reviews since 2026-11-24: wrong
clicks from an ambiguous `within`, `nth` indexing hidden duplicates, two
agents closing each other's page, a root redirect read as a dead session,
renders at `/coach/1`, a dashboard whose sections were all `unknown`, no
way to see a `router.replace`, and overflow reported on a page that clips it.

#### Fixed

- **`within` matching more than one container** took the first in page
  order ("Book Now within Solo + Guest" clicked the featured card that
  lists Solo + Guest). The container whose own label is the text now wins:
  its `aria-label`, then a heading / `label` / `legend` / `th` that is exactly
  the text, then text that starts with it, then any element that is exactly
  it, then a substring; at an equal rank a container at most half the size of
  the next wins, otherwise the action fails listing the candidates. `performed`
  names the container used and the ones passed over.
- **A trailing `>> nth=N` counted hidden matches**: it is now applied after
  the visible-match filter (`nth=-1` = the last visible); asking past the
  visible matches says how many there are. `upload` still counts every match.
- **Two calls on one server closed each other's page** ("Target page,
  context or browser has been closed"): capture, flows, `withPage`, sign-ins
  and `reset_login` now queue on the browser. A call that waits longer than
  `browser.busyTimeoutMs` (new, default 120000) fails with "the browser is
  busy", naming the call holding it; the queue keeps moving after it.
- **Re-login.** Ending on the login page is no longer a signed-out signal for
  the app's root `/` or a page the route map marks public (when the map marks
  some routes protected; `PageOptions.isPublicUrl`). A login-page-only signal
  after a working re-login marks only that route, not the whole profile
  (`reloginFutile` now comes from 401s only). A login pre-step that fails is
  retried once at once on a fresh context; only a second failure is
  remembered until `reset_login`, and its error says so.
- **Placeholder ids.** A dynamic segment with no `params` is filled from the
  signed-in account's landing URL (the page its login landed on) when that is
  the same page up to the segment — resolved after sign-in, before
  `browser.routeParams` and the guess. `render_component` reports
  `resolved.accountParams` / `guessedParams`; `capture_flow` warns on a
  guessed segment. Mount planning: a routed ancestor that needs a guessed id
  costs 15; a state gate under a page that reads a record-opening query key
  (`openId`, `selectedId`, … — itself or via a composable) costs 4 and is
  reported as `mountPath[].opensByQuery`; when signed in, a routed ancestor
  other than the account's landing page costs 8.
- **A section that could not be revealed** landed `capture_flow` on the
  default section silently: the step now carries a `warning` (also in the
  top-level `warnings`) naming the sections that can be revealed.
- **`horizontalOverflow`** under `overflow-x: hidden | clip` on html/body
  means a visible element cut off at the right edge (`clippedX`,
  `overflowingElements`), not `scrollWidth > innerWidth`.
- **A measure after a viewport change** described the previous width: a
  resize now waits for the new width, two animation frames, and 300 ms of DOM
  quiet (at most 1.5 s).

#### Added

- **Sections switched by a child component** (`@tab-change="handler"` whose
  handler assigns its argument, `@change="tab = $event"`, an arrow, or
  `v-model:arg`) are `reachedBy: "click"`, with an activator marked
  `inferred: true` and `via`: an anchored, case- and separator-insensitive
  text selector for the section's value. Compound sections get `activators`,
  the coarser variable first. A failed inferred reveal says it was inferred.
- **`finalUrl`** on every `capture_flow` step, and on `check_page` /
  `render_component` when it differs from the URL asked for.

#### Changed

- `planMountPath(target, routes, catalog, cache, options?)`;
  `resolveRoute` takes `account` (lazy) and returns `accountParams`;
  `BrowserSession.accountContext(loginAs?)` and `withPageDetailed` (the
  page's `signedInAs` and re-login facts read while holding the browser);
  `FlowAction.revealOf` (internal, stripped from `captureFlowSteps`);
  `checkPage(args, session, routes?)`.

### ECS-715 — response bodies, mocks from a file, automatic re-login, click failures that explain themselves

From an audit of the Studio agent's self-reviews: it guessed the shape of
real responses when writing mocks (developers later found data bugs), pasted
an 11 KB mock into every `capture_flow` call, ran logged out after the session
expired mid-turn with only a failed click to show for it, and spent repeated
runs on two click failures whose errors named no cause.

#### Added

- **`captureBodies`** on `check_page`, `render_component`, `verify_data_flow`
  and `capture_flow` (whole flow): an array of path patterns in the `mockApi`
  path forms (exact, `*`/`**` glob, `re:` regex, full URL), each optionally
  prefixed with a method. A matching API call's `apiCalls` entry carries
  `responseBody: {json | text, contentType, truncated?, originalBytes?,
  truncation?, redacted?, omitted?}`. Off unless passed. Bounded at 16,000
  chars per body, 48,000 per call and 20 bodies per call; a JSON body over the
  cap is shortened structurally (first rows of long arrays, head of long
  strings) and stays valid JSON, with `truncated: true`, `originalBytes` and
  `truncation` (what was cut, by JSON path). Values under credential-looking
  keys and JWTs become `"[redacted]"`; login traffic is never captured.
  Body-carrying entries are kept apart from the method + path dedupe and the
  30-call cap (deduped by method + path + query, with `query` on the entry).
  The result carries a `captureBodies` report (`patterns`, `bodies`, `chars`,
  `limits`, `unmatched` with `nearMisses`); `check_page` / `render_component`
  / `verify_data_flow` include `apiCalls` when `captureBodies` is passed.
  Aliases `bodies` / `responseBodies`.
- **`jsonFile` / `bodyFile`** on a `mockApi` stub: the body is read from a
  file relative to the workspace root, and refused when the path resolves
  outside it (lexically or through a symlink). `jsonFile` is parsed and
  validated; `bodyFile` is served as-is with a content-type by extension.
  Missing file, invalid JSON, a file over 5 MB and more than one body field
  are reported with the other stub problems before the browser starts. The
  `mockApi.mocks[]` entry carries `file`.
- **Automatic re-login.** An authenticated call whose first navigation finds
  the session signed out — it ended on `browser.login.url` though another URL
  was asked for, or its real API calls answered 401 (all, or two or more that
  are at least half) — drops that profile's context, signs in again and
  retries once. Results carry `reloggedIn: true` and `reloginReason`
  (`check_page`, `render_component`, `verify_data_flow`, `capture_flow`,
  `inspect_rendered_page`). Never loops. When the re-login succeeds and the
  retry still shows the signal (a role without access to those calls, or a
  page the app bounces it from), the normal result is returned with
  `stillSignedOut: true` and a `warning` (the login worked; likely causes;
  `reset_login` as the manual step), and that profile's session reports the
  warning on later such calls without signing in again, until `reset_login`.
  A login flow that cannot complete fails the call with `the automatic
  re-login failed`. Not for public calls,
  a call for the login page itself, stubbed 401s, or a session the same call
  just created; `loginAs` re-logs only that profile. `browser.autoRelogin:
  false` turns it off.

#### Fixed

- **`within` with a Playwright-syntax `selector`** (`text=Open`,
  `role=button[name="Delete"]`, `button >> nth=0`, XPath, quoted text) failed
  with a CSS parse error, because the selector was composed into `:has(...)`.
  The innermost-container rule is now built from locator filters for such
  selectors; a plain CSS selector takes the same path as before. `within`
  written as `text=…` is read as text; written with another engine prefix or
  a `>>` chain it is the container selector. A `within` that matches no
  container says so and shows how to scope by selector.
- **A click on a disabled control timed out with no hint.** When `click` /
  `fill` / `select` / `check` / `uncheck` times out on a target that is
  `aria-disabled="true"` (itself or through an ancestor) or natively
  disabled, the error says so; for `aria-disabled` it names the alternative
  (`{"type": "press", "selector": …, "key": "Space"}` or `Enter`), or that
  the control is disabled by design.

#### Changed

- `compileMocks(raw, { baseDir })` takes the workspace root for file bodies;
  `BrowserSession.runFlowDetailed` also returns `captureBodies`, `reloggedIn`,
  `reloginReason`, `stillSignedOut` and `warning`; `BrowserSession.navigate` throws `SignedOutError` when
  an authenticated call's first navigation is signed out (tools that drive a
  page through `withPage` must let it propagate).

### ECS-619 — mockApi, drag, upload, signedInAs

Four runtime capabilities from 36 Studio self-reviews: agents building a
screen before its server part existed, drag and upload controls no flow could
operate, and a preview showing different data than the agent with no way to
rule out a different account.

#### Added

- **`mockApi`** on `check_page`, `render_component`, `verify_data_flow` and
  `capture_flow` (whole flow): `[{method?, path, query?, status?, json? |
  body?, headers?}]`. Matching page requests (the ones `apiCalls` counts:
  xhr/fetch or `/api/` URLs, by pathname on any origin; exact, `*`/`**` glob,
  `re:` regex or full URL) are fulfilled with the stub for that call only;
  the rest reach the real API. Installed after login, removed when the call
  ends even on error. Stubbed calls carry `mocked: true` (in `apiCalls`, which
  `check_page` / `render_component` now include when stubs are passed, and in
  `verify_data_flow`'s matched/unexpected lists); `mockApi.unmatched` lists
  stubs no request matched, with `nearMisses`. Bad stubs fail before the
  browser starts; unknown keys get a did-you-mean. Aliases `mocks` / `stubs`.
- **`drag` action** — `{selector, toSelector?, to?: {x, y}, steps?}`: real
  pointer input (press, move in steps, release), so pointer-driven widgets
  (sliders, sortable lists) and native HTML5 drag-and-drop both work. An
  off-screen drop point is an error.
- **`upload` action** — `{selector, files?}`: sets files on an
  `<input type=file>` (hidden ones included) or clicks any other element and
  answers the file chooser it opens (inputs created on the fly). Without
  `files`, a bundled fixture is chosen by the input's `accept`: a tiny JPEG,
  PNG or H.264 MP4 (`fixtures/upload/`, shipped in the package; regenerate
  with `node scripts/make-upload-fixtures.mjs`, which needs only Playwright's
  Chromium).
- **`signedInAs`** on every runtime result (`check_page`, `render_component`,
  `verify_data_flow`, `capture_flow`, `inspect_rendered_page`) and per profile
  in `server_info` (`login.account`, `login.profiles[].account`): the login
  email resolved from config/env (secret-looking fields and env vars are never
  read), the app's own signed-in user from localStorage/sessionStorage (user
  JSON and JWT claims reduced to email/id/name/roles, `source` key named,
  other users under `alsoFound`), impersonation state (`active`, `phase`,
  `as`, `original`), `mismatch` when the app user is not the login email, and
  a one-line `summary`.

#### Changed

- `runAction` returns `{ measurement?, detail? }` (was a bare Measurement)
  and takes an optional context (the workspace root for relative upload
  paths); `BrowserSession.runFlowDetailed` returns the steps plus the
  flow-level `signedInAs` and `mockApi` report (`runFlow` still returns the
  steps).

## 3.1.0 — 2026-10-11

Everything since 3.0.0: the symbol-honest work that shipped uncommitted from
2026-09-15 (committed as `15434b3`) plus fixes from the 2026-10-10 field
review of how agents actually use the tools.

### Added

- **`server_info` tool** — version, git sha + dirty flag, build time vs process
  start (`build.stale` when the running server predates the build on disk),
  workspace, effective config, catalog size / `lastScanned` / `unscannedDirs`,
  login state per profile, dev-server probe. `refresh: true` reloads the whole
  `.atlas-ui.json` and rescans without a restart.
- **Mount paths** — `render_component` / `verify_data_flow` reach a component no
  route renders (modal, tab, composable) through its nearest routed ancestor:
  `mountPath` with each hop's guard, URL/section reveals applied, and for
  app-state gates `targetMounted: false` plus `captureFlowSteps` (activator
  clicks found in the template). `verify_data_flow` returns verdict `gated`
  instead of reporting the ancestor's traffic as drift. `render_component`
  takes `file`.
- **Method-level index** — `find_component_usages` accepts `Owner.method` or a
  bare method name (`resolution.status: "indexed-as-member"`, usages with
  `resolvesTo`, usageType `call` | `reference`); `find_dead_code` reports
  `unusedMethods` (static, object-literal and in-module-instance methods only).
- **Runtime controls** — per-call `viewport`, `browser.profiles` + `loginAs`,
  actions `scroll`, `wait` and the read-only `measure` (also `measure:
  [selectors]` on `check_page` / `render_component`).
- **`find_component_usages` `file`** and per-usage `resolvesTo` for names
  declared in more than one file.
- **`get_data_flow` `summary`** — automatic above ~20k characters (allEndpoints,
  chainCount, per-owner counts); `resolved: true` + `reason` on an empty trace.
- **Util fallback layer** — every `src/**/*.ts` module no scan target covers is
  indexed (`fallbackScan: false` to disable); the catalog reports
  `unscannedDirs`; the coverage warning counts `.ts`.
- **Symbol-honest resolution** — `get_hook_detail`, `find_component_usages`
  (15434b3) and now `get_component_detail`, `get_dependency_chain`,
  `get_data_flow`, `get_component_props`: a secondary export answers as itself
  (`isPrimaryExport`, `matchedExport`, `modulePrimaryName`, `caveat`).
- Template mount-site props on `find_component_usages` (`staticProps`,
  `boundProps`, `vModelProps`, `flagProps`, `spreadProps`, `renderedWhen`) and
  `resolution.status` (15434b3).
- `browser.idleIgnore`, `quietMs`, `quietMaxMs`, `longPollMs`,
  `navigationTimeoutMs`; `capture_flow` `waitUntil` (flow and step).
- Argument aliases (`component` ↔ `name`, `route` → `url`, …).

### Changed

- **Navigation waits for a quiet window**, not `networkidle` (which never
  settles while an SSE/websocket stream is open). A stalled wait lists the
  requests still in flight; a stream aborted by navigation is not a failed
  request.
- **A fresh page per runtime call** (same context; `sessionStorage` carried
  over). A flow whose first step has no target reopens the previous call's URL
  from a clean load.
- **Compact JSON output** — one line, empty nested arrays and absolute
  workspace `path`s dropped.
- **Name resolution** — the same node reached twice is no longer
  `ambiguous`; an exact-case primary name beats an alias; component tools pick
  the single renderable candidate and report `alsoMatched`.
- **`get_section_map`** parses gates with the TypeScript AST: one section per
  `||` disjunct, `&&` compounds as `conditions`; a `queryParam` only when the
  query value flows into the variable. Section ids match case- and
  whitespace-insensitively at runtime; an unknown id is an error listing the
  valid ones. `capture_flow` treats a `section`-only step as navigation and
  allows settle/screenshot-only steps.
- Runtime tools preflight the dev server and quote its status + `<title>` in
  every runtime error; a failed login names the page it stopped on and saves a
  screenshot.
- Router navigation (`router.push`, `location.assign`, …) is no longer
  reported as an API endpoint.
- Resolving a component to a route no longer falls back to a substring match.
- Tests build to `build-test/` (`npm test` no longer rebuilds `dist/`); test
  files are excluded from the package.
- Tool descriptions use neutral examples.

### Fixed

- Services/adapters named like `InventoryService` in `inventoryService.ts`
  were unresolvable by name (two identical candidates; `file` could not help).
