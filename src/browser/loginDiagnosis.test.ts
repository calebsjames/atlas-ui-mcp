import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { BrowserSession } from "./session.js";
import { explainLoginFailure } from "./loginDiagnosis.js";

/**
 * A login that never reached its success check said only "waitForURL: Timeout
 * … Check browser.login selectors, success check, and credentials". On a dev
 * server whose backend was not running that sent every reader to the wrong
 * place: the form and the credentials were fine, the sign-in request had
 * nowhere to go. The page's own traffic during the login names the cause.
 */

type Api = "down" | "rejects" | "no-cors" | "none";

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function fixture(kind: Api): Promise<{ base: string; apiOrigin: string; close: () => Promise<void> }> {
  const servers: http.Server[] = [];
  let apiPort: number;
  if (kind === "down" || kind === "none") {
    apiPort = await closedPort();
  } else {
    const api = http.createServer((req, res) => {
      const cors = kind === "rejects" ? { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } : {};
      if (req.method === "OPTIONS") return void res.writeHead(204, cors).end();
      res.writeHead(401, { "content-type": "application/json", ...cors });
      res.end('{"message":"bad credentials"}');
    });
    apiPort = await listen(api);
    servers.push(api);
  }
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const submit =
    kind === "none"
      ? "/* a button that submits nothing */"
      : `fetch("${apiOrigin}/auth/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});`;
  const app = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<!doctype html><title>Fixture App</title><input id="email"><input id="password" type="password">` +
        `<button id="go" onclick='${submit}'>Sign in</button>`
    );
  });
  const appPort = await listen(app);
  servers.push(app);
  return {
    base: `http://127.0.0.1:${appPort}`,
    apiOrigin,
    close: async () => {
      for (const s of servers) {
        s.closeAllConnections?.();
        await new Promise<void>((r) => s.close(() => r()));
      }
    },
  };
}

async function loginError(kind: Api): Promise<{ message: string; apiOrigin: string; base: string }> {
  const fx = await fixture(kind);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-login-diag-"));
  process.env.T_DIAG_EMAIL = "someone@example.test";
  process.env.T_DIAG_PASSWORD = "not-a-real-password";
  const session = new BrowserSession(root, {
    devServerUrl: fx.base,
    headless: true,
    outputDir: path.join(root, "caps"),
    login: {
      url: "/sign-in",
      actions: [
        { type: "fill", selector: "#email", text: "${T_DIAG_EMAIL}" },
        { type: "fill", selector: "#password", text: "${T_DIAG_PASSWORD}" },
        { type: "click", selector: "#go" },
      ],
      successUrlIncludes: "/home",
      successTimeoutMs: 1500,
    },
  } as never);
  try {
    await session.capture(`${fx.base}/orders`, {});
    assert.fail("the login cannot succeed in this fixture");
  } catch (err) {
    return { message: (err as Error).message, apiOrigin: fx.apiOrigin, base: fx.base };
  } finally {
    await session.close();
    await fx.close();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.T_DIAG_EMAIL;
    delete process.env.T_DIAG_PASSWORD;
  }
  throw new Error("unreachable");
}

test("a backend that is not running is named as the cause, not the selectors or credentials", async () => {
  const { message, apiOrigin } = await loginError("down");
  assert.match(message, /Login pre-step failed/);
  assert.match(message, /The server the app calls did not answer/);
  assert.ok(message.includes(apiOrigin), message);
  assert.match(message, /POST \/auth\/sign-in/);
  assert.match(message, /CONNECTION_REFUSED/);
  assert.ok(!/Check browser\.login selectors/.test(message), "the generic hint is replaced by the cause");
  assert.ok(!message.includes("not-a-real-password"));
});

test("credentials the server refuses are named with the status", async () => {
  const { message } = await loginError("rejects");
  assert.match(message, /The server refused the sign-in: POST \/auth\/sign-in answered 401/);
  assert.match(message, /Check the credentials/);
});

test("a call the browser blocks for its origin is named as CORS, with the origin to allow", async () => {
  const { message, base } = await loginError("no-cors");
  assert.match(message, /blocked the app's request/);
  assert.match(message, /CORS/);
  assert.ok(message.includes(base), "names the dev server's origin");
});

test("a submit action that sends nothing says so", async () => {
  const { message } = await loginError("none");
  assert.match(message, /sent no request after the login actions ran/);
});

test("traffic that explains nothing adds nothing", () => {
  const post = { url: "http://localhost:5001/auth/sign-in", method: "POST", resourceType: "fetch", status: 200 };
  assert.equal(explainLoginFailure({ requests: [post], failedRequests: [], consoleErrors: [] }, "http://localhost:5173"), "");
  // Static assets failing is not a sign-in failure.
  const img = { url: "http://localhost:5173/logo.png", method: "GET", resourceType: "image", failure: "net::ERR_CONNECTION_REFUSED" };
  assert.equal(explainLoginFailure({ requests: [post], failedRequests: [img], consoleErrors: [] }, "http://localhost:5173"), "");
});
