import path from "path";
import { readFileSync } from "node:fs";

/**
 * Populate process.env from the workspace's .env so `${ENV_VAR}` references in
 * `.atlas-ui.json` (e.g. browser.login credentials) resolve without inlining
 * secrets anywhere git-tracked. Secrets stay solely in the (gitignored) .env;
 * the committed config only names the vars. Existing env vars are never
 * overridden, and a missing/unreadable .env is a no-op.
 */
export function loadWorkspaceDotEnv(workspaceRoot: string): void {
  loadDotEnvFiles([workspaceRoot]);
}

/** Keys this module put into process.env: the only ones a reload may change. */
const fromDotEnv = new Set<string>();

/**
 * Load (or re-load) the .env of each root, in order: the first root that
 * defines a key wins (a worktree's own .env, then the configured checkout's).
 * A variable from the real environment is never overridden; one that an
 * earlier load of this module set is updated, so credentials added or changed
 * after startup are picked up by reset_login / server_info refresh.
 */
export function loadDotEnvFiles(roots: string[]): void {
  const claimed = new Set<string>();
  for (const root of roots) {
    for (const [key, value] of parseDotEnv(root)) {
      if (claimed.has(key)) continue;
      if (key in process.env && !fromDotEnv.has(key)) continue; // never override a real env var
      process.env[key] = value;
      fromDotEnv.add(key);
      claimed.add(key);
    }
  }
}

function parseDotEnv(workspaceRoot: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let raw: string;
  try {
    raw = readFileSync(path.join(workspaceRoot, ".env"), "utf-8");
  } catch {
    return out; // no .env: nothing to load
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length)
      : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!key) continue;
    let value = withoutExport.slice(eq + 1).trim();
    // Strip a single layer of matching surrounding quotes; leave the rest of the
    // value intact so credentials containing #, =, etc. are preserved verbatim.
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out.push([key, value]);
  }
  return out;
}
