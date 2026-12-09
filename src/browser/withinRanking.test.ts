import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import type { AddressInfo, Socket } from "net";
import type { Browser, Page } from "playwright";
import { describeAction, runAction, splitNth } from "./actions.js";
import type { FlowAction } from "./types.js";

/**
 * Two selector failures from the self-reviews, each a re-run or a wrong click:
 *
 * - `within` takes the innermost container holding the text, and when two do
 *   (a featured card whose list mentions another card's title, and that card),
 *   it took the first in page order: "Book Now within Solo + Guest" opened
 *   the featured card. It now prefers the container whose own label is the
 *   text, says which container it used, and errors on a real tie.
 * - `>> nth=N` counted hidden matches (a hidden desktop duplicate at phone
 *   width), so `nth=0` timed out with visible buttons on screen. A trailing
 *   nth now counts visible matches.
 */

const CARDS = `<!doctype html><title>idle</title>
<section class="pricing">
  <div class="card featured"><h3>Family Plan</h3>
    <ul><li>Solo + Guest</li><li>Duo</li><li>Kids</li></ul>
    <button onclick="document.title='book family'">Book Now</button></div>
  <div class="card"><h3>Solo + Guest</h3><p>One adult</p>
    <button onclick="document.title='book solo'">Book Now</button></div>
  <div class="card"><h3>Kids</h3>
    <button onclick="document.title='book kids'">Book Now</button></div>
</section>
<section class="twins">
  <div class="twin"><h4>Gift card</h4><button onclick="document.title='gift a'">Buy</button></div>
  <div class="twin"><h4>Gift card</h4><button onclick="document.title='gift b'">Buy</button></div>
</section>
<section class="rows">
  <div class="row"><span>Lefty</span><button onclick="document.title='pick lefty'">Pick</button></div>
  <div class="row"><span>Righty only, not Lefty</span><button onclick="document.title='pick righty'">Pick</button></div>
</section>
<div class="responsive">
  <button class="desk" style="display:none" onclick="document.title='hidden 0'">Add</button>
  <button class="desk" style="display:none" onclick="document.title='hidden 1'">Add</button>
  <button class="mob" onclick="document.title='visible 0'">Add</button>
  <button class="mob" onclick="document.title='visible 1'">Add</button>
</div>`;

async function withPage(fn: (page: Page) => Promise<void>): Promise<void> {
  const sockets = new Set<Socket>();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(CARDS);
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

const click = (selector: string, within?: string, timeoutMs = 2500): FlowAction => ({
  type: "click",
  selector,
  ...(within ? { within } : {}),
  timeoutMs,
});

async function clickAndTitle(page: Page, a: FlowAction): Promise<{ title: string; performed: string }> {
  await page.evaluate(() => (document.title = "idle"));
  const out = await runAction(page, a);
  return { title: await page.title(), performed: describeAction(a, out?.detail) };
}

test("within: the card whose heading is the text wins over a card that only lists it", async () => {
  await withPage(async (page) => {
    for (const [within, title] of [
      ["Solo + Guest", "book solo"],
      ["Kids", "book kids"],
      ["Family Plan", "book family"],
    ] as const) {
      const r = await clickAndTitle(page, click('button:has-text("Book Now")', within));
      assert.equal(r.title, title, within);
    }
    // Playwright-syntax selector takes the same ranking.
    const r = await clickAndTitle(page, click("text=Book Now", "Solo + Guest"));
    assert.equal(r.title, "book solo");
  });
});

test("within: performed names the container used, and the one it was preferred over", async () => {
  await withPage(async (page) => {
    const r = await clickAndTitle(page, click('button:has-text("Book Now")', "Solo + Guest"));
    assert.match(r.performed, /^click button:has-text\("Book Now"\) within "Solo \+ Guest" — in <div\.card> "Solo \+ Guest/);
    assert.match(r.performed, /chosen of 2 containers holding the text \(a heading or label in it is exactly the text\)/);
    assert.match(r.performed, /not <div\.card\.featured> "Family Plan/);
    // A single container is named too.
    const one = await clickAndTitle(page, click("button", "One adult"));
    assert.equal(one.title, "book solo");
    assert.match(one.performed, /— in <div\.card> "Solo \+ Guest One adult/);
    assert.doesNotMatch(one.performed, /chosen of/);
  });
});

test("within: an exact text match beats a substring, and a real tie is an error listing the candidates", async () => {
  await withPage(async (page) => {
    const r = await clickAndTitle(page, click("button", "Lefty"));
    assert.equal(r.title, "pick lefty", "the row that is exactly 'Lefty' wins over one that mentions it");

    await page.evaluate(() => (document.title = "idle"));
    await assert.rejects(runAction(page, click("button", "Gift card")), (err: Error) => {
      assert.match(err.message, /2 containers hold both that text and a visible match, and none is a better match/);
      assert.match(err.message, /1\) <div\.twin> "Gift card Buy"; 2\) <div\.twin> "Gift card Buy"/);
      assert.match(err.message, /Make "within" text only the one you mean contains/);
      return true;
    });
    assert.equal(await page.title(), "idle", "nothing was clicked");
  });
});

test(">> nth=N counts visible matches (hidden responsive duplicates are skipped first)", async () => {
  await withPage(async (page) => {
    assert.equal((await clickAndTitle(page, click('.responsive button:has-text("Add") >> nth=0'))).title, "visible 0");
    assert.equal((await clickAndTitle(page, click('.responsive button:has-text("Add") >> nth=1'))).title, "visible 1");
    assert.equal((await clickAndTitle(page, click(".responsive button >> nth=-1"))).title, "visible 1");
    // Past the visible matches: the error says nth counts visible ones.
    await assert.rejects(runAction(page, click(".responsive button >> nth=2", undefined, 800)), /only 2 visible match\(es\) \(4 in all\), so `>> nth=2` has nothing to pick/);
    // With within, nth counts that container's visible matches.
    assert.equal((await clickAndTitle(page, click("button >> nth=0", "Kids"))).title, "book kids");
  });
});

test("splitNth takes only a trailing nth", () => {
  assert.deepEqual(splitNth("button >> nth=1"), { selector: "button", nth: 1 });
  assert.deepEqual(splitNth('text=Add >>nth=-1'), { selector: "text=Add", nth: -1 });
  assert.deepEqual(splitNth("tr >> nth=0 >> button"), { selector: "tr >> nth=0 >> button" });
  assert.deepEqual(splitNth("nth=0"), { selector: "nth=0" });
  assert.deepEqual(splitNth("button"), { selector: "button" });
});
