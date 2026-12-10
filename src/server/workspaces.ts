import fs from "fs";
import path from "path";
import { loadConfig } from "../config/configLoader.js";
import { loadDotEnvFiles } from "../config/dotenv.js";
import { ComponentScanner } from "../scanner/componentScanner.js";
import { PropParser } from "../parser/propParser.js";
import { CacheManager } from "../cache/cacheManager.js";
import { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import { BrowserSession } from "../browser/session.js";
import type { BrowserConfig } from "../types.js";
import type { ToolContext } from "./dispatch.js";
import { gitRepoInfo, listWorktrees, resolveRootArg, type RootResolution } from "../root/rootResolver.js";
import { normalizeBaseUrl } from "../root/listener.js";
import { checkoutGitInfo } from "../root/gitInfo.js";

/**
 * Where a checkout's `${ENV_VAR}` credentials may come from, in order: its own
 * .env, the configured checkout's, then the repository's main worktree's. A
 * linked worktree normally has no .env (it is git-ignored), whichever path the
 * MCP config names.
 */
export function envRootsFor(root: string, session: RootResolution): string[] {
  const offset = (() => {
    const top = gitRepoInfo(root)?.toplevel;
    return top ? path.relative(top, root) : "";
  })();
  const mainWorktree = listWorktrees(root)[0]?.path;
  const candidates = [root, session.configured, session.root, mainWorktree ? path.join(mainWorktree, offset) : undefined];
  return [...new Set(candidates.filter((r): r is string => !!r))];
}

/** A per-call `root` or `baseUrl` the server refuses. */
export class CallTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallTargetError";
  }
}

/** One checkout's services: config, catalog cache, file watcher and browser sessions. */
interface Workspace {
  root: string;
  ctx: ToolContext;
  stopWatching: (() => void) | null;
  /** One browser session per dev-server origin; "" is the configured `browser.devServerUrl`. */
  browsers: Map<string, BrowserSession>;
  /** Calls in flight per browser session (same keys as `browsers`). */
  browserUse: Map<string, number>;
  lastUsed: number;
  inFlight: number;
}

/** Other worktrees kept loaded at once (each holds a catalog and a file watcher). */
const DEFAULT_MAX_EXTRA_ROOTS = 3;
/** Extra dev-server origins (per-call `baseUrl`) kept per workspace; each may hold a browser. */
const MAX_EXTRA_BROWSERS = 2;

/**
 * One ToolContext per checkout.
 *
 * The session's checkout is chosen once at startup (resolveSessionRoot); any
 * call may name another worktree of the same repository with `root`. Each
 * checkout gets its own config, catalog cache and ONE file watcher, created
 * when the checkout is first asked about and stopped when it is evicted: a
 * watcher is never started per call. The session's checkout is never evicted;
 * the others are kept to a small least-recently-used set.
 */
export class WorkspaceRegistry {
  private workspaces = new Map<string, Promise<Workspace>>();

  constructor(
    public readonly session: RootResolution,
    private readonly opts: { maxExtraRoots?: number; watch?: boolean } = {}
  ) {}

  /** Roots with a loaded workspace (the session's first when loaded). */
  loadedRoots(): string[] {
    return [...this.workspaces.keys()];
  }

