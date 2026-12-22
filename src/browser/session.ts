import fs from "fs/promises";
import path from "path";
import type { Browser, BrowserContext, Page } from "playwright";
import type { BrowserConfig, BrowserLoginConfig } from "../types.js";
import type {
  ApiMock,
  BodyCaptureReport,
  CaptureOptions,
  CaptureResult,
  ConsoleEntry,
  FlowAction,
  FlowStepResult,
  Measurement,
  MockReport,
  NetworkEntry,
  ResolvedFlowStep,
  SignedInAs,
} from "./types.js";
import { describeAction, measureTargets, runAction, toApiCalls, type ActionContext } from "./actions.js";
import { compileMocks, MockRouter } from "./mockApi.js";
import { BodyCapture, compileBodyPatterns, MAX_BODY_READ_BYTES } from "./captureBodies.js";
import { describeUser, extractIdentity, loginAccount, readStorageEntries, type ExtractedIdentity } from "./identity.js";
import { isApiRequest, summarizeJsonBody } from "./network.js";
import {
  blockingRequests,
  DEFAULT_QUIET,
  describeInflight,
  isLongLivedRequest,
  type InflightRequest,
  type QuietOptions,
  type WaitUntil,
} from "./quiet.js";
import { errMessage, toAbsoluteUrl } from "../util.js";
import { probeDevServer, type DevServerProbe } from "./preflight.js";
import { explainLoginFailure } from "./loginDiagnosis.js";

/**
 * Skip body summarization above this size — record the byte count, but don't
 * buffer/parse a multi-megabyte payload just to count its rows.
 */
const MAX_BODY_SUMMARY_BYTES = 5_000_000;

interface DiagBuffers {
  consoleErrors: ConsoleEntry[];
  consoleWarnings: ConsoleEntry[];
  pageErrors: string[];
  failedRequests: NetworkEntry[];
  requests: NetworkEntry[];
  byUrl: Map<string, NetworkEntry>;
  /** In-flight response-body reads, awaited before a call slices diagnostics. */
  pending: Promise<void>[];
  /** Requests issued but not yet finished/failed — what the quiet window watches. */
  inflight: Map<unknown, InflightRequest>;
  /** Each Request's entry, so a stub can mark exactly the request it fulfilled. */
  byRequest: WeakMap<object, NetworkEntry>;
  /** Requests a `mockApi` stub fulfilled (in case the route fires before the request event). */
  mocked: WeakSet<object>;
  /** The running call's `captureBodies`, when it asked for response bodies; null between calls. */
  bodyCapture: BodyCapture | null;
}

/**
 * An authenticated call's first navigation found the session signed out: the
 * caller signs in again and retries the call once. Never thrown by that
 * retry — a page that still looks signed out after a successful re-login is
 * returned with a warning (`stillSignedOut`), not an error.
 */
export class SignedOutError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SignedOutError";
  }
}

/** Armed on an authed call's page; checked (once) after its first navigation. */
interface AuthWatch {
  profile: string;
  login: BrowserLoginConfig;
  /** diag.requests length when armed — the navigation's API calls start here. */
  mark: number;
  /**
   * What a signed-out signal leads to: "relogin" (sign in again, retry once);
   * "afterRelogin" (this call already did — warn, and mark the session);
   * "futile" (an earlier re-login on this session did not clear the signal —
   * warn without signing in again).
   */
  mode: "relogin" | "afterRelogin" | "futile";
  /** The caller's judgement that a URL is public: landing on the login page from it is no signal. */
  isPublicUrl?: (url: string) => boolean;
}

/**
 * Another call holds the browser and this one waited `browser.busyTimeoutMs`
 * for it. Calls on one atlas-ui server share one browser and run one at a time.
 */
export class BrowserBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserBusyError";
  }
}

/** Default wait for the browser before a call gives up as busy (browser.busyTimeoutMs overrides). */
const DEFAULT_BUSY_TIMEOUT_MS = 120_000;

/** What the app's storage said about the signed-in user, and when/where it was read. */
type ObservedIdentity = ExtractedIdentity & { observedAt: string; url: string };

/** Default page.goto timeout (browser.navigationTimeoutMs overrides). */
const DEFAULT_NAV_TIMEOUT_MS = 30_000;

/**
 * Lazily-launched headless browser. The first browser tool call spins Chromium
 * up; it's reused across calls and torn down on server shutdown. Playwright is
 * imported lazily so the static-analysis tools keep working even if the browser
 * binaries were never installed.
 */
/**
 * One login identity: its own BrowserContext (cookies, localStorage,
 * IndexedDB), its own login state, and the sessionStorage snapshot carried
 * from one fresh page to the next. "default" is `browser.login`; others come
 * from `browser.profiles` and are selected per call with `loginAs`.
 */
interface Profile {
  name: string;
  context: BrowserContext | null;
  page: Page | null;
  diag: DiagBuffers | null;
  loggedIn: boolean;
  // Set when the login pre-step has failed. Remembered (instead of retrying a
  // broken credential on every call) and surfaced to authed calls only —
  // public calls never consult it, so one bad login can't blank all runtime work.
  loginError: string | null;
  sessionSnapshot: { origin: string; entries: [string, string][] } | null;
  /** The URL the last call's page ended on — a flow whose first step has no target reopens it. */
  lastUrl: string | null;
  /** The app's signed-in user as last read from this profile's storage (for server_info). */
  identity: ObservedIdentity | null;
  /**
   * Set when an automatic re-login succeeded and the page STILL looked signed
   * out (a role without access to those calls, typically). Until reset_login
   * replaces this session, later calls report the signal as a warning and do
   * not sign in again.
   */
  reloginFutile: boolean;
  /**
   * Routes whose page stayed on the login page after a re-login that worked
   * (a page this account may not open). Only those routes skip re-login
   * later; a URL-only signal never marks the whole profile futile.
   */
  futileRoutes: Set<string>;
  /** Where this profile's login landed (`location.href` after the login flow): the app's page for that account. */
  landingUrl: string | null;
}

/** Options of a flow (`runFlow` / `runFlowDetailed`). */
export type FlowOptions = {
  settleMs?: number;
  waitUntil?: WaitUntil;
  mockApi?: ApiMock[];
  /** Opt-in response bodies for the whole flow (see CaptureOptions.captureBodies). */
  captureBodies?: string[];
} & PageOptions;

/** What a flow returns beyond its steps. */
export interface FlowResult {
  steps: FlowStepResult[];
  signedInAs: SignedInAs;
  mockApi?: MockReport;
  captureBodies?: BodyCaptureReport;
  /** Set when the session was found signed out and the flow signed in again before its (retried) first navigation. */
  reloggedIn?: true;
  reloginReason?: string;
  /** Set when the page still looks signed out although a re-login succeeded (see CaptureResult). */
  stillSignedOut?: true;
  warning?: string;
}

/** Per-call page options shared by every runtime entry point. */
export interface PageOptions {
  requireAuth?: boolean;
  /** A `browser.profiles` name; omitted = the default `browser.login`. */
  loginAs?: string;
  /** Viewport for THIS call's page only (the next call gets the configured default). */
  viewport?: { width: number; height: number };
  /**
   * Is this URL a public page? Ending on the login page from a public page (or
   * from the app's root, always) is not a signed-out signal: apps send `/` and
   * public pages to their landing page whether signed in or not.
   */
  isPublicUrl?: (url: string) => boolean;
}

/** ensurePage's internal options: `afterRelogin` marks the one retry after an automatic re-login. */
type EnsurePageOptions = PageOptions & { afterRelogin?: boolean };

const DEFAULT_PROFILE = "default";

export class BrowserSession {
  private browser: Browser | null = null;
  // Each top-level call gets a FRESH page in its profile's context, so a
  // previous call's open modal/overlay can't swallow this call's clicks.
  // Cookies, localStorage and IndexedDB live in the context and carry over;
  // sessionStorage is per-page, so it is snapshotted when a page is retired
  // and seeded into the next (apps keep auth tokens there).
  private profiles = new Map<string, Profile>();
  private outputDirAbs: string;
  private diagByPage = new WeakMap<Page, DiagBuffers>();
  private authWatch = new WeakMap<Page, AuthWatch>();
  /** Per profile: why its most recent call signed in again (absent when it did not). */
  private lastRelogin = new Map<string, string>();
  /** The still-signed-out warning of a page whose first navigation showed the signal after (or without) a re-login. */
  private signedOutWarning = new WeakMap<Page, string>();
  /** Per profile: the most recent call's still-signed-out warning (absent when there was none). */
  private lastWarning = new Map<string, string>();
  /**
   * The browser is driven by one call at a time: every call that opens a page
   * (capture, flow, withPage, reset_login, a sign-in) queues here. Two callers
   * used to close each other's page: a page is retired when the next call on
   * that profile opens one, and reset_login drops every profile.
   */
  private queueTail: Promise<void> = Promise.resolve();
  /** The call holding the browser, for a busy error. */
  private holder: { what: string; since: number } | null = null;
  /** Calls waiting for the browser. */
  private waiting = 0;

