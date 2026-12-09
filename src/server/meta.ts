import type { ToolContext } from "./dispatch.js";
import { checkoutGitInfo } from "../root/gitInfo.js";
import { devServerCheckout, type DevServerCheckout, type ListenerInfo } from "../root/listener.js";

/**
 * The `meta` block every tool response carries, so an answer always says
 * WHICH checkout it describes. A worktree session answered from the main
 * checkout looked exactly like a correct answer until this existed.
 */
export interface ResponseMeta {
  /** First when present, so it is not missed. */
  warning?: string;
  workspaceRoot: string;
  branch: string | null;
  head: string | null;
  /** Uncommitted entries in `git status --porcelain` (null when not a git checkout). */
  dirtyFiles: number | null;
  /** Why this checkout answered: session worktree, configured root or a per-call root. */
  source: string;
  /** When the catalog the answer came from was scanned (null when the tool used none). */
  catalogScannedAt: string | null;
  /** Browser tools only: the dev server that was driven and the checkout it runs from. */
  devServer?: { url: string; servedFrom: string | null; pid?: number };
}

export interface MetaOptions {
  /** The call drove the browser: say which checkout the dev server runs from. */
  runtime?: boolean;
  /** The call named its own `root` or `baseUrl`. */
  explicitTarget?: boolean;
  findListener?: (port: number) => ListenerInfo | null;
}

export function mismatchWarning(d: DevServerCheckout, workspaceRoot: string, explicitTarget: boolean, followed: boolean): string | undefined {
  if (d.matchesRoot === true) return undefined;
  if (d.matchesRoot === false) {
    return (
      `MIXED CHECKOUTS: the dev server at ${d.url}${d.pid ? ` (pid ${d.pid})` : ""} runs from ${d.servedFrom}, not from ` +
      `the checkout that answered (${workspaceRoot}). What the browser rendered and requested is ${d.servedFrom}'s code; ` +
      `route, component and endpoint resolution came from ${workspaceRoot}'s source. To compare like with like, start ` +
      `this checkout's own dev server on another port and pass baseUrl:"http://localhost:<port>", or pass root to read ` +
      "the checkout the dev server serves."
    );
  }
  // Could not tell. Stay quiet for the plain case (the configured checkout, the configured server);
  // say so when the answering checkout was chosen by the session's worktree or by the call.
  if (!explicitTarget && !followed) return undefined;
  return (
    `Could not tell which checkout the dev server at ${d.url} runs from (${d.unknownBecause ?? "unknown"}). ` +
    `The source side of this answer is ${workspaceRoot}; make sure that server serves the same checkout.`
  );
}

export function responseMeta(ctx: ToolContext, opts: MetaOptions = {}): ResponseMeta {
  const g = checkoutGitInfo(ctx.workspaceRoot);
  const scanned = ctx.cache?.getCatalog?.()?.lastScanned;
  const meta: ResponseMeta = {
    workspaceRoot: ctx.workspaceRoot,
    branch: g.branch,
    head: g.head,
    dirtyFiles: g.dirtyFiles,
    source: ctx.rootSource ?? "configured workspace root",
    catalogScannedAt: scanned ? new Date(scanned).toISOString() : null,
  };
  if (!opts.runtime) return meta;
  const d = devServerCheckout(ctx.browser.baseUrl, ctx.workspaceRoot, opts.findListener);
  const followed = ctx.configuredRoot !== undefined;
  const warning = mismatchWarning(d, ctx.workspaceRoot, opts.explicitTarget === true, followed);
  return {
    ...(warning ? { warning } : {}),
    ...meta,
    devServer: { url: d.url, servedFrom: d.servedFrom, ...(d.pid !== undefined ? { pid: d.pid } : {}) },
  };
}

type McpResult = { content: unknown[]; isError?: boolean };

/** Append the meta block as its own text item: the tool's own result keeps its shape. */
export function withMeta<T extends McpResult>(result: T, meta: object): T {
  return { ...result, content: [...result.content, { type: "text", text: JSON.stringify({ meta }) }] };
}
