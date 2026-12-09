import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { AddressInfo, Socket } from "net";
import { BrowserBusyError, BrowserSession } from "./session.js";
import type { BrowserConfig } from "../types.js";

/**
 * Two agents driving one atlas-ui server at once closed each other's page
 * ("Target page, context or browser has been closed"): every call opens a
 * fresh page and retires the profile's previous one, and reset_login drops
 * every profile. Calls now queue on the browser, and one that waits past
 * `browser.busyTimeoutMs` fails with a "browser is busy" error instead of
 * hanging; the queue keeps moving after it gives up.
 */

async function withSession(
  fn: (ctx: { session: BrowserSession; base: string; navs: string[] }) => Promise<void>,
  extra: Partial<BrowserConfig> = {}
): Promise<void> {
  const sockets = new Set<Socket>();
  const navs: string[] = [];
  const server = http.createServer((req, res) => {
    const p = new URL(req.url || "/", "http://x").pathname;
    navs.push(p);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>${p.slice(1) || "root"}</title><p>${p}</p>`);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-queue-"));
  const session = new BrowserSession(out, { devServerUrl: base, headless: true, outputDir: out, ...extra } as BrowserConfig);
  try {
    await fn({ session, base, navs });
  } finally {
    await session.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(out, { recursive: true, force: true });
  }
}

test("two calls at once on one profile queue instead of closing each other's page", async () => {
  await withSession(async ({ session, base, navs }) => {
    const [slow, fast, flow] = await Promise.all([
      session.capture(`${base}/slow`, { requireAuth: false, settleMs: 700 }),
      session.capture(`${base}/fast`, { requireAuth: false }),
      session.runFlowDetailed([{ label: "f", url: `${base}/flow`, noScreenshot: true }], { requireAuth: false }),
    ]);
    assert.equal(slow.title, "slow");
    assert.ok(slow.screenshotBase64.length > 0, "the slow call's page was still open for its screenshot");
    assert.equal(fast.title, "fast");
    assert.equal(flow.steps[0].title, "flow");
    assert.equal(flow.steps[0].error, undefined);
    assert.deepEqual(navs.filter((n) => n !== "/favicon.ico"), ["/slow", "/fast", "/flow"], "one at a time, in call order");
  });
});

test("reset_login waits for a running call instead of dropping its page", async () => {
  await withSession(async ({ session, base }) => {
    const pending = session.capture(`${base}/slow`, { requireAuth: false, settleMs: 800 });
    await new Promise((r) => setTimeout(r, 300)); // the capture's page is open and settling
    const [page, reset] = await Promise.all([pending, session.resetLogin({ relogin: false })]);
    assert.equal(page.title, "slow");
    assert.ok(page.screenshotBase64.length > 0);
    assert.deepEqual(reset, { loggedIn: false });
  });
});

test("a call that waits past busyTimeoutMs fails with a busy error naming the holder, and the queue moves on", async () => {
  await withSession(
    async ({ session, base }) => {
      const holder = session.capture(`${base}/slow`, { requireAuth: false, settleMs: 1200 });
      await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      await assert.rejects(session.capture(`${base}/fast`, { requireAuth: false }), (err: Error) => {
        assert.ok(err instanceof BrowserBusyError);
        assert.match(err.message, /^The browser is busy: another call \(capture \/slow, running \d+ s\) holds it/);
        assert.match(err.message, /this call \(capture \/fast\) waited 0 s/);
        assert.match(err.message, /run one at a time/);
        return true;
      });
      assert.ok(Date.now() - started < 1000, "gave up at the limit, not when the holder finished");
      assert.equal((await holder).title, "slow");
      const after = await session.capture(`${base}/after`, { requireAuth: false });
      assert.equal(after.title, "after", "the waiter that gave up did not block the queue");
    },
    { busyTimeoutMs: 300 }
  );
});
