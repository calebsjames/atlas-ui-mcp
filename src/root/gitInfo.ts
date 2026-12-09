import { execFileSync } from "child_process";

/**
 * The git state of a checkout: which branch and commit an answer describes,
 * and whether the working tree differs from that commit.
 */
export interface CheckoutGitInfo {
  branch: string | null;
  head: string | null;
  /** Entries in `git status --porcelain` (null when the directory is not a git checkout). */
  dirtyFiles: number | null;
}

/** git state is re-read at most this often per root: cheap, but not free per call. */
const GIT_TTL_MS = 3000;
const cache = new Map<string, { at: number; info: CheckoutGitInfo }>();

export function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4000,
    }).replace(/\s+$/, "");
  } catch {
    return undefined;
  }
}

export function checkoutGitInfo(root: string, fresh = false): CheckoutGitInfo {
  const hit = cache.get(root);
  if (!fresh && hit && Date.now() - hit.at < GIT_TTL_MS) return hit.info;
  const head = git(root, ["rev-parse", "--short", "HEAD"]);
  let info: CheckoutGitInfo;
  if (head === undefined) {
    info = { branch: null, head: null, dirtyFiles: null };
  } else {
    const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? null;
    const status = git(root, ["status", "--porcelain"]);
    info = {
      branch,
      head,
      dirtyFiles: status === undefined ? null : status.split("\n").filter(Boolean).length,
    };
  }
  cache.set(root, { at: Date.now(), info });
  return info;
}
