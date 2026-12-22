import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { AddressInfo, Socket } from "net";
import { BrowserSession } from "./session.js";
import { measureTargets } from "./actions.js";
import type { BrowserConfig } from "../types.js";
import type { Measurement } from "./types.js";

/**
 * Three reporting gaps from the self-reviews:
 *  - a step that changed the URL without navigating (router.replace, a click)
 *    reported no URL, so an address swap could not be checked: every step
 *    now carries `finalUrl`;
 *  - `horizontalOverflow` was `scrollWidth > innerWidth`, true on pages whose
 *    html/body clip overflow (an off-canvas drawer), so a clean page read as
 *    overflowing;
 *  - a measure right after a step's viewport change described the previous
 *    width (the resize event fires a frame later, the framework re-renders
 *    after it).
 */

const PAGES: Record<string, string> = {
  "/start": `<!doctype html><title>start</title><button id="go" onclick="history.pushState({}, '', '/next?tab=2'); document.title='moved'">Go</button>`,
  "/clip-drawer": `<!doctype html><title>drawer</title><style>html{overflow-x:hidden}body{margin:0}
    .drawer{position:absolute;top:0;left:100%;width:300px;height:100px;background:#ccc}</style>
    <main>content</main><div class="drawer">menu</div>`,
  "/clip-cut": `<!doctype html><title>cut</title><style>body{overflow-x:clip;margin:0}</style>
    <table class="wide" style="width:2000px"><tr><td>a very wide table</td></tr></table>`,
  "/clip-scroller": `<!doctype html><title>scroller</title><style>html{overflow-x:hidden}body{margin:0}
    .drawer{position:absolute;top:0;left:100%;width:300px;height:10px}</style>
    <div style="overflow-x:auto;width:200px"><div style="width:1500px">wide in its own scroller</div></div><div class="drawer"></div>`,
  "/styled": `<!doctype html><title>styled</title><button id="save" style="background-color:rgb(1, 2, 3);border-radius:7px">Save</button><p class="note" style="color:rgb(9, 8, 7)">n</p>`,
  "/plain-wide": `<!doctype html><title>wide</title><style>body{margin:0}</style><div style="width:2000px">wide</div>`,
  "/resize": `<!doctype html><title>resize</title><div id="box" style="height:10px;width:400px;background:red"></div><script>
    // Like an app's debounced window-size composable: the re-render lands 150 ms after the resize event.
    let t;
    addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => {
      document.getElementById("box").style.width = (innerWidth < 500 ? 100 : 400) + "px";
    }, 150); });
  </script>`,
};

async function withSession(fn: (ctx: { session: BrowserSession; base: string }) => Promise<void>): Promise<void> {
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const p = new URL(req.url || "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGES[p] ?? `<!doctype html><title>${p}</title>`);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-layout-"));
  const session = new BrowserSession(out, { devServerUrl: base, headless: true, outputDir: out, viewport: { width: 800, height: 600 } } as BrowserConfig);
  try {
    await fn({ session, base });
  } finally {
    await session.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(out, { recursive: true, force: true });
  }
}

test("every flow step reports where the page ended, including a URL change made by a click", async () => {
  await withSession(async ({ session, base }) => {
    const flow = await session.runFlowDetailed(
      [
        { label: "start", url: `${base}/start`, noScreenshot: true },
        { label: "click", actions: [{ type: "click", selector: "#go" }], noScreenshot: true },
      ],
      { requireAuth: false }
    );
    assert.equal(flow.steps[0].finalUrl, `${base}/start`);
    assert.equal(flow.steps[1].url, undefined, "the step did not navigate");
    assert.equal(flow.steps[1].finalUrl, `${base}/next?tab=2`);
    const page = await session.capture(`${base}/start`, { requireAuth: false, actions: [{ type: "click", selector: "#go" }] });
    assert.equal(page.finalUrl, `${base}/next?tab=2`);
  });
});

