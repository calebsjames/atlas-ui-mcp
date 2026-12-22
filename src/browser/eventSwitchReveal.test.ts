import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { AddressInfo, Socket } from "net";
import type { Browser, Page } from "playwright";
import { extractVueViewContainer } from "../analyzer/vueViewContainer.js";
import { labelTextSelector } from "../analyzer/eventSwitches.js";
import { planSectionReveal } from "./sectionReveal.js";
import { runAction } from "./actions.js";
import { captureFlow } from "../tools/captureFlow.js";
import { ComponentScanner } from "../scanner/componentScanner.js";
import { CacheManager } from "../cache/cacheManager.js";
import { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import { loadConfig } from "../config/configLoader.js";
import type { BrowserSession, FlowResult } from "./session.js";
import type { ResolvedFlowStep } from "./types.js";

/**
 * A dashboard driven by two state variables, each set by a child component's
 * event (a rail emits the section, a tab strip the tab), reported every
 * section `reachedBy: "unknown"`: no `@click="tab = 'x'"` sits in its own
 * template. capture_flow then landed on the default section without saying
 * so. Sections switched by a child's event are now revealed by clicking the
 * control labelled like the section's value (rail first, then tab), marked
 * inferred; a section that still cannot be revealed is a warning naming the
 * ones that can.
 */

const DASHBOARD = `<template>
  <div>
    <SideRail :sections="sections" @section-change="handleSectionChange" />
    <TabStrip v-model:active-tab="activeTab" :tabs="tabs" />
    <Overview v-if="activeSection === 'Dashboard' && activeTab === 'Overview'" />
    <Drafts v-if="activeSection === 'Projects' && activeTab === 'Drafts'" />
    <Invoices v-if="activeSection === 'Projects' && activeTab === 'Invoices'" />
    <AllProjects v-if="activeSection === 'Projects' && activeTab === 'All Projects'" />
    <Appointments v-else-if="activeSection === 'Appointments'" />
  </div>
</template>
<script setup lang="ts">
import { ref } from "vue";
const activeSection = ref("Dashboard");
const activeTab = ref("Overview");
function handleSectionChange(id: string) {
  activeSection.value = id;
  activeTab.value = FIRST_TAB[id];
}
</script>`;

const UNSWITCHED = `<template>
  <div>
    <SummaryPanel v-if="view === 'summary'" />
    <HistoryPanel v-if="view === 'history'" />
  </div>
</template>
<script setup lang="ts">
import { ref, watch } from "vue";
const view = ref("summary");
watch(() => store.mode, (m) => { view.value = TABLE[m]; });
</script>`;

test("sections set by a child's event are reached by clicks on the controls labelled like their values, coarse switch first", () => {
  const vc = extractVueViewContainer(DASHBOARD, "Dashboard")!;
  const byId = Object.fromEntries(vc.sections.map((s) => [s.id, s]));
  assert.equal(byId["Invoices"].reachedBy, "click");
  assert.deepEqual(
    byId["Invoices"].activators!.map((a) => [a.selector, a.inferred, a.via]),
    [
      [labelTextSelector("Projects"), true, "SideRail @section-change → handleSectionChange"],
      [labelTextSelector("Invoices"), true, "TabStrip v-model:active-tab"],
    ]
  );
  assert.equal(byId["Appointments"].reachedBy, "click");
  assert.equal(byId["Appointments"].activator?.selector, labelTextSelector("Appointments"));
  assert.ok(vc.sections.every((s) => s.reachedBy === "click"), JSON.stringify(vc.sections.map((s) => [s.id, s.reachedBy])));
});

test("other ways a child hands a value up count too; a native element does not", () => {
  const tpl = (binding: string, script = "") => `<template><div>
    ${binding}
    <A v-if="tab === 'a'" /><B v-if="tab === 'b'" />
  </div></template><script setup>${script}</script>`;
  for (const [binding, script] of [
    [`<Tabs @change="tab = $event" />`, ""],
    [`<Tabs @change="(id) => (tab = id)" />`, ""],
    [`<Tabs @change="pick($event, true)" />`, "function pick(v, flag) { tab.value = v; }"],
    [`<Tabs v-model="tab" />`, ""],
  ]) {
    const vc = extractVueViewContainer(tpl(binding, script), "X")!;
    assert.deepEqual(vc.sections.map((s) => s.reachedBy), ["click", "click"], binding);
    assert.equal(vc.sections[1].activator?.inferred, true);
  }
  const native = extractVueViewContainer(tpl(`<select @change="tab = $event.target.value"></select>`), "X")!;
  assert.deepEqual(native.sections.map((s) => s.reachedBy), ["unknown", "unknown"]);
});

test("labelTextSelector tolerates case, spacing, dashes and camelCase, and is anchored", () => {
  assert.equal(labelTextSelector("Line Items"), "text=/^\\s*Line[\\s_-]*Items\\s*$/i");
  const re = (v: string) => new RegExp(/^text=\/(.*)\/i$/.exec(labelTextSelector(v))![1], "i");
  assert.ok(re("line-items").test("Line Items"));
  assert.ok(re("lineItems").test("Line Items"));
  assert.ok(!re("Projects").test("All Projects"));
});

// ── the inferred clicks against a rendered page ────────────────────────────

const PAGE = `<!doctype html><title>dash</title>
<nav class="rail">
  ${["Dashboard", "Projects", "Appointments"].map((s) => `<button onclick="setSection('${s}')"><svg width="10" height="10"></svg><span>${s}</span></button>`).join("")}
</nav>
<h1 id="h"></h1><div id="tabs"></div><main id="body"></main>
<script>
const TABS = { Dashboard: ["Overview"], Projects: ["All Projects", "Drafts", "Invoices"], Appointments: [] };
let section = "Dashboard", tab = "Overview";
function render() {
  document.getElementById("h").textContent = section;
  document.getElementById("tabs").innerHTML = TABS[section]
    .map((t, i) => '<button data-tab="' + t + '"><span>' + t + '</span><span class="badge">' + (i + 2) + '</span></button>').join("");
  for (const b of document.querySelectorAll("#tabs button")) b.onclick = () => { tab = b.dataset.tab; render(); };
  document.getElementById("body").textContent = section + " / " + tab;
}
function setSection(s) { section = s; tab = TABS[s][0] || ""; render(); }
render();
</script>`;

async function withPage(fn: (page: Page) => Promise<void>): Promise<void> {
  const sockets = new Set<Socket>();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { chromium } = await import("playwright");
  const browser: Browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await fn(page);
  } finally {
    await browser.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("the planned reveal clicks open the section on a page whose tabs carry count badges", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-evsw-"));
  const file = path.join(dir, "Dashboard.vue");
  await fs.writeFile(file, DASHBOARD);
  try {
    await withPage(async (page) => {
      for (const [section, shows] of [
        ["Invoices", "Projects / Invoices"],
        ["Overview", "Dashboard / Overview"],
        ["All Projects", "Projects / All Projects"],
        ["Appointments", "Appointments / "],
      ] as const) {
        const plan = await planSectionReveal(file, "Dashboard", { sectionId: section });
        assert.equal(plan?.via, "click", section);
        assert.match(plan?.note ?? "", /inferred/);
        for (const a of plan!.actions!) {
          assert.equal(a.revealOf?.section, section);
          await runAction(page, { ...a, timeoutMs: 2000 });
        }
        assert.equal(await page.textContent("#body"), shows, section);
      }
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── capture_flow says when a section could not be revealed ──────────────────

test("capture_flow: a section that cannot be revealed is a warning naming the sections that can", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-evsw-flow-"));
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ dependencies: { vue: "^3.5.0", "vue-router": "^4" } }),
    "src/router/index.ts":
      `import { createRouter, createWebHistory } from "vue-router";\n` +
      `import Dashboard from "@/views/Dashboard.vue";\nimport Account from "@/views/Account.vue";\n` +
      `export default createRouter({ history: createWebHistory(), routes: [\n` +
      `  { path: "/dash", component: Dashboard },\n  { path: "/account", component: Account },\n] });\n`,
    "src/views/Dashboard.vue": DASHBOARD,
    "src/views/Account.vue": UNSWITCHED,
  };
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content);
  }
  const config = await loadConfig(root);
  let ran: ResolvedFlowStep[] = [];
  const session = {
    baseUrl: "http://x",
    accountContext: async () => ({}),
    runFlowDetailed: async (steps: ResolvedFlowStep[]): Promise<FlowResult> => {
      ran = steps;
      return {
        steps: steps.map((s) => ({
          label: s.label, url: s.url, finalUrl: s.url, title: "", performed: [], consoleErrors: [], pageErrors: [],
          failedRequests: [], requestCount: 0, apiCalls: [], clean: true, ...(s.warning ? { warning: s.warning } : {}),
        })),
        signedInAs: { profile: "default", loginConfigured: false, loggedIn: false, summary: "" } as FlowResult["signedInAs"],
      };
    },
  } as unknown as BrowserSession;
  try {
    const res = await captureFlow(
      { steps: [{ route: "/account", section: "history" }, { route: "/dash", section: "invoices" }] },
      session, new RouteAnalyzer(root, config), new ComponentScanner(root, config), new CacheManager(), {}
    );
    const body = JSON.parse((res.content[0] as { text: string }).text);
    assert.match(body.steps[0].warning, /^Section "history" of Account could not be revealed/);
    assert.match(body.steps[0].warning, /shows the page's default section, not that one/);
    assert.match(body.steps[0].warning, /No section of this page has a static reveal/);
    assert.equal(body.warnings.length, 1);
    assert.match(body.warnings[0], /^Step 1: Section "history"/);
    assert.equal(body.steps[1].warning, undefined, "an inferred click reveal is a reveal");
    assert.deepEqual(ran[1].actions!.map((a) => a.selector), [labelTextSelector("Projects"), labelTextSelector("Invoices")]);
    assert.equal(body.steps[0].finalUrl, "http://x/account");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ── a concrete path given as `route` is still the page its pattern renders ──

/**
 * ECS-1213: `{ route: "/shell/7f3a…", section: "Invoices" }` (the id already
 * filled in) matched no route PATTERN, was opened as an "unmapped route", and
 * its `section` was dropped: no reveal clicks, no warning, the default
 * section on screen. `{ url: … }` and `{ route: "/shell/:id" }` revealed it.
 */
async function staticFlow(steps: Array<Record<string, unknown>>, routes: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-evsw-concrete-"));
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ dependencies: { vue: "^3.5.0", "vue-router": "^4" } }),
    "src/router/index.ts":
      `import { createRouter, createWebHistory } from "vue-router";\n` +
      `import Dashboard from "@/views/Dashboard.vue";\n` +
      `export default createRouter({ history: createWebHistory(), routes: [\n${routes}\n] });\n`,
    "src/views/Dashboard.vue": DASHBOARD,
  };
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content);
  }
  const config = await loadConfig(root);
  let ran: ResolvedFlowStep[] = [];
  const session = {
    baseUrl: "http://x",
    accountContext: async () => ({}),
    runFlowDetailed: async (resolved: ResolvedFlowStep[]): Promise<FlowResult> => {
      ran = resolved;
      return {
        steps: resolved.map((s) => ({
          label: s.label, url: s.url, finalUrl: s.url, title: "", performed: [], consoleErrors: [], pageErrors: [],
          failedRequests: [], requestCount: 0, apiCalls: [], clean: true, ...(s.warning ? { warning: s.warning } : {}),
        })),
        signedInAs: { profile: "default", loginConfigured: false, loggedIn: false, summary: "" } as FlowResult["signedInAs"],
      };
    },
  } as unknown as BrowserSession;
  try {
    const res = await captureFlow(
      { steps: steps as never },
      session, new RouteAnalyzer(root, config), new ComponentScanner(root, config), new CacheManager(), {}
    );
    return { ran, body: JSON.parse((res.content[0] as { text: string }).text) };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("capture_flow: a concrete path as `route` reveals its section with the same clicks as the pattern, the url and the component", async () => {
  const clicks = [labelTextSelector("Projects"), labelTextSelector("Invoices")];
  const { ran, body } = await staticFlow(
    [
      { route: "/shell/7f3a-11", section: "Invoices" },
      { route: "/shell/:id", params: { id: "7f3a-11" }, section: "Invoices" },
      { url: "/shell/7f3a-11", section: "Invoices" },
      { component: "Dashboard", params: { id: "7f3a-11" }, section: "Invoices" },
      { route: "shell/7f3a-11?from=mail", section: "invoices" },
      { section: "Drafts" },
    ],
    `  { path: "/shell/:id", component: Dashboard },`
  );
  for (const i of [0, 1, 2, 3]) {
    assert.equal(ran[i].url, "http://x/shell/7f3a-11", `step ${i + 1}`);
    assert.deepEqual(ran[i].actions?.map((a) => a.selector), clicks, `step ${i + 1} runs the reveal clicks`);
    assert.equal(ran[i].actions?.[0].revealOf?.section, "Invoices");
  }
  assert.equal(ran[4].url, "http://x/shell/7f3a-11?from=mail", "the path is opened as given");
  assert.deepEqual(ran[4].actions?.map((a) => a.selector), clicks);
  // The flow knows which page a concrete route opened: a section-only step reveals on it.
  assert.deepEqual(ran[5].actions?.map((a) => a.selector), [labelTextSelector("Projects"), labelTextSelector("Drafts")]);
  assert.equal(body.warnings, undefined, JSON.stringify(body.warnings));
});

test("capture_flow: a `section` on a route no route map entry matches is an error, never a silent default view", async () => {
  const routes = `  { path: "/shell/:id", component: Dashboard },`;
  await assert.rejects(
    staticFlow([{ route: "/elsewhere/7f3a-11", section: "Invoices" }], routes),
    /Can't reveal section "Invoices": route \/elsewhere\/7f3a-11 matches no route in the route map/
  );
  // Without a section an unmapped path is still opened as given.
  const { ran } = await staticFlow([{ route: "/elsewhere/7f3a-11" }], routes);
  assert.equal(ran[0].url, "http://x/elsewhere/7f3a-11");
  // An unknown section of a concrete path names the valid ones, like the pattern does.
  await assert.rejects(staticFlow([{ route: "/shell/7f3a-11", section: "Nope" }], routes), /No section "Nope" on Dashboard.*Valid sections: "Overview"/);
});
