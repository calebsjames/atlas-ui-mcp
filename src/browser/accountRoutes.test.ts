import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { AddressInfo, Socket } from "net";
import { landingValue, resolveRoute } from "./resolveRoute.js";
import { openerKey } from "./mountPath.js";
import { BrowserSession } from "./session.js";
import { ComponentScanner } from "../scanner/componentScanner.js";
import { CacheManager } from "../cache/cacheManager.js";
import { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import { PropParser } from "../parser/propParser.js";
import { loadConfig } from "../config/configLoader.js";
import { dispatchToolCall, type ToolContext } from "../server/dispatch.js";
import type { BrowserConfig } from "../types.js";

/**
 * Placeholder ids sent renders to pages that could only fail: `/coach/1`
 * for a coach (400 on every call), and a modal reached through `/staff/1`
 * while a static page opened it from a list (and from `?openId=`). A route's id segment is now filled from the signed-in
 * account's own page (where its login landed), resolved after sign-in; a
 * routed ancestor that would need a guessed id costs more than an extra
 * app-state hop; a page that opens a record from `?openId=` is preferred;
 * and a role's own shell wins when it mounts the target.
 */

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ dependencies: { vue: "^3.5.0", "vue-router": "^4" } }),
  "src/router/index.ts":
    `import { createRouter, createWebHistory } from "vue-router";\n` +
    `import HomePage from "@/views/HomePage.vue";\n` +
    `import StaffPage from "@/views/StaffPage.vue";\n` +
    `import CoachPage from "@/views/CoachPage.vue";\n` +
    `export default createRouter({ history: createWebHistory(), routes: [\n` +
    `  { path: "/home", component: HomePage },\n` +
    `  { path: "/staff/:id", component: StaffPage },\n` +
    `  { path: "/coach/:coachId", component: CoachPage },\n` +
    `] });\n`,
  "src/views/HomePage.vue":
    `<template><main>\n` +
    `  <OrdersList v-if="currentView === 'Orders'" />\n` +
    `  <Customers v-if="currentView === 'Customers'" />\n` +
    `</main></template>\n` +
    `<script setup lang="ts">\nimport { ref } from "vue";\nimport { useRoute } from "vue-router";\n` +
    `import OrdersList from "@/components/OrdersList.vue";\nimport Customers from "@/components/Customers.vue";\n` +
    `const route = useRoute();\nconst currentView = ref((route.query.view as string) || "Customers");\n</script>\n`,
  "src/views/StaffPage.vue":
    `<template><div><button @click="showOrder = true">Open order</button><OrderModal v-if="showOrder" /></div></template>\n` +
    `<script setup lang="ts">\nimport { ref } from "vue";\nimport OrderModal from "@/components/OrderModal.vue";\nconst showOrder = ref(false);\n</script>\n`,
  "src/views/CoachPage.vue": `<template><div>coach</div></template>\n`,
  "src/components/Customers.vue": `<template><div>customers</div></template>\n`,
  "src/components/OrdersList.vue":
    `<template><div><OrderModal v-if="showModal" /></div></template>\n` +
    `<script setup lang="ts">\nimport { ref } from "vue";\nimport OrderModal from "@/components/OrderModal.vue";\n` +
    `import { useAutoOpen } from "@/composables/useAutoOpen";\nconst showModal = ref(false);\n` +
    `useAutoOpen((id: string) => { showModal.value = true; });\n</script>\n`,
  "src/components/OrderModal.vue": `<template><form>order</form></template>\n`,
  "src/composables/useAutoOpen.ts":
    `import { watch } from "vue";\nimport { useRoute } from "vue-router";\n` +
    `export function useAutoOpen(onOpen: (id: string) => void) {\n` +
    `  const route = useRoute();\n  watch(() => route.query.openId, (id) => { if (typeof id === "string") onOpen(id); }, { immediate: true });\n}\n`,
};

async function project() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-acct-"));
  for (const [rel, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content);
  }
  const config = await loadConfig(root);
  return {
    root,
    config,
    scanner: new ComponentScanner(root, config),
    cache: new CacheManager(),
    routeAnalyzer: new RouteAnalyzer(root, config),
  };
}

test("landingValue: a segment is taken from the landing URL only when the page matches up to it", () => {
  const seg = (p: string) => p.split("/");
  assert.equal(landingValue(seg("/coach/:id"), seg("/coach/c-9"), 2), "c-9");
  assert.equal(landingValue(seg("/coach-lead/:id/projects"), seg("/coach-lead/cl%201"), 2), "cl 1");
  assert.equal(landingValue(seg("/customer/:id"), seg("/home"), 2), undefined, "another page");
  assert.equal(landingValue(seg("/:slug"), seg("/home"), 1), undefined, "no static segment before it");
  assert.equal(landingValue(seg("/coach/:id/orders/:orderId"), seg("/coach/c-9"), 4), undefined, "past the landing path");
  assert.equal(landingValue(seg("/Coach/:id"), seg("/coach/c-9"), 2), "c-9", "case-insensitive static match");
});

