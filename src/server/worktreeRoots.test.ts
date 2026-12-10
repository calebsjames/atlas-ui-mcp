import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dispatchTargetedCall } from "./dispatch.js";
import { WorkspaceRegistry, envRootsFor } from "./workspaces.js";
import { ALL_TOOLS } from "./toolDefs.js";
import { mismatchWarning } from "./meta.js";
import { listWorktrees, resolveRootArg, resolveSessionRoot } from "../root/rootResolver.js";
import { devServerCheckout, normalizeBaseUrl } from "../root/listener.js";
import { ComponentScanner } from "../scanner/componentScanner.js";
import { BrowserSession } from "../browser/session.js";

/**
 * The server was started with one fixed workspace path, the main checkout's,
 * and every git worktree of the repository inherits the same MCP config. A
 * session working in a worktree was answered about the main checkout's code:
 * a component added on the branch was "not in the catalog".
 *
 * Fixture: a real git repository with two linked worktrees. `main` has Card;
 * the `feature/new-card` worktree adds NewCard (uncommitted) and the
 * `feature/other` worktree adds OtherCard.
 */

let base: string;
let main: string;
let feature: string;
let other: string;

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });

const sfc = (label: string) => `<template><div class="card">${label}</div></template>\n<script setup lang="ts">\ndefineProps<{ title: string }>();\n</script>\n`;

before(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-roots-")));
  main = path.join(base, "app");
  feature = path.join(base, "app-feature");
  other = path.join(base, "app-other");
  fs.mkdirSync(path.join(main, "src/components"), { recursive: true });
  fs.writeFileSync(path.join(main, "package.json"), JSON.stringify({ name: "fixture-app", dependencies: { vue: "^3" } }));
  fs.writeFileSync(path.join(main, "src/components/Card.vue"), sfc("card"));
  sh(main, "init", "-q", "-b", "main");
  sh(main, "add", "-A");
  sh(main, "commit", "-q", "-m", "init");
  sh(main, "worktree", "add", "-q", "-b", "feature/new-card", feature);
  sh(main, "worktree", "add", "-q", "-b", "feature/other", other);
  fs.writeFileSync(path.join(feature, "src/components/NewCard.vue"), sfc("new card"));
  fs.writeFileSync(path.join(other, "src/components/OtherCard.vue"), sfc("other card"));
});