  /**
   * The context for one call: the session's checkout, or the validated
   * per-call `root`; with `baseUrl`, the same checkout driven through another
   * local dev server. Call `release()` when the call is done.
   */
  async acquire(rootArg?: unknown, baseUrlArg?: unknown): Promise<{ ctx: ToolContext; release: () => void }> {
    const { root, source } = this.resolve(rootArg);
    let override = "";
    if (baseUrlArg !== undefined && baseUrlArg !== null && baseUrlArg !== "") {
      const b = normalizeBaseUrl(baseUrlArg);
      if ("error" in b) throw new CallTargetError(b.error);
      override = b.origin;
    }
    const ws = await this.workspaceFor(root, source);
    ws.lastUsed = Date.now();
    ws.inFlight++;
    // Counted before the session is chosen, so making room for it can never close it.
    ws.browserUse.set(override, (ws.browserUse.get(override) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      ws.inFlight--;
      ws.browserUse.set(override, Math.max(0, (ws.browserUse.get(override) ?? 1) - 1));
      ws.lastUsed = Date.now();
      void this.evictIdle();
    };
    try {
      return { ctx: override ? this.withBrowser(ws, override) : ws.ctx, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  private resolve(rootArg: unknown): { root: string; source: string } {
    if (rootArg === undefined || rootArg === null || rootArg === "") {
      return { root: this.session.root, source: this.session.source };
    }
    if (typeof rootArg !== "string") {
      throw new CallTargetError("root must be a string: a worktree path, its directory name or its branch");
    }
    const r = resolveRootArg(rootArg, this.session.root);
    if ("error" in r) throw new CallTargetError(r.error);
    if (r.root === this.session.root) return { root: this.session.root, source: this.session.source };
    return {
      root: r.root,
      source: `per-call root (worktree ${path.basename(r.worktree.path)}${r.worktree.branch ? ` [${r.worktree.branch}]` : ""})`,
    };
  }

  private workspaceFor(root: string, source: string): Promise<Workspace> {
    let ws = this.workspaces.get(root);
    if (!ws) {
      ws = this.create(root, source);
      this.workspaces.set(root, ws);
      // A failed load must not poison the slot for the rest of the session.
      ws.catch(() => {
        if (this.workspaces.get(root) === ws) this.workspaces.delete(root);
      });
    }
    return ws;
  }

  private async create(root: string, source: string): Promise<Workspace> {
    // A worktree where .atlas-ui.json is untracked has none: the configured checkout's is the fallback.
    const configuredRoot =
      this.session.configured && this.session.configured !== root
        ? this.session.configured
        : root !== this.session.root
          ? this.session.root
          : undefined;
    loadDotEnvFiles(envRootsFor(root, this.session));
    const config = await loadConfig(root, configuredRoot);
    const browserConfig = config.browser || {};
    const browsers = new Map<string, BrowserSession>();
    const main = new BrowserSession(root, browserConfig);
    browsers.set("", main);
    const ws: Workspace = {
      root,
      stopWatching: null,
      browsers,
      browserUse: new Map(),
      lastUsed: Date.now(),
      inFlight: 0,
      ctx: {
        workspaceRoot: root,
        config,
        browserConfig,
        scanner: new ComponentScanner(root, config),
        parser: new PropParser(),
        cache: new CacheManager(),
        routeAnalyzer: new RouteAnalyzer(root, config),
        browser: main,
        rootSource: source,
        envRoots: envRootsFor(root, this.session),
        ...(configuredRoot ? { configuredRoot } : {}),
      },
    };
    ws.ctx.applyBrowserConfig = (cfg: BrowserConfig) => {
      for (const b of ws.browsers.values()) b.updateConfig(cfg);
    };
    ws.ctx.describeRoots = () => this.describe();
    ws.ctx.restartWatcher = () => this.startWatcher(ws);
    await this.startWatcher(ws).catch((err) => console.error(`File watcher failed to start for ${root}:`, err));
    return ws;
  }

  /** (Re)start the workspace's single watcher on its current scanner. */
  private async startWatcher(ws: Workspace): Promise<void> {
    ws.stopWatching?.();
    ws.stopWatching = null;
    if (this.opts.watch === false) return;
    ws.stopWatching = await ws.ctx.scanner.watch(() => {
      console.error(`File change detected in ${ws.root}, invalidating cache...`);
      ws.ctx.cache.invalidateCatalog();
    });
  }

  /**
   * The workspace's context with another dev server's browser session. Every
   * other read and write goes to the workspace's own context, so a config
   * reload during such a call is not lost.
   */
  private withBrowser(ws: Workspace, origin: string): ToolContext {
    let browser = ws.browsers.get(origin);
    if (!browser) {
      // Make room by closing the least recently used extra session that no
      // call is using. A session with a call in flight is never closed: that
      // call would fail with "page, context or browser has been closed". When
      // every extra session is busy the cap is exceeded until one is free.
      const extras = [...ws.browsers.keys()].filter((k) => k !== "");
      let over = extras.length - MAX_EXTRA_BROWSERS + 1;
      for (const key of extras) {
        if (over <= 0) break;
        if ((ws.browserUse.get(key) ?? 0) > 0) continue;
        void ws.browsers.get(key)?.close().catch(() => {});
        ws.browsers.delete(key);
        ws.browserUse.delete(key);
        over--;
      }
      browser = new BrowserSession(ws.root, ws.ctx.browserConfig, origin);
      ws.browsers.set(origin, browser);
    } else {
      // Most recently used last, so the oldest is the first key.
      ws.browsers.delete(origin);
      ws.browsers.set(origin, browser);
    }
    const chosen = browser;
    return new Proxy(ws.ctx, {
      get: (target, key, receiver) => (key === "browser" ? chosen : Reflect.get(target, key, receiver)),
      set: (target, key, value) => (key === "browser" ? true : Reflect.set(target, key, value)),
    });
  }

  /** Drop idle non-session workspaces beyond the cap, and any whose checkout was removed. */
  private async evictIdle(): Promise<void> {
    const max = this.opts.maxExtraRoots ?? DEFAULT_MAX_EXTRA_ROOTS;
    const extra: Workspace[] = [];
    for (const [root, pending] of this.workspaces) {
      if (root === this.session.root) continue;
      const ws = await pending.catch(() => null);
      if (ws) extra.push(ws);
    }
    extra.sort((a, b) => a.lastUsed - b.lastUsed);
    let over = extra.length - max;
    for (const ws of extra) {
      if (ws.inFlight > 0) continue;
      const gone = !fs.existsSync(ws.root);
      if (!gone && over <= 0) continue;
      if (!gone) over--;
      this.workspaces.delete(ws.root);
      await this.dispose(ws);
    }
  }

  private async dispose(ws: Workspace): Promise<void> {
    ws.stopWatching?.();
    ws.stopWatching = null;
    ws.ctx.cache.invalidateCatalog();
    await Promise.all([...ws.browsers.values()].map((b) => b.close().catch(() => {})));
  }

  /** Stop every watcher and close every browser (server shutdown). */
  async closeAll(): Promise<void> {
    const all = [...this.workspaces.values()];
    this.workspaces.clear();
    for (const pending of all) {
      const ws = await pending.catch(() => null);
      if (ws) await this.dispose(ws);
    }
  }

  /** The session's checkout, the repository's worktrees and which are loaded: for server_info. */
  describe(): {
    session: { root: string; source: string; configuredRoot?: string; branch: string | null; head: string | null };
    worktrees: Array<{ worktree: string; branch?: string; head?: string; loaded: boolean; session?: true }>;
  } {
    const g = checkoutGitInfo(this.session.root);
    const loaded = new Set(this.workspaces.keys());
    return {
      session: {
        root: this.session.root,
        source: this.session.source,
        ...(this.session.configured && this.session.configured !== this.session.root
          ? { configuredRoot: this.session.configured }
          : {}),
        branch: g.branch,
        head: g.head,
      },
      worktrees: listWorktrees(this.session.root).map((w) => {
        const isSession = this.session.root === w.path || this.session.root.startsWith(w.path + path.sep);
        return {
          worktree: w.path,
          ...(w.branch ? { branch: w.branch } : {}),
          ...(w.head ? { head: w.head } : {}),
          loaded: isSession || [...loaded].some((r) => r === w.path || r.startsWith(w.path + path.sep)),
          ...(isSession ? { session: true as const } : {}),
        };
      }),
    };
  }
}
