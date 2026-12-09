import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { dispatchToolCall, type ToolContext } from "../server/dispatch.js";
import { loadConfig } from "../config/configLoader.js";
import { loadDotEnvFiles } from "../config/dotenv.js";
import { ComponentScanner } from "../scanner/componentScanner.js";
import { CacheManager } from "../cache/cacheManager.js";
import { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import { PropParser } from "../parser/propParser.js";
import { BrowserSession } from "./session.js";

/**
 * Asking for a role that has no `browser.profiles` entry said only "Unknown
 * loginAs" — not what to add or where. A profile whose `${ENV_VAR}` was not
 * set launched the browser, ran the login twice and blamed `browser.login`.
 * And the workspace `.env` was read once at startup, so credentials added for
 * a new profile were invisible until the server was restarted, although
 * reset_login says no restart is needed.
 */

async function devServer(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Fixture App</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function workspace(config: object, devServerUrl: string): Promise<{ ctx: ToolContext; root: string }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-profile-")));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { vue: "^3" } }));
  fs.writeFileSync(path.join(root, ".atlas-ui.json"), JSON.stringify({ browser: { devServerUrl, ...config } }));
  const loaded = await loadConfig(root);
  const browserConfig = loaded.browser || {};
  return {
    root,
    ctx: {
      workspaceRoot: root, config: loaded, browserConfig,
      scanner: new ComponentScanner(root, loaded), parser: new PropParser(), cache: new CacheManager(),
      routeAnalyzer: new RouteAnalyzer(root, loaded), browser: new BrowserSession(root, browserConfig),
    },
  };
}

const errorOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text).error as string;

const loginBlock = (emailVar: string, passwordVar: string) => ({
  url: "/sign-in",
  actions: [
    { type: "fill", selector: "#email", text: `\${${emailVar}}` },
    { type: "fill", selector: "#password", text: `\${${passwordVar}}` },
    { type: "click", selector: "button[type=submit]" },
  ],
  successUrlIncludes: "/home",
});

test("loginAs with no such profile says exactly what to add, and where", async () => {
  const dev = await devServer();
  const { ctx, root } = await workspace({ login: loginBlock("T_ADMIN_EMAIL", "T_ADMIN_PASSWORD"), profiles: { coach: loginBlock("T_COACH_EMAIL", "T_COACH_PASSWORD") } }, dev.base);
  try {
    const r = await dispatchToolCall("check_page", { url: "/", loginAs: "viewer" }, ctx);
    assert.equal((r as { isError?: boolean }).isError, true);
    const error = errorOf(r);
    assert.match(error, /No browser profile named "viewer"/);
    assert.ok(error.includes(path.join(root, ".atlas-ui.json")), "names the file");
    assert.ok(error.includes('"profiles"') && error.includes('"viewer"'), "shows the entry to add");
    assert.match(error, /\$\{VIEWER_EMAIL\}/, "shows credentials as env references, not values");
    assert.ok(error.includes(path.join(root, ".env")), "says where the credentials go");
    assert.match(error, /reset_login/);
    assert.match(error, /Configured profiles: coach/);
    assert.match(error, /default login \(omit loginAs\)/);
    assert.equal(ctx.browser.loginState().browserLaunched, false);
  } finally {
    await ctx.browser.close();
    await dev.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a profile whose env vars are not set fails before the browser starts, naming the variables and the profile", async () => {
  const dev = await devServer();
  const { ctx, root } = await workspace({ profiles: { viewer: loginBlock("T_VIEWER_EMAIL_UNSET", "T_VIEWER_PASSWORD_UNSET") } }, dev.base);
  try {
    const r = await dispatchToolCall("check_page", { url: "/", loginAs: "viewer" }, ctx);
    assert.equal((r as { isError?: boolean }).isError, true);
    const error = errorOf(r);
    assert.match(error, /browser\.profiles\.viewer/);
    assert.match(error, /T_VIEWER_EMAIL_UNSET/);
    assert.match(error, /T_VIEWER_PASSWORD_UNSET/);
    assert.ok(error.includes(path.join(root, ".env")));
    assert.match(error, /reset_login/);
    assert.equal(ctx.browser.loginState().browserLaunched, false, "no browser for a login that cannot be typed");
    // Not remembered as a failed login: once the variables exist the next call just signs in.
    assert.equal(ctx.browser.loginState().profiles?.[0].error, undefined);
  } finally {
    await ctx.browser.close();
    await dev.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reset_login re-reads the workspace .env: credentials added or changed after startup are picked up", async () => {
  const dev = await devServer();
  const { ctx, root } = await workspace({ profiles: { viewer: loginBlock("T_RELOAD_EMAIL", "T_RELOAD_PASSWORD") } }, dev.base);
  const envFile = path.join(root, ".env");
  process.env.T_RELOAD_REAL = "from-the-real-environment";
  try {
    fs.writeFileSync(envFile, "T_RELOAD_EMAIL=first@example.test\nT_RELOAD_REAL=from-dotenv\n");
    loadDotEnvFiles([root]); // server startup
    assert.equal(process.env.T_RELOAD_EMAIL, "first@example.test");
    assert.equal(process.env.T_RELOAD_PASSWORD, undefined);

    fs.writeFileSync(envFile, "T_RELOAD_EMAIL=second@example.test\nT_RELOAD_PASSWORD=added-later\nT_RELOAD_REAL=from-dotenv\n");
    const r = await dispatchToolCall("reset_login", { loginAs: "viewer", relogin: false }, ctx);
    assert.ok(!(r as { isError?: boolean }).isError, JSON.stringify(r));
    assert.equal(process.env.T_RELOAD_PASSWORD, "added-later", "a variable added after startup");
    assert.equal(process.env.T_RELOAD_EMAIL, "second@example.test", "a value changed after startup");
    assert.equal(process.env.T_RELOAD_REAL, "from-the-real-environment", "a real environment variable is never overridden");

    fs.writeFileSync(envFile, "T_RELOAD_EMAIL=third@example.test\n");
    await dispatchToolCall("server_info", { refresh: true }, ctx);
    assert.equal(process.env.T_RELOAD_EMAIL, "third@example.test", "server_info refresh re-reads it too");
  } finally {
    for (const k of ["T_RELOAD_EMAIL", "T_RELOAD_PASSWORD", "T_RELOAD_REAL"]) delete process.env[k];
    await ctx.browser.close();
    await dev.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("with several roots the first that defines a variable wins, on every reload", () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-env-a-"));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-env-b-"));
  try {
    fs.writeFileSync(path.join(b, ".env"), "T_MULTI_SHARED=from-b\nT_MULTI_ONLY_B=b\n");
    loadDotEnvFiles([a, b]); // a worktree without a .env: the configured checkout's is used
    assert.equal(process.env.T_MULTI_SHARED, "from-b");
    fs.writeFileSync(path.join(a, ".env"), "T_MULTI_SHARED=from-a\n");
    loadDotEnvFiles([a, b]);
    assert.equal(process.env.T_MULTI_SHARED, "from-a");
    assert.equal(process.env.T_MULTI_ONLY_B, "b");
    loadDotEnvFiles([a, b]);
    assert.equal(process.env.T_MULTI_SHARED, "from-a", "stable across reloads");
  } finally {
    for (const k of ["T_MULTI_SHARED", "T_MULTI_ONLY_B"]) delete process.env[k];
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