after(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

type Res = { content: { type: string; text: string }[]; isError?: boolean };
const body = (r: Res) => JSON.parse(r.content[0].text);
const meta = (r: Res) => JSON.parse(r.content[r.content.length - 1].text).meta;

function registryFor(cwd: string, opts: { maxExtraRoots?: number } = {}): WorkspaceRegistry {
  return new WorkspaceRegistry(resolveSessionRoot({ configured: main, cwd }), opts);
}

test("a session started inside a worktree resolves to that worktree, not the configured checkout", () => {
  const fromWorktree = resolveSessionRoot({ configured: main, cwd: path.join(feature, "src") });
  assert.equal(fromWorktree.root, feature);
  assert.equal(fromWorktree.configured, main);
  assert.match(fromWorktree.source, /worktree/);

  assert.equal(resolveSessionRoot({ configured: main, cwd: main }).root, main);
  assert.equal(resolveSessionRoot({ configured: main, cwd: os.tmpdir() }).root, main, "a cwd outside the repository changes nothing");
  assert.equal(resolveSessionRoot({ configured: main, cwd: feature, followWorktree: false }).root, main, "opt-out");
  assert.equal(resolveSessionRoot({ cwd: feature }).root, feature, "nothing configured: the cwd's checkout");
});

test("root accepts a worktree's path, directory name or branch, and nothing else", () => {
  for (const arg of [feature, "app-feature", "feature/new-card"]) {
    const r = resolveRootArg(arg, main);
    assert.ok("root" in r, JSON.stringify(r));
    assert.equal(r.root, feature);
  }
  const mainAgain = resolveRootArg("main", feature);
  assert.ok("root" in mainAgain && mainAgain.root === main, "the main checkout is selectable from a worktree session");

  const outside = fs.mkdtempSync(path.join(base, "not-a-worktree-"));
  fs.writeFileSync(path.join(outside, "package.json"), "{}");
  for (const arg of [outside, "/", os.homedir(), "../..", "no-such-branch", path.join(feature, "src")]) {
    const r = resolveRootArg(arg, main);
    assert.ok("error" in r, `${arg} must be refused`);
    assert.match(r.error, /is not a worktree of/);
    assert.ok(r.error.includes(feature), "the error lists the worktrees that can be named");
  }
  assert.equal(listWorktrees(main).length, 3);
});

test("the same question is answered per checkout, and every response says which one answered", async () => {
  const registry = registryFor(main);
  try {
    const onMain = await dispatchTargetedCall("get_component_detail", { name: "NewCard" }, registry);
    assert.equal(body(onMain.response as Res).found, false, "main has no NewCard");
    assert.equal(meta(onMain.response as Res).workspaceRoot, main);
    assert.equal(meta(onMain.response as Res).branch, "main");
    assert.deepEqual(onMain.answeredBy, { targetRoot: main, branch: "main" });

    const onFeature = await dispatchTargetedCall("get_component_detail", { name: "NewCard", root: "feature/new-card" }, registry);
    const detail = body(onFeature.response as Res);
    assert.equal(detail.name, "NewCard");
    assert.equal(detail.relativePath, "src/components/NewCard.vue");
    const m = meta(onFeature.response as Res);
    assert.equal(m.workspaceRoot, feature);
    assert.equal(m.branch, "feature/new-card");
    assert.match(m.head, /^[0-9a-f]{7,}$/);
    assert.equal(m.dirtyFiles, 1, "the uncommitted NewCard.vue");
    assert.match(m.source, /per-call root/);
    assert.ok(m.catalogScannedAt);
    assert.deepEqual(onFeature.answeredBy, { targetRoot: feature, branch: "feature/new-card" });

    // The worktree's catalog did not replace the main checkout's.
    const mainAgain = await dispatchTargetedCall("search_components", { query: "Card" }, registry);
    const names = (body(mainAgain.response as Res) as { name: string }[]).map((c) => c.name);
    assert.deepEqual(names, ["Card"]);
    assert.equal(meta(mainAgain.response as Res).workspaceRoot, main, "an array result carries meta too");
  } finally {
    await registry.closeAll();
  }
});

test("a worktree session is answered from the worktree with no argument at all", async () => {
  const registry = registryFor(feature);
  try {
    const r = await dispatchTargetedCall("find_component_usages", { name: "NewCard" }, registry);
    assert.equal(body(r.response as Res).resolution.status, "indexed");
    assert.equal(meta(r.response as Res).workspaceRoot, feature);
    assert.match(meta(r.response as Res).source, /session worktree/);
    const info = await dispatchTargetedCall("server_info", {}, registry);
    const b = body(info.response as Res);
    assert.equal(b.workspaceRoot, feature);
    assert.equal(b.checkout.branch, "feature/new-card");
    assert.equal(b.roots.session.configuredRoot, main);
    assert.deepEqual(
      b.roots.worktrees.map((w: { worktree: string }) => w.worktree).sort(),
      [main, feature, other].sort()
    );
  } finally {
    await registry.closeAll();
  }
});

test("a root that is not a worktree is refused with the list of worktrees; baseUrl is refused on a source tool", async () => {
  const registry = registryFor(main);
  try {
    const bad = await dispatchTargetedCall("search_components", { query: "Card", root: os.homedir() }, registry);
    assert.equal((bad.response as Res).isError, true);
    assert.match(body(bad.response as Res).error, /is not a worktree of/);
    assert.equal(registry.loadedRoots().length, 0, "nothing was indexed for a refused root");

    const notString = await dispatchTargetedCall("search_components", { query: "Card", root: 5 }, registry);
    assert.match(body(notString.response as Res).error, /root must be a string/);

    const staticWithBase = await dispatchTargetedCall("search_components", { query: "Card", baseUrl: "http://localhost:5174" }, registry);
    assert.match(body(staticWithBase.response as Res).error, /baseUrl applies to the browser tools only/);
  } finally {
    await registry.closeAll();
  }
});

test("one file watcher per checkout however many calls name it; idle extra checkouts are evicted", async () => {
  const original = ComponentScanner.prototype.watch;
  let started = 0;
  let stopped = 0;
  ComponentScanner.prototype.watch = async function (this: ComponentScanner, onChange: () => void) {
    started++;
    const stop = await original.call(this, onChange);
    return () => {
      stopped++;
      stop();
    };
  };
  const registry = registryFor(main, { maxExtraRoots: 1 });
  try {
    for (let i = 0; i < 4; i++) await dispatchTargetedCall("search_components", { query: "Card", root: "app-feature" }, registry);
    assert.equal(started, 1, "four calls on one root start one watcher");
    await dispatchTargetedCall("search_components", { query: "Card" }, registry);
    assert.equal(started, 2);
    await dispatchTargetedCall("search_components", { query: "Card", root: "app-other" }, registry);
    assert.equal(started, 3);
    // Eviction runs when a call releases its workspace; give it a turn.
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(registry.loadedRoots().sort(), [main, other].sort(), "the least recently used extra root is dropped; the session's never is");
    assert.equal(stopped, 1, "its watcher was stopped");
    // An evicted root is simply loaded again.
    const again = await dispatchTargetedCall("get_component_detail", { name: "NewCard", root: "app-feature" }, registry);
    assert.equal(body(again.response as Res).name, "NewCard");
  } finally {
    await registry.closeAll();
    ComponentScanner.prototype.watch = original;
  }
  assert.equal(stopped, started, "shutdown stops every watcher that was started");
});

test("a file added to a worktree after its first call is seen by the next one", async () => {
  const registry = registryFor(main);
  try {
    const first = await dispatchTargetedCall("get_component_detail", { name: "LateCard", root: feature }, registry);
    assert.equal(body(first.response as Res).found, false);
    const file = path.join(feature, "src/components/LateCard.vue");
    fs.writeFileSync(file, sfc("late"));
    try {
      let found = false;
      for (let i = 0; i < 40 && !found; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const next = await dispatchTargetedCall("get_component_detail", { name: "LateCard", root: feature }, registry);
        found = body(next.response as Res).name === "LateCard";
      }
      assert.ok(found, "the worktree's watcher invalidated its catalog");
    } finally {
      fs.rmSync(file, { force: true });
    }
  } finally {
    await registry.closeAll();
  }
});

test("a worktree with no .env signs in with the main checkout's, whichever path the config names", async () => {
  fs.writeFileSync(path.join(main, ".env"), "T_ROOTS_LOGIN_EMAIL=someone@example.test\n");
  // The config names the worktree itself, so there is no other "configured" checkout to fall back to.
  const session = resolveSessionRoot({ configured: feature, cwd: feature });
  assert.deepEqual(envRootsFor(feature, session), [feature, main]);
  const registry = new WorkspaceRegistry(session);
  try {
    delete process.env.T_ROOTS_LOGIN_EMAIL;
    await dispatchTargetedCall("search_components", { query: "Card" }, registry);
    assert.equal(process.env.T_ROOTS_LOGIN_EMAIL, "someone@example.test", "loaded with the workspace");
    fs.writeFileSync(path.join(main, ".env"), "T_ROOTS_LOGIN_EMAIL=changed@example.test\n");
    await dispatchTargetedCall("reset_login", { relogin: false }, registry);
    assert.equal(process.env.T_ROOTS_LOGIN_EMAIL, "changed@example.test", "re-read by reset_login");
  } finally {
    delete process.env.T_ROOTS_LOGIN_EMAIL;
    fs.rmSync(path.join(main, ".env"), { force: true });
    await registry.closeAll();
  }
});

test("a browser session with a call in flight is never closed to make room for another baseUrl", async () => {
  const original = BrowserSession.prototype.close;
  const closed: string[] = [];
  BrowserSession.prototype.close = async function (this: BrowserSession) {
    closed.push(this.baseUrl);
    return original.call(this);
  };
  const registry = registryFor(main);
  const url = (n: number) => `http://localhost:${5300 + n}`;
  try {
    // Two calls in flight on two extra dev servers (the cap), then a third and a fourth arrive.
    const a = await registry.acquire(undefined, url(1));
    const b = await registry.acquire(undefined, url(2));
    const c = await registry.acquire(undefined, url(3));
    assert.deepEqual(closed, [], "nothing in use is closed");
    assert.equal(a.ctx.browser.baseUrl, url(1));
    assert.equal((await registry.acquire(undefined, url(1))).ctx.browser, a.ctx.browser, "the running call's session is still the session");

    b.release();
    c.release();
    const d = await registry.acquire(undefined, url(4));
    assert.deepEqual(closed, [url(2), url(3)], "idle sessions make room, oldest first; the busy one stays");
    assert.equal(d.ctx.browser.baseUrl, url(4));
    assert.equal(a.ctx.workspaceRoot, main);
  } finally {
    await registry.closeAll();
    BrowserSession.prototype.close = original;
  }
});

test("every tool takes root; the browser tools and server_info take baseUrl", () => {
  for (const tool of ALL_TOOLS) {
    assert.ok("root" in tool.inputSchema.properties, `${tool.name} lacks root`);
  }
  const withBase = ALL_TOOLS.filter((t) => "baseUrl" in t.inputSchema.properties).map((t) => t.name).sort();
  assert.deepEqual(withBase, ["capture_flow", "check_page", "inspect_rendered_page", "render_component", "reset_login", "server_info", "verify_data_flow"]);
});

test("baseUrl is an origin on this machine and nothing else", () => {
  assert.deepEqual(normalizeBaseUrl("http://localhost:5174"), { origin: "http://localhost:5174" });
  assert.deepEqual(normalizeBaseUrl("http://127.0.0.1:5180/"), { origin: "http://127.0.0.1:5180" });
  assert.deepEqual(normalizeBaseUrl("http://[::1]:5174"), { origin: "http://[::1]:5174" });
  for (const bad of ["https://example.com", "http://10.0.0.5:5173", "http://localhost.example.com:5173", "file:///etc/passwd", "localhost:5174", "http://localhost:5174/admin", 5174, ""]) {
    assert.ok("error" in normalizeBaseUrl(bad), `${String(bad)} must be refused`);
  }
});

test("a dev server that runs from another checkout is reported, not silently mixed", () => {
  const servedFromMain = () => ({ pid: 4242, cwd: main });
  const d = devServerCheckout("http://localhost:5173", feature, servedFromMain);
  assert.equal(d.matchesRoot, false);
  assert.equal(d.servedFrom, main);
  const warning = mismatchWarning(d, feature, false, false);
  assert.match(warning ?? "", /^MIXED CHECKOUTS/);
  assert.ok(warning?.includes(main) && warning.includes(feature) && warning.includes("baseUrl"));

  const same = devServerCheckout("http://localhost:5174", feature, () => ({ pid: 1, cwd: path.join(feature, "src") }));
  assert.equal(same.matchesRoot, true);
  assert.equal(mismatchWarning(same, feature, true, true), undefined);

  // Nothing identifiable on the port, or a process whose cwd is not a checkout: unknown, never "mismatch".
  const unknown = devServerCheckout("http://localhost:5174", feature, () => null);
  assert.equal(unknown.matchesRoot, null);
  const proxy = devServerCheckout("http://localhost:5174", feature, () => ({ pid: 2, cwd: os.tmpdir() }));
  assert.equal(proxy.matchesRoot, null);
  assert.equal(mismatchWarning(unknown, main, false, false), undefined, "the plain case stays quiet");
  assert.match(mismatchWarning(unknown, feature, true, false) ?? "", /^Could not tell/);
  assert.match(mismatchWarning(proxy, feature, false, true) ?? "", /^Could not tell/, "a worktree session is told too");
  assert.equal(devServerCheckout("https://staging.example.com", feature, servedFromMain).matchesRoot, null);
});

test("a browser call on a worktree drives the per-call baseUrl and flags the checkout the server runs from", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Fixture App</title><h1>hello</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const registry = registryFor(main);
  try {
    // The "dev server" is said to run from the main checkout; the call reads the feature worktree.
    const r = await dispatchTargetedCall(
      "check_page",
      { url: "/", public: true, root: "feature/new-card", baseUrl: origin },
      registry,
      { findListener: () => ({ pid: 4242, cwd: main }) }
    );
    const res = r.response as Res;
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(body(res).title ?? "Fixture App", "Fixture App");
    const m = meta(res);
    assert.equal(m.workspaceRoot, feature);
    assert.deepEqual(m.devServer, { url: origin, servedFrom: main, pid: 4242 });
    assert.match(m.warning, /^MIXED CHECKOUTS/);
    assert.equal(Object.keys(m)[0], "warning", "the warning leads the meta block");
    assert.ok(fs.existsSync(path.join(feature, ".atlas-ui")), "captures land in the answering checkout");

    const remote = await dispatchTargetedCall("check_page", { url: "/", public: true, baseUrl: "https://example.com" }, registry);
    assert.equal((remote.response as Res).isError, true);
    assert.match(body(remote.response as Res).error, /not on this machine/);
  } finally {
    await registry.closeAll();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("end to end: the server started in a worktree with the main checkout configured answers from the worktree and logs it", async () => {
  const serverJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server.js");
  const logDir = fs.mkdtempSync(path.join(base, "calls-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverJs, main], // what a tracked MCP config says in every worktree
    cwd: feature, // where the session actually is
    env: { PATH: process.env.PATH ?? "", HOME: base, ATLAS_CALL_LOG_DIR: logDir },
    stderr: "ignore",
  });
  const client = new Client({ name: "roots-test", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions() ?? "", /WHICH CHECKOUT ANSWERS/);
    const r = (await client.callTool({ name: "get_component_detail", arguments: { name: "NewCard" } })) as Res;
    assert.equal(body(r).name, "NewCard", "the worktree's component is in the catalog");
    assert.equal(meta(r).workspaceRoot, feature);

    const viaRoot = (await client.callTool({ name: "get_component_detail", arguments: { name: "NewCard", root: "main" } })) as Res;
    assert.equal(body(viaRoot).found, false);
    assert.equal(meta(viaRoot).workspaceRoot, main);
  } finally {
    await client.close();
  }
  const lines = fs
    .readdirSync(logDir)
    .flatMap((f) => fs.readFileSync(path.join(logDir, f), "utf8").split("\n").filter(Boolean))
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => [l.tool, l.targetRoot, l.branch, l.empty, l.ok]), [
    ["get_component_detail", feature, "feature/new-card", false, true],
    ["get_component_detail", main, "main", true, true],
  ]);
  assert.deepEqual(lines[1].argKeys, ["name", "root"]);
  assert.ok(!fs.existsSync(path.join(base, ".atlas")), "nothing was written under the home directory");
});