test("horizontal overflow respects html/body clipping, and names what is cut off", async () => {
  await withSession(async ({ session, base }) => {
    const measure = async (p: string): Promise<Measurement["page"]> => {
      const r = await session.capture(`${base}${p}`, { requireAuth: false, measure: ["body"] });
      return r.measurements![0].page;
    };
    const drawer = await measure("/clip-drawer");
    assert.ok(drawer.scrollWidth > drawer.viewportWidth, "the page is wider than the viewport");
    assert.equal(drawer.horizontalOverflow, false, "an off-canvas drawer under a clip is not overflow");
    assert.equal(drawer.clippedX, "html");

    const cut = await measure("/clip-cut");
    assert.equal(cut.horizontalOverflow, true, "visible content cut off at the right edge is");
    assert.equal(cut.clippedX, "body");
    assert.match(cut.overflowingElements?.[0] ?? "", /^<table\.wide> right edge 2000px$/);
    assert.equal(cut.overflowingElements?.length, 1, "the outermost element only, not its cells");

    const scroller = await measure("/clip-scroller");
    assert.equal(scroller.horizontalOverflow, false, "content wider than its own scroller is not page overflow");

    const wide = await measure("/plain-wide");
    assert.equal(wide.horizontalOverflow, true, "an unclipped wide page still overflows");
    assert.equal(wide.clippedX, undefined);
  });
});

test("a measure after a step's viewport change sees the new layout", async () => {
  await withSession(async ({ session, base }) => {
    const flow = await session.runFlowDetailed(
      [
        { label: "desktop", url: `${base}/resize`, viewport: { width: 1000, height: 600 }, actions: [{ type: "measure", selector: "#box" }], noScreenshot: true },
        { label: "phone", viewport: { width: 390, height: 800 }, actions: [{ type: "measure", selector: "#box" }], noScreenshot: true },
        { label: "tablet", viewport: { width: 768, height: 1000 }, actions: [{ type: "measure", selector: "#box" }], noScreenshot: true },
      ],
      { requireAuth: false }
    );
    const widths = flow.steps.map((s) => [s.measurements![0].page.viewportWidth, s.measurements![0].elements[0].width]);
    assert.deepEqual(widths, [[1000, 400], [390, 100], [768, 400]]);
  });
});

/**
 * ECS-1213: check_page / render_component `measure` took selectors only and
 * returned the default computed styles, so a call asking about
 * background-color got display / position / overflow back and no hint.
 */
test("capture's measure reads the computed styles it is asked for, per entry or for all entries", async () => {
  await withSession(async ({ session, base }) => {
    const plain = await session.capture(`${base}/styled`, { requireAuth: false, measure: ["#save"] });
    assert.deepEqual(Object.keys(plain.measurements![0].elements[0].styles), ["display", "position", "overflow-x", "overflow-y", "z-index", "font-size"], "a bare selector keeps the default set");

    const r = await session.capture(`${base}/styled`, {
      requireAuth: false,
      measure: [{ selector: "#save", properties: ["background-color"] }, ".note"],
      measureProperties: ["color", "border-radius"],
    });
    assert.equal(r.actionError, undefined);
    assert.deepEqual(r.measurements!.map((m) => m.selector), ["#save", ".note"]);
    assert.deepEqual(r.measurements![0].elements[0].styles, { "background-color": "rgb(1, 2, 3)" }, "an entry's own properties win");
    assert.deepEqual(r.measurements![1].elements[0].styles, { color: "rgb(9, 8, 7)", "border-radius": "0px" }, "measureProperties covers entries that name none");
  });
});

test("measure entries are validated before any browser work", () => {
  assert.deepEqual(measureTargets(undefined), []);
  assert.deepEqual(measureTargets(["#a", { selector: ".b", properties: ["color"] }]), [{ selector: "#a" }, { selector: ".b", properties: ["color"] }]);
  assert.deepEqual(measureTargets("#a", "color"), [{ selector: "#a", properties: ["color"] }], "a lone string is one entry");
  assert.throws(() => measureTargets([{ properties: ["color"] }]), /measure\[0\] must be a selector or \{selector, properties\}/);
  assert.throws(() => measureTargets(["#a"], [1]), /measureProperties must be a list of CSS property names/);
  assert.throws(() => measureTargets(undefined, ["color"]), /measureProperties needs `measure`/);
});