test("a route's id segment is filled from the signed-in account's landing page, after params and before a guess", async () => {
  const h = await project();
  try {
    let asked = 0;
    const account = async () => {
      asked++;
      return { landingUrl: "http://x/coach/c-9" };
    };
    const own = await resolveRoute({ baseUrl: "http://x", route: "/coach/:coachId", account }, h.routeAnalyzer, h.scanner, h.cache);
    assert.equal(own.url, "http://x/coach/c-9");
    assert.deepEqual(own.accountParams, ["coachId"]);
    assert.deepEqual(own.guessedParams, []);

    const other = await resolveRoute({ baseUrl: "http://x", route: "/staff/:id", account }, h.routeAnalyzer, h.scanner, h.cache);
    assert.equal(other.url, "http://x/staff/1", "a page the account does not land on is still guessed");
    assert.deepEqual(other.guessedParams, ["id"]);

    asked = 0;
    const given = await resolveRoute(
      { baseUrl: "http://x", route: "/coach/:coachId", params: { coachId: "c-2" }, account },
      h.routeAnalyzer, h.scanner, h.cache
    );
    assert.equal(given.url, "http://x/coach/c-2", "params win");
    assert.equal(asked, 0, "the account is not asked for (no sign-in) when params fill every segment");

    const withDefault = await resolveRoute(
      { baseUrl: "http://x", route: "/coach/:coachId", defaultParams: { coachId: "cfg" }, account },
      h.routeAnalyzer, h.scanner, h.cache
    );
    assert.equal(withDefault.url, "http://x/coach/c-9", "the account's own id beats browser.routeParams");

    const failing = await resolveRoute(
      { baseUrl: "http://x", route: "/coach/:coachId", account: () => Promise.reject(new Error("login failed")) },
      h.routeAnalyzer, h.scanner, h.cache
    );
    assert.equal(failing.url, "http://x/coach/1", "a failed sign-in falls back to the guess");
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});

test("mount planning: a page that needs a guessed id loses to a static page that opens the record from ?openId=", async () => {
  const h = await project();
  try {
    const r = await resolveRoute({ baseUrl: "http://x", component: "OrderModal" }, h.routeAnalyzer, h.scanner, h.cache);
    assert.equal(r.url, "http://x/home?view=Orders");
    assert.deepEqual(r.guessedParams, []);
    const hops = r.mountPath!;
    assert.deepEqual(hops.map((x) => x.component), ["HomePage", "OrdersList", "OrderModal"]);
    assert.deepEqual(hops[2].opensByQuery, { key: "openId", readIn: "OrdersList via useAutoOpen" });
    // The skeleton handed to the agent carries no internal markers.
    assert.ok(!JSON.stringify(r.captureFlowSteps).includes("revealOf"));
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});

test("mount planning: a role's own shell wins when it mounts the target", async () => {
  const h = await project();
  try {
    const r = await resolveRoute(
      { baseUrl: "http://x", component: "OrderModal", account: async () => ({ landingUrl: "http://x/staff/s-1" }) },
      h.routeAnalyzer, h.scanner, h.cache
    );
    assert.equal(r.url, "http://x/staff/s-1");
    assert.deepEqual(r.accountParams, ["id"]);
    assert.deepEqual(r.mountPath!.map((x) => x.component), ["StaffPage", "OrderModal"]);
  } finally {
    await fs.rm(h.root, { recursive: true, force: true });
  }
});

test("openerKey reads record-opening query keys only", () => {
  assert.equal(openerKey("const id = route.query.openId"), "openId");
  assert.equal(openerKey("route.query?.selectedId"), "selectedId");
  assert.equal(openerKey('useRoute().query["editId"]'), "editId");
  assert.equal(openerKey("route.query.coachId; route.query.view"), undefined, "a filter id and a view name are not openers");
});

// ── through render_component, signed in as a role whose login lands on its own page ──────────

test("render_component as a role resolves the route after sign-in, with the role's own id", async () => {
  const sockets = new Set<Socket>();
  const navs: string[] = [];
  const server = http.createServer((req, res) => {
    const p = new URL(req.url || "/", "http://x").pathname;
    navs.push(p);
    res.writeHead(200, { "content-type": "text/html" });
    if (p === "/login") {
      return res.end(`<!doctype html><title>login</title><button id="go" onclick="location.href='/coach/c-77'">Log in</button>`);
    }
    res.end(`<!doctype html><title>${p}</title>`);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const h = await project();
  const login = (lands: string) => ({ url: "/login", actions: [{ type: "click", selector: "#go", timeoutMs: 1500 }], successUrlIncludes: lands });
  const browserConfig = {
    devServerUrl: base,
    headless: true,
    outputDir: path.join(h.root, "caps"),
    login: { url: "/login", actions: [], successUrlIncludes: "/login" },
    profiles: { coach: login("/coach/") },
  } as unknown as BrowserConfig;
  const ctx: ToolContext = {
    workspaceRoot: h.root,
    config: h.config,
    browserConfig,
    scanner: h.scanner,
    parser: new PropParser(),
    cache: h.cache,
    routeAnalyzer: h.routeAnalyzer,
    browser: new BrowserSession(h.root, browserConfig),
  };
  try {
    const res = (await dispatchToolCall("render_component", { component: "CoachPage", loginAs: "coach" }, ctx)) as {
      content: Array<{ text?: string }>;
      isError?: boolean;
    };
    assert.ok(!res.isError, res.content[0].text);
    const body = JSON.parse(res.content[0].text!);
    assert.equal(body.resolved.url, `${base}/coach/c-77`);
    assert.deepEqual(body.resolved.accountParams, ["coachId"]);
    assert.equal(body.resolved.guessedParams, undefined);
    assert.ok(body.notes.some((n: string) => /Filled coachId from the signed-in account's own page/.test(n)));
    assert.ok(!navs.includes("/coach/1"), "never opened the placeholder");
    assert.equal(body.title, "/coach/c-77");
  } finally {
    await ctx.browser.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(h.root, { recursive: true, force: true });
  }
});
