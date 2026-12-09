import fs from "fs";
import path from "path";
import { git } from "./gitInfo.js";

/**
 * Which checkout a session's answers describe.
 *
 * An MCP config usually hard-codes the workspace path of the MAIN checkout,
 * and every git worktree of that repository inherits the same config file. A
 * session working in a worktree was therefore answered from the main checkout:
 * right-looking answers about the wrong code. The server's cwd is the
 * session's directory, so the information to do better was always there.
 */

export interface GitRepoInfo {
  /** `git rev-parse --show-toplevel`: the working tree root. */
  toplevel: string;
  /** `git rev-parse --git-common-dir`, absolute: shared by all worktrees of one repository. */
  commonDir: string;
}

export function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function gitRepoInfo(dir: string): GitRepoInfo | undefined {
  if (!fs.existsSync(dir)) return undefined;
  const toplevel = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!toplevel) return undefined;
  // --path-format=absolute needs git >= 2.31; older git prints a path relative to `dir`.
  const common =
    git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) ??
    git(dir, ["rev-parse", "--git-common-dir"]);
  if (!common) return undefined;
  return { toplevel: real(toplevel), commonDir: real(path.resolve(dir, common)) };
}

const hasPackageJson = (dir: string) => fs.existsSync(path.join(dir, "package.json"));

export interface RootResolution {
  root: string;
  /** Human-readable reason, surfaced by server_info and every response's meta. */
  source: string;
  /** The configured workspace root (WORKSPACE_ROOT or the CLI argument), when one was set. */
  configured?: string;
}

/**
 * Resolve the session's workspace root.
 *
 *  - A root is configured and the session cwd is inside a DIFFERENT worktree
 *    of the SAME repository (same git common dir, different toplevel): that
 *    worktree. This is what makes one hard-coded MCP config, copied into
 *    every worktree, follow the session. `followWorktree: false`
 *    (ATLAS_FOLLOW_WORKTREE=0) opts out.
 *  - A root is configured otherwise: the configured root.
 *  - Nothing configured: the cwd's git toplevel when it holds a package.json,
 *    else the fallback.
 */
export function resolveSessionRoot(opts: {
  configured?: string;
  cwd: string;
  fallback?: string;
  followWorktree?: boolean;
}): RootResolution {
  const follow = opts.followWorktree ?? true;
  const cwdGit = gitRepoInfo(opts.cwd);

  if (opts.configured) {
    const cfg = real(opts.configured);
    if (follow && cwdGit) {
      const cfgGit = gitRepoInfo(cfg);
      if (cfgGit && cfgGit.commonDir === cwdGit.commonDir && cfgGit.toplevel !== cwdGit.toplevel) {
        // The configured root may be a sub-directory of its repository (monorepo): keep the same offset.
        const candidate = path.join(cwdGit.toplevel, path.relative(cfgGit.toplevel, cfg));
        if (hasPackageJson(candidate)) {
          return {
            root: candidate,
            source: "session worktree (the session's cwd is a linked worktree of the configured repository)",
            configured: cfg,
          };
        }
      }
    }
    return { root: cfg, source: "configured workspace root", configured: cfg };
  }

  if (cwdGit && hasPackageJson(cwdGit.toplevel)) {
    return { root: cwdGit.toplevel, source: "session cwd (git toplevel; no workspace root configured)" };
  }
  if (opts.fallback) return { root: real(opts.fallback), source: "default (no workspace root configured)" };
  return { root: real(opts.cwd), source: "cwd (no workspace root configured)" };
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

/** `git worktree list --porcelain` for the repository containing `dir`. */
export function listWorktrees(dir: string): WorktreeEntry[] {
  const out = git(dir, ["worktree", "list", "--porcelain"]);
  if (!out) return [];
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: real(line.slice("worktree ".length)) };
      entries.push(cur);
    } else if (cur && line.startsWith("HEAD ")) {
      cur.head = line.slice(5, 12);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  return entries;
}

/**
 * Validate a per-call `root` argument against `git worktree list` of the
 * session's repository. Accepts a worktree path (absolute, or relative to the
 * directory holding the session's checkout), its directory name, or its
 * branch name. Anything else is refused: the argument must not become a way
 * to index arbitrary directories.
 */
export function resolveRootArg(
  arg: string,
  sessionRoot: string
): { root: string; worktree: WorktreeEntry } | { error: string } {
  const sessGit = gitRepoInfo(sessionRoot);
  if (!sessGit) {
    return { error: `root: the session's workspace ${sessionRoot} is not a git checkout, so no other worktree can be selected` };
  }
  const offset = path.relative(sessGit.toplevel, real(sessionRoot)); // the workspace's sub-path inside its repository
  const worktrees = listWorktrees(sessionRoot);
  const asPath = path.isAbsolute(arg) ? real(arg) : real(path.resolve(path.dirname(sessGit.toplevel), arg));
  const match = worktrees.find(
    (w) =>
      w.path === asPath ||
      path.join(w.path, offset) === asPath ||
      path.basename(w.path) === arg ||
      (w.branch !== undefined && w.branch === arg)
  );
  if (!match) {
    const known = worktrees.map((w) => `${w.path}${w.branch ? ` [${w.branch}]` : ""}`).join("; ");
    return {
      error: `root "${arg}" is not a worktree of ${sessGit.toplevel}. Pass one of (path, directory name or branch): ${known}`,
    };
  }
  const root = path.join(match.path, offset);
  if (!fs.existsSync(root)) {
    return { error: `root "${arg}" names the worktree ${match.path}, which no longer exists on disk (run \`git worktree prune\`)` };
  }
  return { root, worktree: match };
}
