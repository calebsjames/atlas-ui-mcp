import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { gitRepoInfo, real } from "./rootResolver.js";

/**
 * Which checkout is the dev server serving?
 *
 * The browser tools drive whatever answers on the dev-server URL, usually the
 * server someone left running in the MAIN checkout. A call that reads a
 * worktree's source and renders the main checkout's app compares two different
 * versions of the code, and nothing in the result said so.
 */

export interface ListenerInfo {
  pid: number;
  cwd: string;
}

const TTL_MS = 5000;
const memo = new Map<number, { at: number; info: ListenerInfo | null }>();

function run(cmd: string, args: string[]): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
  } catch {
    return undefined;
  }
}

/** The process listening on a local TCP port and its working directory (macOS / Linux, best effort). */
export function listenerOnPort(port: number): ListenerInfo | null {
  const hit = memo.get(port);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.info;
  let info: ListenerInfo | null = null;
  const pids = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  const pid = pids ? parseInt(pids.split("\n")[0], 10) : NaN;
  if (Number.isFinite(pid)) {
    let cwd: string | undefined;
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`); // Linux
    } catch {
      const out = run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]); // macOS
      cwd = out?.split("\n").find((l) => l.startsWith("n"))?.slice(1);
    }
    if (cwd) info = { pid, cwd };
  }
  memo.set(port, { at: Date.now(), info });
  return info;
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|.+\.localhost)$/i;

export function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Validate a per-call `baseUrl`: an http(s) origin on this machine. The
 * browser carries the configured login to whatever it is pointed at, so the
 * argument must not be a way to send it to another host.
 */
export function normalizeBaseUrl(raw: unknown): { origin: string } | { error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { error: "baseUrl must be a string such as http://localhost:5174" };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: `baseUrl "${raw}" is not a URL. Pass an origin such as http://localhost:5174` };
  }
  if (!isLoopbackUrl(u.href)) {
    return {
      error:
        `baseUrl "${raw}" is not on this machine. Only a loopback dev server is accepted ` +
        "(http://localhost:<port>, http://127.0.0.1:<port>); any other host belongs in browser.devServerUrl in .atlas-ui.json.",
    };
  }
  if (u.pathname !== "/" || u.search || u.hash) {
    return { error: `baseUrl "${raw}" must be an origin only (no path or query), e.g. ${u.origin}` };
  }
  return { origin: u.origin };
}

export interface DevServerCheckout {
  url: string;
  /** The checkout (git toplevel, or the process cwd outside git) the listening process runs from; null when unknown. */
  servedFrom: string | null;
  pid?: number;
  /** true: the dev server runs from the answering checkout. false: from somewhere else. null: could not tell. */
  matchesRoot: boolean | null;
  /** Why it could not tell (matchesRoot null). */
  unknownBecause?: string;
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

type FindListener = (port: number) => ListenerInfo | null;

/** Compare the checkout the dev server runs from with the checkout whose source answered. */
export function devServerCheckout(baseUrl: string, workspaceRoot: string, findListener: FindListener = listenerOnPort): DevServerCheckout {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { url: baseUrl, servedFrom: null, matchesRoot: null, unknownBecause: "the dev-server URL does not parse" };
  }
  if (!isLoopbackUrl(url.href)) {
    return { url: url.origin, servedFrom: null, matchesRoot: null, unknownBecause: "the dev server is not on this machine" };
  }
  const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
  const listener = findListener(port);
  if (!listener) {
    return {
      url: url.origin,
      servedFrom: null,
      matchesRoot: null,
      unknownBecause: `no local process listening on :${port} could be identified`,
    };
  }
  const cwd = real(listener.cwd);
  const root = real(workspaceRoot);
  const mine = gitRepoInfo(root)?.toplevel ?? root;
  const servedGit = gitRepoInfo(cwd)?.toplevel;
  if (servedGit) return { url: url.origin, servedFrom: servedGit, pid: listener.pid, matchesRoot: servedGit === mine };
  if (inside(cwd, mine)) return { url: url.origin, servedFrom: mine, pid: listener.pid, matchesRoot: true };
  // A proxy, a container runtime, a launcher started elsewhere: its cwd says nothing about the code it serves.
  return {
    url: url.origin,
    servedFrom: null,
    pid: listener.pid,
    matchesRoot: null,
    unknownBecause: `the process on :${port} (pid ${listener.pid}) runs from ${cwd}, which is not a git checkout`,
  };
}