  constructor(
    private readonly workspaceRoot: string,
    private config: BrowserConfig,
    /**
     * A dev-server origin that replaces `config.devServerUrl` for this
     * session (a per-call `baseUrl`). It survives updateConfig(): a config
     * reload must not send this session back to the configured server.
     */
    private readonly baseUrlOverride?: string
  ) {
    this.outputDirAbs = path.resolve(
      workspaceRoot,
      config.outputDir || ".atlas-ui/captures"
    );
  }

  /**
   * Swap in a freshly-loaded browser config — e.g. `.atlas-ui.json` gained a
   * `browser.login` block after startup. Does not touch the live browser;
   * resetLogin() (the only caller path) tears the context down right after, so
   * the next page uses the new settings.
   */
  updateConfig(config: BrowserConfig): void {
    this.config = config;
    this.lastProbe = null;
    this.outputDirAbs = path.resolve(
      this.workspaceRoot,
      config.outputDir || ".atlas-ui/captures"
    );
  }

  /**
   * Run `fn` holding the browser: queued behind the call that holds it, and
   * failing with BrowserBusyError after `browser.busyTimeoutMs` (default 120 s)
   * instead of hanging. A call that gives up keeps the queue moving.
   */
  private async exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queueTail;
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.queueTail = prev.then(() => mine);
    const limit = this.config.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.waiting++;
    const got = await Promise.race([
      prev.then(() => true),
      new Promise<false>((r) => (timer = setTimeout(() => r(false), limit))),
    ]);
    this.waiting--;
    clearTimeout(timer);
    if (!got) {
      // Give up this turn, but hand it on as soon as the holder is done.
      void prev.then(release);
      const h = this.holder;
      throw new BrowserBusyError(
        `The browser is busy: another call${h ? ` (${h.what}, running ${Math.round((Date.now() - h.since) / 1000)} s)` : ""} ` +
          `holds it${this.waiting ? `, ${this.waiting} more waiting` : ""}, and this call (${what}) waited ` +
          `${Math.round(limit / 1000)} s. Calls to one atlas-ui server share one browser and run one at a time, so ` +
          "two agents driving it at once queue. Retry when the other call has finished (browser.busyTimeoutMs sets the wait)."
      );
    }
    this.holder = { what, since: Date.now() };
    try {
      return await fn();
    } finally {
      this.holder = null;
      release();
    }
  }

  get baseUrl(): string {
    return this.baseUrlOverride || this.config.devServerUrl || "http://localhost:5173";
  }

  private lastProbe: { at: number; probe: DevServerProbe } | null = null;

  /**
   * Is the dev server answering, and with what? Cached for a few seconds so a
   * burst of calls probes once. Runtime tools run this first and every
   * runtime error quotes it, so "timeout" never stands in for "the server is
   * down" or "it's serving something else".
   */
  async preflight(maxAgeMs = 5_000): Promise<DevServerProbe> {
    if (this.lastProbe && Date.now() - this.lastProbe.at < maxAgeMs) return this.lastProbe.probe;
    const probe = await probeDevServer(this.baseUrl);
    this.lastProbe = { at: Date.now(), probe };
    return probe;
  }

  /** The configured profile names (`browser.profiles`), plus "default" when browser.login is set. */
  get profileNames(): string[] {
    return [
      ...(this.config.login ? [DEFAULT_PROFILE] : []),
      ...Object.keys(this.config.profiles ?? {}),
    ];
  }

  /** The login flow for a profile; throws for a name that isn't configured. */
  private loginFor(name: string): BrowserLoginConfig | undefined {
    if (name === DEFAULT_PROFILE) return this.config.login;
    const login = this.config.profiles?.[name];
    if (!login) {
      const known = Object.keys(this.config.profiles ?? {});
      const VAR = name.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
      const example = JSON.stringify({
        browser: {
          profiles: {
            [name]: {
              url: this.config.login?.url ?? "/login",
              actions: [
                { type: "fill", selector: "<email input>", text: `\${${VAR}_EMAIL}` },
                { type: "fill", selector: "<password input>", text: `\${${VAR}_PASSWORD}` },
                { type: "click", selector: "<submit button>" },
              ],
              successUrlIncludes: "<a URL part only a signed-in page has>",
            },
          },
        },
      });
      throw new Error(
        `No browser profile named "${name}". To sign in as it, add the entry to ${path.join(this.workspaceRoot, ".atlas-ui.json")} ` +
          `(the same shape as browser.login): ${example} and put that account's credentials in ` +
          `${path.join(this.workspaceRoot, ".env")} as ${VAR}_EMAIL / ${VAR}_PASSWORD (or in the MCP server's env). ` +
          `Then call reset_login {"loginAs":"${name}"}: it re-reads both files, no restart. ` +
          (known.length ? `Configured profiles: ${known.join(", ")}` : "No profiles are configured") +
          (this.config.login ? "; the default login (omit loginAs) is configured." : "; no default browser.login is configured either.")
      );
    }
    return login;
  }

  /**
   * Refuse a login whose `${ENV_VAR}` references cannot be filled, before a
   * browser is launched for it. Not remembered as a failed login: once the
   * variables exist, the next call signs in.
   */
  private assertLoginEnv(name: string): void {
    const login = this.loginFor(name);
    if (!login) return;
    const missing = new Set<string>();
    for (const action of login.actions ?? []) {
      const text = (action as FlowAction).text;
      if (typeof text !== "string") continue;
      for (const m of text.matchAll(/\$\{([A-Za-z0-9_]+)\}/g)) {
        if (process.env[m[1]] == null) missing.add(m[1]);
      }
    }
    if (!missing.size) return;
    const where = name === DEFAULT_PROFILE ? "browser.login" : `browser.profiles.${name}`;
    const vars = [...missing];
    throw new Error(
      `${where} needs the environment variable${vars.length > 1 ? "s" : ""} ${vars.join(", ")}, ` +
        `${vars.length > 1 ? "which are" : "which is"} not set. Add ${vars.length > 1 ? "them" : "it"} to ` +
        `${path.join(this.workspaceRoot, ".env")} (a git worktree also reads the main checkout's .env; or set them in the MCP server's env), then call reset_login` +
        `${name === DEFAULT_PROFILE ? "" : ` {"loginAs":"${name}"}`}: it re-reads the .env file, no restart. ` +
        'Public pages are still checkable: pass "public": true to skip login.'
    );
  }

  private profile(name = DEFAULT_PROFILE): Profile {
    this.loginFor(name); // validate
    let p = this.profiles.get(name);
    if (!p) {
      p = {
        name, context: null, page: null, diag: null, loggedIn: false,
        loginError: null, sessionSnapshot: null, lastUrl: null, identity: null, reloginFutile: false,
        futileRoutes: new Set(), landingUrl: null,
      };
      this.profiles.set(name, p);
    }
    return p;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser) return this.browser;

    let chromium;
    try {
      ({ chromium } = await import("playwright"));
    } catch {
      throw new Error(
        "Playwright is not installed. Run `npm install` in the atlas-ui " +
          "directory to enable the browser tools."
      );
    }

    try {
      this.browser = await chromium.launch({
        headless: this.config.headless !== false,
      });
    } catch (err) {
      throw new Error(
        "Could not launch Chromium. If you see a 'missing browser' error, run " +
          "`npx playwright install chromium` in the atlas-ui directory. " +
          `Underlying error: ${errMessage(err)}`
      );
    }
    return this.browser;
  }

  private async ensureContext(p: Profile): Promise<BrowserContext> {
    if (p.context) return p.context;
    const browser = await this.ensureBrowser();
    p.context = await browser.newContext({
      viewport: this.config.viewport || { width: 1280, height: 800 },
    });
    return p.context;
  }

  /**
   * A fresh page for this call, in the requested profile's context. Page
   * creation does not trigger login — that's demand-driven via `requireAuth`,
   * so a public call always gets a usable page even when the configured
   * credential is broken. When `requireAuth` is set, the profile's login
   * pre-step runs (once per profile) before returning.
   */
  private async ensurePage(
    opts: EnsurePageOptions = {}
  ): Promise<{ page: Page; diag: DiagBuffers; profile: Profile }> {
    const p = this.profile(opts.loginAs);
    if ((opts.requireAuth || opts.loginAs) && !p.loggedIn && !p.loginError) this.assertLoginEnv(p.name);
    await this.ensureContext(p);
    await this.retirePage(p);
    await this.openPage(p, opts.viewport);

    const wasLoggedIn = p.loggedIn;
    // The login pre-step records where it ended as the profile's last URL;
    // after a re-login, "the previous page" is still the one before it.
    const lastUrl = opts.afterRelogin ? p.lastUrl : null;
    if (opts.requireAuth || opts.loginAs) {
      try {
        await this.loginWithRetry(p, opts.viewport);
        if (lastUrl) p.lastUrl = lastUrl;
      } catch (err) {
        if (!opts.afterRelogin) throw err;
        throw new Error(
          `The session was signed out and the automatic re-login failed: ${errMessage(err)} ` +
            "Not retried again — fix the login, then call reset_login."
        );
      }
    }
    // A login retried on a fresh context replaced the page.
    const page = p.page!;
    const diag = p.diag!;

    // Watch this call's first navigation for a signed-out session — when the
    // call needs auth and the session predates it (a login that just ran is
    // not an expired one), or when this IS the one retry after a re-login.
    const login = this.loginFor(p.name);
    if (
      opts.requireAuth &&
      login &&
      p.loggedIn &&
      this.config.autoRelogin !== false &&
      (wasLoggedIn || opts.afterRelogin)
    ) {
      this.authWatch.set(page, {
        profile: p.name,
        login,
        mark: diag.requests.length,
        mode: opts.afterRelogin ? "afterRelogin" : p.reloginFutile ? "futile" : "relogin",
        ...(opts.isPublicUrl ? { isPublicUrl: opts.isPublicUrl } : {}),
      });
    }

    return { page, diag, profile: p };
  }

  /** A new page in the profile's context: diagnostics attached, viewport set, sessionStorage seeded. */
  private async openPage(p: Profile, viewport?: { width: number; height: number }): Promise<Page> {
    const page = await p.context!.newPage();
    p.diag = this.attach(page);
    p.page = page;
    // A blank page: nothing to re-lay out yet (a mid-flow resize settles; see resizeAndSettle).
    if (viewport) await page.setViewportSize(viewport);
    if (p.sessionSnapshot) {
      // Seed only an EMPTY sessionStorage on the app's origin, so later
      // navigations in this page keep whatever the app wrote meanwhile.
      await page.addInitScript((snap: { origin: string; entries: [string, string][] }) => {
        try {
          if (location.origin !== snap.origin || sessionStorage.length > 0) return;
          for (const [k, v] of snap.entries) sessionStorage.setItem(k, v);
        } catch {
          /* storage blocked — nothing to seed */
        }
      }, p.sessionSnapshot);
    }
    return page;
  }

  /**
   * Resize the page, then wait for the layout to follow: until the page sees
   * the new width, two animation frames (resize events fire at the next
   * frame, and a framework re-renders after them), then until the DOM has
   * been still for 300 ms (a debounced resize handler), at most 1.5 s in all.
   * A measure taken straight after setViewportSize described the previous
   * width, one step behind.
   */
  private async resizeAndSettle(page: Page, viewport: { width: number; height: number }): Promise<void> {
    await page.setViewportSize(viewport);
    await page
      .evaluate(
        ({ w, quietMs, maxMs }) =>
          new Promise<void>((resolve) => {
            const start = performance.now();
            let last = performance.now();
            const observer = new MutationObserver(() => (last = performance.now()));
            const done = () => {
              observer.disconnect();
              resolve();
            };
            setTimeout(done, maxMs);
            const frame = () => new Promise((r) => requestAnimationFrame(() => r(undefined)));
            void (async () => {
              while (innerWidth !== w && performance.now() - start < 1000) await frame();
              await frame();
              await frame();
              last = performance.now();
              observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
              const tick = () => (performance.now() - last >= quietMs ? done() : setTimeout(tick, 50));
              tick();
            })();
          }),
        { w: viewport.width, quietMs: 300, maxMs: 1500 }
      )
      .catch(() => {
        /* page navigating or closed — nothing to wait for */
      });
  }

  /** Snapshot the profile's current page's sessionStorage + URL, then close it. */
  private async retirePage(p: Profile): Promise<void> {
    const page = p.page;
    p.page = null;
    p.diag = null;
    if (!page || page.isClosed()) return;
    await this.snapshotSession(p, page);
    await page.close().catch(() => {});
  }

  private async snapshotSession(p: Profile, page: Page): Promise<void> {
    try {
      const url = page.url();
      if (/^https?:/.test(url)) p.lastUrl = url;
      const origin = new URL(url).origin;
      if (origin !== new URL(this.baseUrl).origin) return;
      const entries = await page.evaluate(() => Object.entries(sessionStorage) as [string, string][]);
      p.sessionSnapshot = { origin, entries };
    } catch {
      /* about:blank, closed, or cross-origin — keep the previous snapshot */
    }
  }

  /**
   * Run the profile's login pre-step once, on demand. A login that fails is
   * tried once more on a fresh context (no cookies, no storage): a profile's
   * stale half-signed-in state, where the app skips or breaks its login form,
   * is the usual cause, and reset_login used to be the only way out. When that
   * fails too, the error is remembered (instead of retrying a broken
   * credential on every call) and surfaced to authed calls only — public
   * calls never consult it — until reset_login. On failure we deliberately
   * DON'T tear the browser down: that would blank public routes too.
   */
  private async loginWithRetry(p: Profile, viewport?: { width: number; height: number }): Promise<void> {
    const login = this.loginFor(p.name);
    if (p.loggedIn || !login) return;
    if (p.loginError) {
      throw new Error(
        `Login${p.name === DEFAULT_PROFILE ? "" : ` as "${p.name}"`} is unavailable: ${p.loginError} ` +
          `Fix browser.${p.name === DEFAULT_PROFILE ? "login" : `profiles.${p.name}`}/credentials and call ` +
          `reset_login to retry. Public routes are still checkable — pass "public": true to skip login.`
      );
    }
    try {
      await this.attemptLogin(p, login);
      return;
    } catch {
      /* one more try, on a fresh context */
    }
    await p.page?.close().catch(() => {});
    await p.context?.close().catch(() => {});
    Object.assign(p, { context: null, page: null, diag: null, sessionSnapshot: null });
    await this.ensureContext(p);
    await this.openPage(p, viewport);
    try {
      await this.attemptLogin(p, login);
    } catch (err) {
      const message = `${errMessage(err)} Tried twice; the second time on a fresh browser context (no cookies or storage).`;
      p.loginError = message;
      throw new Error(message);
    }
  }

  private async attemptLogin(p: Profile, login: BrowserLoginConfig): Promise<void> {
    await this.performLogin(p.page!, login);
    p.loggedIn = true;
    p.landingUrl = /^https?:/.test(p.page!.url()) ? p.page!.url() : null;
    // The token the login wrote to sessionStorage must reach later pages.
    await this.snapshotSession(p, p.page!);
    await this.observeIdentity(p, p.page!);
  }

  /** Whether a `browser.login` flow is configured at all. */
  get loginConfigured(): boolean {
    return !!this.config.login;
  }

  /**
   * Login state for server_info: configured, logged in, or stuck on an error —
   * per profile — and who each is signed in as (`account`: the login email
   * from config/env, plus the app's user as last read from storage).
   */
  loginState(): {
    configured: boolean;
    loggedIn: boolean;
    browserLaunched: boolean;
    error?: string;
    account?: SignedInAs;
    profiles?: Array<{ name: string; loggedIn: boolean; error?: string; account: SignedInAs }>;
  } {
    const d = this.profiles.get(DEFAULT_PROFILE);
    const named = Object.keys(this.config.profiles ?? {}).map((name) => {
      const p = this.profiles.get(name);
      return {
        name,
        loggedIn: !!p?.loggedIn,
        ...(p?.loginError ? { error: p.loginError } : {}),
        account: this.describeSignedIn(name, p?.identity ?? null, { lastKnown: true }),
      };
    });
    return {
      configured: !!this.config.login,
      loggedIn: !!d?.loggedIn,
      browserLaunched: !!this.browser,
      ...(d?.loginError ? { error: d.loginError } : {}),
      ...(this.config.login ? { account: this.describeSignedIn(DEFAULT_PROFILE, d?.identity ?? null, { lastKnown: true }) } : {}),
      ...(named.length ? { profiles: named } : {}),
    };
  }

  /**
   * Read the app's signed-in user from the page's storage (when the page is on
   * the app's origin) and remember it on the profile. When it can't be read,
   * returns why (a string) and keeps the profile's previous observation.
   */
  private async observeIdentity(p: Profile, page: Page): Promise<ObservedIdentity | string> {
    try {
      if (page.isClosed()) return "the page was closed";
      const url = page.url();
      if (!/^https?:/.test(url)) return `the page ended on ${url}`;
      const origin = new URL(url).origin;
      if (origin !== new URL(this.baseUrl).origin) return `the page ended on ${origin}, not the app's origin`;
      const observed: ObservedIdentity = {
        ...extractIdentity(await readStorageEntries(page)),
        observedAt: new Date().toISOString(),
        url,
      };
      p.identity = observed;
      return observed;
    } catch (err) {
      return `storage could not be read (${errMessage(err).split("\n")[0]})`;
    }
  }

  /**
   * Who a profile is signed in as: the login email (config/env), login state,
   * and the app's user from `observed` (this call's read, or — with
   * `lastKnown` — the profile's last read, dated).
   */
  private describeSignedIn(
    name: string,
    observed: ObservedIdentity | string | null,
    opts: { loginSkipped?: boolean; lastKnown?: boolean } = {}
  ): SignedInAs {
    const login = name === DEFAULT_PROFILE ? this.config.login : this.config.profiles?.[name];
    const p = this.profiles.get(name);
    const acct = loginAccount(login);
    const seen = observed && typeof observed === "object" ? observed : undefined;
    const app = seen?.user;
    const mismatch = !!(acct.loginEmail && app?.email && acct.loginEmail.toLowerCase() !== app.email.toLowerCase());
    const imp = seen?.impersonating;

    const parts: string[] = [];
    if (!login) parts.push("no login configured for this profile");
    else if (acct.loginEmail) parts.push(`login: ${acct.loginEmail} (${acct.loginEmailFrom})`);
    else parts.push(`login email unknown${acct.loginEmailFrom ? ` (${acct.loginEmailFrom})` : ""}`);
    if (opts.loginSkipped) parts.push("login skipped (public call)");
    if (seen) {
      parts.push(
        app
          ? `app user: ${describeUser(app)}${mismatch ? " — NOT the login email" : ""}`
          : "app user: none found in localStorage/sessionStorage"
      );
      if (imp) parts.push(`${imp.active ? "impersonating" : `impersonation state (${imp.phase ?? "inactive"})`}: ${describeUser(imp.as)}`);
    } else if (typeof observed === "string") {
      parts.push(`app user not read: ${observed}`);
    } else if (opts.lastKnown) {
      parts.push("app user not read yet (no runtime call on this profile)");
    }

    return {
      profile: name,
      loginConfigured: !!login,
      loggedIn: !!p?.loggedIn,
      ...(opts.loginSkipped ? { loginSkipped: true } : {}),
      ...acct,
      ...(app ? { app } : {}),
      ...(seen?.alsoFound ? { alsoFound: seen.alsoFound } : {}),
      ...(seen && (app || imp) ? { impersonating: imp ?? false } : {}),
      ...(typeof observed === "string" ? { appUnread: observed } : {}),
      ...(seen && opts.lastKnown ? { observedAt: seen.observedAt } : {}),
      ...(mismatch ? { mismatch: true } : {}),
      summary: parts.join("; "),
    };
  }

  /**
   * Who `loginAs` (default profile when omitted) is signed in as, from the
   * page its last call used — for tools that drive the page via withPage.
   */
  signedInAs(loginAs?: string, opts: { loginSkipped?: boolean } = {}): SignedInAs {
    const name = loginAs ?? DEFAULT_PROFILE;
    return this.describeSignedIn(name, this.lastObservation.get(name) ?? null, opts);
  }

  /** This session's most recent per-call identity read, per profile (string = why unread). */
  private lastObservation = new Map<string, ObservedIdentity | string>();

  /** Observe identity at the end of a call and remember it as that call's answer. */
  private async endOfCallIdentity(p: Profile, page: Page, loginSkipped: boolean): Promise<SignedInAs> {
    const observed = await this.observeIdentity(p, page);
    this.lastObservation.set(p.name, observed);
    return this.describeSignedIn(p.name, observed, { loginSkipped });
  }

  /**
   * Force-reset auth: drop the page AND context (clearing cookies + storage)
   * of one profile (`loginAs`) or of every profile, clear a stuck login error,
   * then — if `relogin` — run that login flow again immediately. The in-session
   * equivalent of restarting the server, without losing the browser process.
   */
  async resetLogin(opts: { relogin?: boolean; loginAs?: string } = {}): Promise<{ loggedIn: boolean; error?: string }> {
    return this.exclusive("reset_login", () => this.resetLoginNow(opts));
  }

  private async resetLoginNow(opts: { relogin?: boolean; loginAs?: string }): Promise<{ loggedIn: boolean; error?: string }> {
    const names = opts.loginAs ? [opts.loginAs] : [...this.profiles.keys()];
    if (opts.loginAs) this.loginFor(opts.loginAs); // validate before tearing anything down
    for (const name of names) await this.dropProfile(name);

    const target = opts.loginAs ?? DEFAULT_PROFILE;
    if (!this.loginFor(target)) return { loggedIn: false };

    if (opts.relogin) {
      try {
        const { profile } = await this.ensurePage({ requireAuth: true, loginAs: opts.loginAs });
        return { loggedIn: profile.loggedIn };
      } catch {
        const p = this.profiles.get(target);
        return { loggedIn: false, error: p?.loginError ?? "login failed" };
      }
    }
    return { loggedIn: false };
  }

  /**
   * Where `loginAs`'s login landed — the app's own page for that account,
   * e.g. a role's dashboard with the account's id in its path — and the app
   * user id its storage holds, signing in first when the profile has not yet.
   * Route resolution fills a route's id segments from the landing URL, so
   * `/coach/:id` opens the signed-in coach's own page rather than `/coach/1`.
   * Empty when no login is configured or the login fails (the call that
   * follows reports the login error).
   */
  async accountContext(loginAs?: string): Promise<{ landingUrl?: string; userId?: string }> {
    return this.exclusive("sign-in", async () => {
      const name = loginAs ?? DEFAULT_PROFILE;
      if (!this.loginFor(name)) return {};
      const p = this.profile(name);
      if (!p.loggedIn && !p.loginError) {
        try {
          await this.ensurePage({ requireAuth: true, loginAs });
        } catch {
          return {};
        }
      }
      const id = p.identity?.user?.id;
      return {
        ...(p.landingUrl ? { landingUrl: p.landingUrl } : {}),
        ...(id != null && id !== "" ? { userId: String(id) } : {}),
      };
    });
  }

  /** Close a profile's page and context (cookies + storage) and forget it. */
  private async dropProfile(name: string): Promise<void> {
    const p = this.profiles.get(name);
    if (!p) return;
    await p.page?.close().catch(() => {});
    await p.context?.close().catch(() => {});
    this.profiles.delete(name);
  }

  /**
   * Run one authenticated call; if its first navigation finds the session
   * signed out (SignedOutError), sign in again — the profile's context is
   * dropped, exactly as reset_login does, so no stale cookie or token
   * survives — and run the call ONCE more. The second run's navigation is
   * watched too, but never throws: a page that still looks signed out comes
   * back with a warning (see checkSignedOut). Never a loop. A login flow that
   * cannot complete throws from the second run.
   */
  private async withAutoRelogin<T>(
    opts: PageOptions,
    run: (afterRelogin: boolean) => Promise<T>
  ): Promise<{ result: T; reloggedIn?: true; reloginReason?: string }> {
    const name = opts.loginAs ?? DEFAULT_PROFILE;
    this.lastRelogin.delete(name);
    this.lastWarning.delete(name);
    try {
      return { result: await run(false) };
    } catch (err) {
      if (!(err instanceof SignedOutError)) throw err;
      // Keep where the profile last was: a flow that starts "on the current page" reopens it.
      const lastUrl = this.profiles.get(name)?.lastUrl ?? null;
      await this.dropProfile(name);
      this.profile(name).lastUrl = lastUrl;
      const result = await run(true);
      this.lastRelogin.set(name, err.reason);
      return { result, reloggedIn: true, reloginReason: err.reason };
    }
  }

  /**
   * `{ reloggedIn: true, reloginReason }` when `loginAs`'s most recent call
   * found the session signed out and signed in again, plus
   * `{ stillSignedOut: true, warning }` when its page still looked signed out
   * — for tools that drive the page via withPage. Empty otherwise.
   */
  reloginInfo(loginAs?: string): { reloggedIn?: true; reloginReason?: string; stillSignedOut?: true; warning?: string } {
    const name = loginAs ?? DEFAULT_PROFILE;
    const reason = this.lastRelogin.get(name);
    const warning = this.lastWarning.get(name);
    return {
      ...(reason ? { reloggedIn: true as const, reloginReason: reason } : {}),
      ...(warning ? { stillSignedOut: true as const, warning } : {}),
    };
  }

  /** `{ stillSignedOut: true, warning }` when this call's page still looked signed out; empty otherwise. */
  private stillSignedOut(page: Page): { stillSignedOut?: true; warning?: string } {
    const warning = this.signedOutWarning.get(page);
    return warning ? { stillSignedOut: true, warning } : {};
  }

  /**
   * After an authed call's first navigation: is the session signed out? One
   * shot per page. Two signals, either is enough:
   *  - the page ended on the login page (`browser.login.url`) though the call
   *    asked for another URL — not counted for the app's root or a page the
   *    caller says is public, which apps send to their landing page whether
   *    signed in or not;
   *  - the navigation's real (un-stubbed) API calls answered 401 — all of
   *    them, or at least two that are at least half of them.
   * On a signal: throws SignedOutError when the call may still sign in again.
   * When it already did (and the login succeeded), or an earlier re-login on
   * this session did not clear the signal, nothing is thrown: the page gets a
   * warning for the result (`stillSignedOut`). What is remembered depends on
   * the signal: 401s mark the whole profile (later calls do not sign in again
   * for them), the login-page signal only that route (a page this account may
   * not open says nothing about the rest of the session).
   */
  private checkSignedOut(page: Page, requested: string): void {
    const watch = this.authWatch.get(page);
    if (!watch) return;
    this.authWatch.delete(page);
    const found = this.signedOutReason(page, watch, requested);
    if (!found) return;
    const profile = this.profiles.get(watch.profile);
    const routeKnownFutile = found.route != null && !!profile?.futileRoutes.has(found.route);
    if (watch.mode === "relogin" && !routeKnownFutile) throw new SignedOutError(found.reason);
    if (watch.mode === "afterRelogin" && profile) {
      if (found.route != null) profile.futileRoutes.add(found.route);
      else profile.reloginFutile = true;
    }
    const where = watch.profile === DEFAULT_PROFILE ? "browser.login" : `browser.profiles.${watch.profile}`;
    const causes =
      "Likely causes: this account has no access to these calls or this page (expected for a restricted role), " +
      "or the app is rejecting the session. If the session really is broken, call reset_login (it also re-enables " +
      "automatic re-login for this profile).";
    const later =
      found.route != null
        ? "later calls to this page on this session will report this without signing in again (other pages still do)."
        : "later calls on this session will report this without signing in again.";
    this.signedOutWarning.set(
      page,
      watch.mode === "afterRelogin"
        ? `Signed in again, but the page still looks signed out: ${found.reason}. The ${where} login flow ran and passed ` +
          `its success check, so the login worked. ${causes} Not retried; ${later}`
        : `The page looks signed out: ${found.reason}. An earlier automatic re-login on this session succeeded without ` +
          `clearing this, so no login was attempted this time. ${causes}`
    );
  }

  /**
   * Why the page looks signed out, or undefined. `route` is set when the only
   * signal is landing on the login page: the requested route, for remembering
   * that this page bounces this account.
   */
  private signedOutReason(page: Page, watch: AuthWatch, requested: string): { reason: string; route?: string } | undefined {
    const route = (u: URL) =>
      u.origin + u.pathname.replace(/\/+$/, "") + (u.hash.startsWith("#/") ? u.hash.split("?")[0].replace(/\/+$/, "") : "");
    let urlReason: string | undefined;
    let routeKey: string | undefined;
    try {
      const loginUrl = new URL(toAbsoluteUrl(this.baseUrl, watch.login.url));
      const here = new URL(page.url());
      const target = new URL(requested);
      const root = new URL(this.baseUrl);
      const isRoot = route(target) === route(new URL(root.origin + root.pathname));
      if (
        route(here) === route(loginUrl) &&
        route(target) !== route(loginUrl) &&
        !isRoot &&
        !safeTest(watch.isPublicUrl, requested)
      ) {
        urlReason = `${target.pathname}${target.hash.startsWith("#/") ? target.hash : ""} ended on the login page (${here.pathname}${here.hash.startsWith("#/") ? here.hash.split("?")[0] : ""})`;
        routeKey = route(target);
      }
    } catch {
      /* about:blank or an unparsable URL — no URL signal */
    }
    let apiReason: string | undefined;
    const diag = this.diagByPage.get(page);
    if (diag) {
      const answered = diag.requests.slice(watch.mark).filter((r) => isApiRequest(r) && !r.mocked && r.status != null);
      const unauthorized = answered.filter((r) => r.status === 401);
      const n = unauthorized.length;
      if (n > 0 && (n === answered.length || (n >= 2 && n * 2 >= answered.length))) {
        const paths = [...new Set(unauthorized.map((r) => `${r.method} ${pathOf(r.url)}`))];
        apiReason = `${n} of ${answered.length} API call(s) answered 401 (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""})`;
      }
    }
    if (urlReason) return { reason: urlReason, ...(apiReason ? {} : { route: routeKey }) };
    return apiReason ? { reason: apiReason } : undefined;
  }

  /**
   * Run a login flow on `page`. A success check (selector or URL) keeps us
   * from proceeding before the auth round-trip persists.
   */
  private async performLogin(page: Page, login: BrowserLoginConfig): Promise<void> {
    const url = toAbsoluteUrl(this.baseUrl, login.url);
    const diag = this.diagByPage.get(page);
    const mark = diag
      ? { requests: diag.requests.length, failed: diag.failedRequests.length, console: diag.consoleErrors.length }
      : null;
    try {
      await this.navigate(page, url, "quiet");
      for (const action of login.actions) {
        await runAction(page, resolveSecrets(action as FlowAction));
      }
      if (login.successSelector) {
        await page.waitForSelector(login.successSelector, { timeout: login.successTimeoutMs ?? 15_000 });
      }
      if (login.successUrlIncludes) {
        const needle = login.successUrlIncludes;
        await page.waitForURL((u) => u.toString().includes(needle), { timeout: login.successTimeoutMs ?? 15_000 });
      }
      // Let the auth token settle into storage before the first real navigation.
      await page.waitForTimeout(500);
    } catch (err) {
      // Say where the login stopped: the URL, the page title, and a screenshot
      // of that state — a bare selector timeout sent agents to wrong theories.
      const where = await this.describeFailedPage(page, "login-failed");
      // The page's own traffic during the login usually names the cause (the
      // backend is down, the server refused, CORS, nothing was submitted).
      let cause = "";
      if (diag && mark) {
        await this.settlePending(diag).catch(() => {});
        cause = explainLoginFailure(
          {
            requests: diag.requests.slice(mark.requests),
            failedRequests: diag.failedRequests.slice(mark.failed),
            consoleErrors: diag.consoleErrors.slice(mark.console),
          },
          this.baseUrl
        );
      }
      throw new Error(
        `Login pre-step failed (${errMessage(err).split("\n")[0]}). ${where} ` +
          (cause || "Check browser.login selectors, success check, and credentials.")
      );
    }
  }

  /** `Stopped at <url> "<title>" (screenshot: <path>)` for an error message. */
  private async describeFailedPage(page: Page, stem: string): Promise<string> {
    const url = (() => {
      try {
        return page.url();
      } catch {
        return "(unknown)";
      }
    })();
    const title = await page.title().catch(() => "");
    let shot = "";
    try {
      const file = await this.screenshotFile(stem);
      await page.screenshot({ path: file });
      shot = ` (screenshot: ${file})`;
    } catch {
      /* page gone — no screenshot */
    }
    return `Stopped at ${url}${title ? ` "${title}"` : " (no <title>)"}${shot}.`;
  }

  /**
   * Navigate to a URL and capture a screenshot plus runtime diagnostics
   * (console errors/warnings, uncaught exceptions, failed + all network requests).
   */
  async capture(url: string, opts: CaptureOptions = {}): Promise<CaptureResult> {
    return this.exclusive(`capture ${pathOf(url)}`, async () => {
      const { result, ...relogin } = await this.withAutoRelogin(opts, (afterRelogin) =>
        this.captureOnce(url, opts, afterRelogin)
      );
      return { ...result, ...relogin };
    });
  }

  private async captureOnce(url: string, opts: CaptureOptions, afterRelogin: boolean): Promise<CaptureResult> {
    // Validate stubs before any browser work, so a typo fails fast.
    const router = mockRouter(opts.mockApi, this.workspaceRoot);
    const bodies = bodyCapture(opts.captureBodies);
    const measures = measureTargets(opts.measure, opts.measureProperties);
    const { page, diag, profile } = await this.ensurePage({
      requireAuth: opts.requireAuth !== false,
      loginAs: opts.loginAs,
      viewport: opts.viewport,
      isPublicUrl: opts.isPublicUrl,
      afterRelogin,
    });
    // Stubs and body capture go on AFTER login (login traffic is real, and is
    // never captured) and come off when the call ends, even if it throws.
    try {
      if (router) await router.install(page, (req) => this.markMocked(diag, req));
      diag.bodyCapture = bodies ?? null;
      return await this.captureOnPage(page, diag, profile, url, opts, router, bodies, measures);
    } finally {
      diag.bodyCapture = null;
      await router?.uninstall();
    }
  }

  private async captureOnPage(
    page: Page,
    diag: DiagBuffers,
    profile: Profile,
    url: string,
    opts: CaptureOptions,
    router: MockRouter | undefined,
    bodies: BodyCapture | undefined,
    measures: ReturnType<typeof measureTargets>
  ): Promise<CaptureResult> {
    // Record buffer positions so we report only THIS call's diagnostics, not
    // everything accumulated on the shared page since login.
    const mark = this.markDiag(diag);
    const actx = this.actionContext();

    const start = Date.now();
    let pendingRequests: string[] | undefined;
    try {
      pendingRequests = await this.navigate(page, url, opts.waitUntil);
    } catch (err) {
      // Signed out: the caller signs in again and retries.
      if (err instanceof SignedOutError) throw err;
      // A nav timeout still leaves a renderable page; record it and continue so
      // the agent gets a screenshot + whatever diagnostics accumulated.
      diag.pageErrors.push(`Navigation issue: ${errMessage(err)}`);
    }

    // Run any actions BEFORE settle/screenshot so the mutations they trigger
    // (and the network calls those mutations make) fall inside this call's
    // buffer slice. A failed action is reported, not thrown — the screenshot
    // still captures whatever state was reached.
    const performed: string[] = [];
    let actionError: string | undefined;
    const measurements: Measurement[] = [];
    for (const action of opts.actions || []) {
      try {
        const out = await runAction(page, action, actx);
        if (out?.measurement) measurements.push(out.measurement);
        performed.push(describeAction(action, out?.detail));
      } catch (err) {
        actionError = errMessage(err);
        break;
      }
    }
    // Let the requests those actions fired land in this call's slice.
    if (opts.actions?.length && (opts.waitUntil ?? "quiet") === "quiet") {
      pendingRequests = (await this.waitForQuiet(page)) ?? pendingRequests;
    }

    if (opts.settleMs) await page.waitForTimeout(opts.settleMs);
    // Read-only measurements requested for the settled page (check_page / render_component `measure`).
    for (const target of measures) {
      const out = await runAction(page, { type: "measure", ...target }).catch((err) => {
        actionError ??= `measure ${target.selector}: ${errMessage(err)}`;
        return undefined;
      });
      if (out?.measurement) measurements.push(out.measurement);
    }
    const viewport = page.viewportSize() ?? undefined;

    const screenshotPath = await this.screenshotFile(opts.label || "capture");
    const buffer = await page.screenshot({
      path: screenshotPath,
      fullPage: opts.fullPage ?? false,
    });

    const title = await page.title().catch(() => "");
    const durationMs = Date.now() - start;

    // Ensure body summaries for this call's requests have resolved before slicing.
    await this.settlePending(diag);

    const consoleErrors = diag.consoleErrors.slice(mark.ce);
    const consoleWarnings = diag.consoleWarnings.slice(mark.cw);
    const pageErrors = diag.pageErrors.slice(mark.pe);
    const failedRequests = diag.failedRequests.slice(mark.fr);
    const requests = diag.requests.slice(mark.rq);
    const signedInAs = await this.endOfCallIdentity(profile, page, opts.requireAuth === false);

    return {
      url,
      finalUrl: currentUrl(page),
      title,
      screenshotPath,
      screenshotBase64: buffer.toString("base64"),
      consoleErrors,
      consoleWarnings,
      pageErrors,
      failedRequests,
      requests,
      performed,
      actionError,
      ...(pendingRequests?.length ? { pendingRequests } : {}),
      ...(measurements.length ? { measurements } : {}),
      ...(viewport ? { viewport } : {}),
      ...(router ? { mockApi: router.report(requests) } : {}),
      ...(bodies ? { captureBodies: bodies.report(requests) } : {}),
      signedInAs,
      ...this.stillSignedOut(page),
      clean:
        consoleErrors.length === 0 &&
        pageErrors.length === 0 &&
        failedRequests.length === 0,
      durationMs,
    };
  }

  /** Flag the entry of a request a stub fulfilled. */
  private markMocked(diag: DiagBuffers, req: object): void {
    diag.mocked.add(req);
    const entry = diag.byRequest.get(req);
    if (entry) entry.mocked = true;
  }

  private actionContext(): ActionContext {
    return { baseDir: this.workspaceRoot };
  }

  /**
   * Navigate `page` and wait per `waitUntil` (default `quiet`). `quiet` waits for
   * `load`, then for a bounded window with no short-lived request in flight —
   * streams (SSE, websockets), long-polls and `browser.idleIgnore` URLs never
   * hold it open. Returns the requests still in flight when the bounded window
   * gave up (not an error: the page rendered). A failed goto throws with the
   * in-flight list appended, so a stall names its cause.
   */
  async navigate(page: Page, url: string, waitUntil: WaitUntil = "quiet"): Promise<string[] | undefined> {
    const timeout = this.config.navigationTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
    try {
      await page.goto(url, { waitUntil: waitUntil === "quiet" ? "load" : waitUntil, timeout });
    } catch (err) {
      const diag = this.diagByPage.get(page);
      const inflight = diag ? describeInflight(diag.inflight.values(), Date.now()) : [];
      throw new Error(
        `${errMessage(err).split("\n")[0]}` +
          (inflight.length ? ` Still in flight: ${inflight.join("; ")}.` : "") +
          (waitUntil === "networkidle"
            ? ` networkidle never settles while a stream is open — use waitUntil "quiet" (the default).`
            : "")
      );
    }
    const pending = waitUntil === "quiet" ? await this.waitForQuiet(page) : undefined;
    this.checkSignedOut(page, url);
    return pending;
  }

  /**
   * Wait until no blocking request has been in flight for `quietMs`, bounded by
   * `maxMs`. Returns the in-flight list when the bound was hit, else undefined.
   */
  private async waitForQuiet(page: Page): Promise<string[] | undefined> {
    const diag = this.diagByPage.get(page);
    if (!diag) return undefined;
    const opts = this.quietOptions();
    const start = Date.now();
    let quietSince = Date.now();
    while (Date.now() - start < opts.maxMs) {
      const now = Date.now();
      if (blockingRequests(diag.inflight.values(), now, opts).length > 0) quietSince = now;
      else if (now - quietSince >= opts.quietMs) return undefined;
      await page.waitForTimeout(50).catch(() => {});
      if (page.isClosed()) return undefined;
    }
    const now = Date.now();
    return describeInflight(blockingRequests(diag.inflight.values(), now, opts), now);
  }

  private quietOptions(): QuietOptions {
    return {
      quietMs: this.config.quietMs ?? DEFAULT_QUIET.quietMs,
      maxMs: this.config.quietMaxMs ?? DEFAULT_QUIET.maxMs,
      longPollMs: this.config.longPollMs ?? DEFAULT_QUIET.longPollMs,
    };
  }

  /**
   * Run an arbitrary function against the shared page, ensuring the page (and
   * the login pre-step) exist first. This is the low-level escape hatch for
   * tools that need to drive the page directly — e.g. inspect_rendered_page
   * evaluates React/Vue internals — without duplicating the capture/screenshot
   * machinery. State (auth, SPA navigation) persists exactly as with capture().
   */
  async withPage<T>(
    fn: (page: Page) => Promise<T>,
    opts: PageOptions = {}
  ): Promise<T> {
    return (await this.withPageDetailed(fn, opts)).result;
  }

  /**
   * withPage plus who the page was signed in as and whether it signed in
   * again — read while still holding the browser, so a call queued behind
   * this one cannot replace them first.
   */
  async withPageDetailed<T>(
    fn: (page: Page) => Promise<T>,
    opts: PageOptions = {}
  ): Promise<{ result: T; signedInAs: SignedInAs } & ReturnType<BrowserSession["reloginInfo"]>> {
    // `fn` must not call another BrowserSession method that holds the browser (capture, runFlow, withPage): it would wait for itself.
    return this.exclusive("page", async () => {
      const { result } = await this.withAutoRelogin(opts, async (afterRelogin) => {
        const { page, profile } = await this.ensurePage({ ...opts, requireAuth: opts.requireAuth !== false, afterRelogin });
        try {
          return await fn(page);
        } finally {
          // Who the page was signed in as, for the caller's signedInAs().
          this.lastObservation.set(profile.name, await this.observeIdentity(profile, page));
          const warning = this.signedOutWarning.get(page);
          if (warning) this.lastWarning.set(profile.name, warning);
        }
      });
      return { result, signedInAs: this.signedInAs(opts.loginAs), ...this.reloginInfo(opts.loginAs) };
    });
  }

  /**
   * Drive a sequence of steps against a SINGLE persistent page, so form state,
   * cookies, and SPA navigation carry across steps (fill → submit → next screen).
   * Each step optionally navigates, runs actions, then screenshots. Diagnostics
   * are sliced per-step. On a failed action the step is screenshotted in its
   * broken state and the flow stops (unless the step sets continueOnError).
   */
  async runFlow(
    steps: ResolvedFlowStep[],
    opts: FlowOptions = {}
  ): Promise<FlowStepResult[]> {
    return (await this.runFlowDetailed(steps, opts)).steps;
  }

  /**
   * runFlow plus the flow-level facts: who the page was signed in as at the
   * end, and what `mockApi` stubs did across all steps. Stubs are installed
   * after login and removed when the flow ends, even on error.
   */
  async runFlowDetailed(
    steps: ResolvedFlowStep[],
    opts: FlowOptions = {}
  ): Promise<FlowResult> {
    return this.exclusive(`flow of ${steps.length} step(s)`, async () => {
      const { result, ...relogin } = await this.withAutoRelogin(opts, (afterRelogin) =>
        this.runFlowOnce(steps, opts, afterRelogin)
      );
      return { ...result, ...relogin };
    });
  }

  private async runFlowOnce(steps: ResolvedFlowStep[], opts: FlowOptions, afterRelogin: boolean): Promise<FlowResult> {
    const router = mockRouter(opts.mockApi, this.workspaceRoot);
    const bodies = bodyCapture(opts.captureBodies);
    // One fresh page for the whole flow, logged in as the requested profile
    // (requireAuth:false for a public flow). Steps share it.
    const { page, diag, profile } = await this.ensurePage({
      requireAuth: opts.requireAuth !== false,
      loginAs: opts.loginAs,
      viewport: opts.viewport,
      isPublicUrl: opts.isPublicUrl,
      afterRelogin,
    });
    const flowMark = this.markDiag(diag);
    try {
      if (router) await router.install(page, (req) => this.markMocked(diag, req));
      diag.bodyCapture = bodies ?? null;
      const results = await this.runFlowSteps(page, diag, profile, steps, opts);
      await this.settlePending(diag);
      const signedInAs = await this.endOfCallIdentity(profile, page, opts.requireAuth === false);
      return {
        steps: results,
        signedInAs,
        ...this.stillSignedOut(page),
        ...(router ? { mockApi: router.report(diag.requests.slice(flowMark.rq)) } : {}),
        ...(bodies ? { captureBodies: bodies.report(diag.requests.slice(flowMark.rq)) } : {}),
      };
    } finally {
      diag.bodyCapture = null;
      await router?.uninstall();
    }
  }

  private async runFlowSteps(
    page: Page,
    diag: DiagBuffers,
    profile: Profile,
    steps: ResolvedFlowStep[],
    opts: { settleMs?: number; waitUntil?: WaitUntil }
  ): Promise<FlowStepResult[]> {
    const results: FlowStepResult[] = [];

    // The page is fresh. A flow that starts by acting "on the current page"
    // reopens the previous call's URL — from a clean load, so its in-page
    // state (an open modal, a typed-in form) is NOT carried over.
    if (steps.length && !steps[0].url) {
      if (!profile.lastUrl) {
        throw new Error(
          "The first step has no navigation target and there is no previous page to act on — " +
            "give it a component, route or url."
        );
      }
      steps = [{ ...steps[0], url: profile.lastUrl, reopened: true }, ...steps.slice(1)];
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const result = await this.runFlowStep(page, diag, step, i, opts.settleMs, opts.waitUntil);
      results.push(result);
      if (result.error && !step.continueOnError) break;
    }

    return results;
  }

  /** Run one flow step: navigate, act, settle, screenshot, slice diagnostics. */
  private async runFlowStep(
    page: Page,
    diag: DiagBuffers,
    step: ResolvedFlowStep,
    index: number,
    defaultSettleMs?: number,
    defaultWaitUntil?: WaitUntil
  ): Promise<FlowStepResult> {
    const mark = this.markDiag(diag);
    const performed: string[] = [];
    let error: string | undefined;
    let pendingRequests: string[] | undefined;
    const waitUntil = step.waitUntil ?? defaultWaitUntil ?? "quiet";

    const measurements: Measurement[] = [];
    let current: FlowAction | undefined;
    try {
      if (step.viewport) await this.resizeAndSettle(page, step.viewport);
      if (step.url) {
        pendingRequests = await this.navigate(page, step.url, waitUntil);
        performed.push(
          step.reopened
            ? `reopened ${step.url} (fresh page — the previous call's in-page state is not carried over)`
            : `navigated to ${step.url}`
        );
      }
      for (const action of step.actions || []) {
        current = action;
        const out = await runAction(page, action, this.actionContext());
        if (out?.measurement) measurements.push(out.measurement);
        performed.push(
          describeAction(action, out?.detail) + (action.revealOf ? ` (to reveal section "${action.revealOf.section}")` : "")
        );
      }
      current = undefined;
      if (step.actions?.length && waitUntil === "quiet") {
        pendingRequests = (await this.waitForQuiet(page)) ?? pendingRequests;
      }
    } catch (err) {
      // Signed out on the flow's first navigation: nothing has been done yet,
      // so the caller signs in again and restarts the flow.
      if (err instanceof SignedOutError) throw err;
      error = errMessage(err);
      const reveal = current?.revealOf;
      if (reveal) {
        error =
          `Revealing section "${reveal.section}" failed: ${error}` +
          (reveal.inferred
            ? " The reveal selector was inferred from the section's value (its switch is a child component's event); " +
              "if the control's label differs, click it with your own action instead of `section`."
            : "");
      }
    }

    const settle = step.settleMs ?? defaultSettleMs;
    if (settle) await page.waitForTimeout(settle);

    let screenshotPath: string | undefined;
    let screenshotBase64: string | undefined;
    if (!step.noScreenshot) {
      screenshotPath = await this.screenshotFile(
        `flow-${String(index + 1).padStart(2, "0")}-${step.label}`
      );
      const buf = await page.screenshot({ path: screenshotPath }).catch(() => null);
      if (buf) screenshotBase64 = buf.toString("base64");
    }

    // Ensure body summaries for this step's requests have resolved before slicing.
    await this.settlePending(diag);

    const consoleErrors = diag.consoleErrors.slice(mark.ce).map((e) => e.text);
    const pageErrors = diag.pageErrors.slice(mark.pe);
    const failedRequests = diag.failedRequests.slice(mark.fr);
    return {
      label: step.label,
      url: step.url,
      finalUrl: currentUrl(page),
      title: await page.title().catch(() => ""),
      performed,
      error,
      ...(step.warning ? { warning: step.warning } : {}),
      screenshotPath,
      screenshotBase64,
      consoleErrors,
      pageErrors,
      failedRequests,
      requestCount: diag.requests.length - mark.rq,
      ...(pendingRequests?.length ? { pendingRequests } : {}),
      ...(measurements.length ? { measurements } : {}),
      // API calls made during THIS step only — the buffer slice since `mark`.
      apiCalls: toApiCalls(diag.requests.slice(mark.rq)),
      clean:
        !error &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0 &&
        failedRequests.length === 0,
    };
  }

  /**
   * Await any in-flight response-body summaries so the diagnostics slice a call
   * is about to read has its bytes/rowCount populated. Swaps in a fresh buffer
   * first, so a promise pushed mid-await isn't dropped when this batch clears.
   */
  private async settlePending(diag: DiagBuffers): Promise<void> {
    if (diag.pending.length === 0) return;
    const batch = diag.pending;
    diag.pending = [];
    await Promise.allSettled(batch);
  }

  /** Current diagnostics buffer positions, for slicing out one call's entries. */
  private markDiag(diag: DiagBuffers) {
    return {
      ce: diag.consoleErrors.length,
      cw: diag.consoleWarnings.length,
      pe: diag.pageErrors.length,
      fr: diag.failedRequests.length,
      rq: diag.requests.length,
    };
  }

  /** Ensure the output dir exists and return a unique screenshot path for `stem`. */
  private async screenshotFile(stem: string): Promise<string> {
    await fs.mkdir(this.outputDirAbs, { recursive: true });
    const safeStem = stem.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.outputDirAbs, `${safeStem}-${this.nextId()}.png`);
  }

  /** Attach console/error/network listeners to a page and return their buffers. */
  private attach(page: Page): DiagBuffers {
    const d: DiagBuffers = {
      consoleErrors: [],
      consoleWarnings: [],
      pageErrors: [],
      failedRequests: [],
      requests: [],
      byUrl: new Map(),
      pending: [],
      inflight: new Map(),
      byRequest: new WeakMap(),
      mocked: new WeakSet(),
      bodyCapture: null,
    };
    this.diagByPage.set(page, d);
    const idleIgnore = this.config.idleIgnore ?? [];
    page.on("console", (msg) => {
      const type = msg.type();
      const entry = { type, text: msg.text() };
      if (type === "error") d.consoleErrors.push(entry);
      else if (type === "warning") d.consoleWarnings.push(entry);
    });
    page.on("pageerror", (err) => d.pageErrors.push(err.message));
    page.on("request", (req) => {
      const entry: NetworkEntry = {
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        ...(d.mocked.has(req) ? { mocked: true } : {}),
      };
      d.requests.push(entry);
      d.byUrl.set(req.url() + req.method(), entry);
      d.byRequest.set(req, entry);
      d.inflight.set(req, {
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
        start: Date.now(),
        longLived: isLongLivedRequest(
          { url: req.url(), resourceType: req.resourceType(), accept: req.headers()["accept"] },
          idleIgnore
        ),
      });
    });
    page.on("requestfinished", (req) => {
      d.inflight.delete(req);
    });
    page.on("response", (res) => {
      // A response that turns out to be a stream never "finishes" — stop
      // counting it against the quiet window as soon as its headers say so.
      const live = d.inflight.get(res.request());
      if (live && /text\/event-stream/i.test(res.headers()["content-type"] || "")) live.longLived = true;
      const entry = d.byUrl.get(res.url() + res.request().method());
      if (!entry) return;
      entry.status = res.status();
      entry.ok = res.ok();

      const headers = res.headers();
      const cl = headers["content-length"];
      if (cl && /^\d+$/.test(cl)) entry.bytes = parseInt(cl, 10);

      // Summarize API JSON bodies so count-level assertions ("1578 rows") don't
      // need a drop to curl. Only API-classified, JSON responses under the size
      // cap. Reading a body is async and can't be awaited from an event handler,
      // so we park the promise and settle it before a call slices diagnostics.
      const contentType = headers["content-type"] || "";
      const summarize =
        isApiRequest(entry) &&
        /\bjson\b/i.test(contentType) &&
        (entry.bytes == null || entry.bytes <= MAX_BODY_SUMMARY_BYTES);
      // The body itself is read only when THIS call's `captureBodies` names it.
      const capture = d.bodyCapture;
      let wanted = !!capture && capture.wants(entry);
      if (wanted && entry.bytes != null && entry.bytes > MAX_BODY_READ_BYTES) {
        capture!.omit(entry, `the response is ${entry.bytes} bytes — over the ${MAX_BODY_READ_BYTES}-byte read limit`);
        wanted = false;
      }
      if (summarize || wanted) {
        const p = res
          .body()
          .then((buf) => {
            if (entry.bytes == null) entry.bytes = buf.length;
            if (summarize && buf.length <= MAX_BODY_SUMMARY_BYTES) {
              const summary = summarizeJsonBody(buf);
              if (summary) Object.assign(entry, summary);
            }
            if (wanted) {
              if (buf.length > MAX_BODY_READ_BYTES) {
                capture!.omit(entry, `the response is ${buf.length} bytes — over the ${MAX_BODY_READ_BYTES}-byte read limit`);
              } else {
                capture!.record(entry, buf, contentType);
              }
            }
          })
          .catch(() => {
            // No body (204/redirect/HEAD), or it was already consumed — the
            // header byte count (if any) still stands.
            if (wanted) capture!.omit(entry, `no response body could be read${entry.status != null ? ` (status ${entry.status})` : ""}`);
          });
        d.pending.push(p);
      }
    });
    page.on("requestfailed", (req) => {
      const live = d.inflight.get(req);
      d.inflight.delete(req);
      // A stream (SSE/websocket) aborted because the page navigated away is
      // the app working as intended, not a failed request.
      if (live?.longLived && /ERR_ABORTED|aborted/i.test(req.failure()?.errorText || "")) return;
      d.failedRequests.push({
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        failure: req.failure()?.errorText || "unknown",
      });
    });
    return d;
  }

  private counter = 0;
  private nextId(): string {
    // Monotonic per-process counter — Date.now()/random are intentionally avoided
    // so screenshot names stay deterministic within a run.
    this.counter += 1;
    return String(this.counter).padStart(3, "0");
  }

  async close(): Promise<void> {
    for (const p of this.profiles.values()) {
      await p.page?.close().catch(() => {});
      await p.context?.close().catch(() => {});
    }
    this.profiles.clear();
    await this.browser?.close().catch(() => {});
    this.browser = null;
  }
}

/**
 * A router for `mockApi`, validated up front; none for an absent or empty list.
 * Anything else that isn't a list of stubs throws (never silently ignored).
 */
function mockRouter(mockApi: unknown, baseDir: string): MockRouter | undefined {
  if (mockApi == null || (Array.isArray(mockApi) && mockApi.length === 0)) return undefined;
  return new MockRouter(compileMocks(mockApi, { baseDir }));
}

/** A caller's URL predicate, false when absent or when it throws. */
function safeTest(fn: ((url: string) => boolean) | undefined, url: string): boolean {
  try {
    return !!fn?.(url);
  } catch {
    return false;
  }
}

/** The page's location.href, or undefined when it cannot be read (closed). */
function currentUrl(page: Page): string | undefined {
  try {
    return page.isClosed() ? undefined : page.url();
  } catch {
    return undefined;
  }
}

/** URL → pathname, for a message. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** A body capture for `captureBodies`, validated up front; none for an absent or empty list. */
function bodyCapture(patterns: unknown): BodyCapture | undefined {
  if (patterns == null || (Array.isArray(patterns) && patterns.length === 0)) return undefined;
  return new BodyCapture(compileBodyPatterns(patterns));
}

/** Replace `${ENV_VAR}` in an action's text with process.env values. */
function resolveSecrets(action: FlowAction): FlowAction {
  if (action.text == null) return action;
  const text = action.text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, name) => {
    const v = process.env[name];
    if (v == null) {
      throw new Error(`The login configuration references env var \${${name}}, but it is not set.`);
    }
    return v;
  });
  return { ...action, text };
}
