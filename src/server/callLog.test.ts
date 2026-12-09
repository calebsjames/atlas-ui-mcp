import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callLogDir, deriveEmpty, redactArgs, withCallLog, type CallLogLine } from "./callLog.js";

/**
 * The server recorded nothing about its own calls, so "which tool fails" and
 * "which tool silently finds nothing" were answered from memory. Every test
 * here points the log at a temp directory: the suite never writes to the
 * user's home.
 */

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "atlas-calllog-"));
}

function lines(dir: string): CallLogLine[] {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return files.flatMap((f) =>
    fs
      .readFileSync(path.join(dir, f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as CallLogLine)
  );
}

const answeredBy = () => ({ targetRoot: "/work/app", branch: "feature/x" });
const text = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

const CONTRACT_KEYS = [
  "ts", "server", "version", "tool", "argKeys", "args", "durationMs", "ok", "resultChars", "empty", "targetRoot",
  "branch", "cwd", "pid",
];

test("a successful call writes one line with the contract's fields", async () => {
  const dir = tempDir();
  const env = { ATLAS_CALL_LOG_DIR: dir };
  const result = text({ symbol: "OrderList", usages: [{ file: "src/a.vue" }] });
  const before = Date.now();
  const got = await withCallLog(
    { tool: "find_component_usages", args: { name: "OrderList", file: "src/a" }, version: "9.9.9", answeredBy, env },
    async () => result
  );
  assert.equal(got, result, "the result passes through untouched");

  const file = fs.readdirSync(dir);
  assert.deepEqual(file, [`atlas-ui-${new Date().toISOString().slice(0, 7)}.jsonl`]);
  const [line] = lines(dir);
  for (const key of CONTRACT_KEYS) assert.ok(key in line, `missing ${key}`);
  assert.ok(!("error" in line), "no error field on success");
  assert.equal(line.server, "atlas-ui");
  assert.equal(line.version, "9.9.9");
  assert.equal(line.tool, "find_component_usages");
  assert.deepEqual(line.argKeys, ["file", "name"]);
  assert.equal(line.args, '{"name":"OrderList","file":"src/a"}');
  assert.equal(line.ok, true);
  assert.equal(line.empty, false);
  assert.equal(line.resultChars, result.content[0].text.length);
  assert.equal(line.targetRoot, "/work/app");
  assert.equal(line.branch, "feature/x");
  assert.equal(line.cwd, process.cwd());
  assert.equal(line.pid, process.pid);
  assert.ok(Number.isInteger(line.durationMs) && line.durationMs >= 0);
  const ts = Date.parse(line.ts);
  assert.ok(ts >= before - 5 && ts <= Date.now(), "ts is the call's start time");
});

test("a thrown error is logged and still thrown", async () => {
  const dir = tempDir();
  const env = { ATLAS_CALL_LOG_DIR: dir };
  const boom = new Error("x".repeat(500));
  await assert.rejects(
    withCallLog({ tool: "check_page", args: { url: "/a" }, version: "1.0.0", answeredBy, env }, async () => {
      throw boom;
    }),
    (e) => e === boom
  );
  const [line] = lines(dir);
  assert.equal(line.ok, false);
  assert.equal(line.error?.length, 300);
  assert.equal(line.resultChars, 0);
  assert.equal(line.empty, null);
});

test("an {error} body and an isError result are both not ok", async () => {
  const dir = tempDir();
  const env = { ATLAS_CALL_LOG_DIR: dir };
  await withCallLog({ tool: "compare_implementations", args: {}, version: "1.0.0", answeredBy, env }, async () =>
    text({ error: "Provide a.file and a.symbol", side: "a" })
  );
  await withCallLog({ tool: "get_data_flow", args: undefined, version: "1.0.0", answeredBy, env }, async () => ({
    ...text({ error: "Missing required argument: name (string)." }),
    isError: true,
  }));
  const [a, b] = lines(dir);
  assert.equal(a.ok, false);
  assert.equal(a.error, "Provide a.file and a.symbol");
  assert.equal(a.empty, null);
  assert.equal(b.ok, false);
  assert.match(b.error ?? "", /Missing required argument/);
  assert.deepEqual(b.argKeys, []);
  assert.equal(b.args, "{}");
});

test("empty is true only where the tool's result says nothing was found", () => {
  assert.equal(deriveEmpty("find_component_usages", { usages: [] }), true);
  assert.equal(deriveEmpty("find_component_usages", { usages: [{}] }), false);
  assert.equal(deriveEmpty("search_components", []), true);
  assert.equal(deriveEmpty("search_components", [{ name: "A" }]), false);
  assert.equal(deriveEmpty("get_component_detail", { found: false, suggestions: [] }), true);
  assert.equal(deriveEmpty("get_component_detail", { name: "A" }), false);
  assert.equal(deriveEmpty("get_data_flow", { target: "A", allEndpoints: [] }), true);
  assert.equal(deriveEmpty("find_dangling_listeners", { scanned: 0, danglingCount: 0 }), true);
  assert.equal(deriveEmpty("find_dead_code", { totalUnused: 0, totalUnusedMethods: 2 }), false);
  // No rule, or a shape the rule does not recognise: null, never a guess.
  assert.equal(deriveEmpty("check_page", { status: 200 }), null);
  assert.equal(deriveEmpty("server_info", {}), null);
  assert.equal(deriveEmpty("find_component_usages", { somethingElse: 1 }), null);
  assert.equal(deriveEmpty("search_components", { unexpected: true }), null);
});

test("typed text, mock bodies and credential-like keys are redacted before truncation", async () => {
  const args = {
    steps: [
      {
        url: "/sign-in",
        actions: [
          { type: "fill", selector: "#email", text: "someone@example.test" },
          { type: "fill", selector: "#secret-field", text: "hunter2-typed" },
          { type: "click", selector: "text=Continue" },
        ],
      },
    ],
    mockApi: [{ method: "GET", path: "/orders", json: { card: "4111-mock-body" }, headers: { "x-key": "hdr-value" } }],
    password: "pw-value",
    apiToken: "tok-value",
    nested: { Authorization: "Bearer abc.def" },
    loginAs: "viewer",
  };
  const safe = JSON.stringify(redactArgs(args));
  for (const secret of ["someone@example.test", "hunter2-typed", "4111-mock-body", "hdr-value", "pw-value", "tok-value", "abc.def"]) {
    assert.ok(!safe.includes(secret), `leaked ${secret}`);
  }
  // What was asked is still readable.
  assert.ok(safe.includes('"selector":"#email"') && safe.includes('"path":"/orders"') && safe.includes('"loginAs":"viewer"'));
  assert.ok(safe.includes("text=Continue"), "a click selector is not typed text");

  const dir = tempDir();
  const env = { ATLAS_CALL_LOG_DIR: dir };
  // A secret that sits beyond the 400-char cut must not be exposed by truncating first.
  const long = { url: "/" + "p".repeat(390), password: "pw-after-the-cut" };
  await withCallLog({ tool: "capture_flow", args, version: "1.0.0", answeredBy, env }, async () => text({ steps: [] }));
  await withCallLog({ tool: "check_page", args: long, version: "1.0.0", answeredBy, env }, async () => text({}));
  const raw = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8");
  for (const secret of ["hunter2-typed", "4111-mock-body", "pw-value", "tok-value", "pw-after-the-cut"]) {
    assert.ok(!raw.includes(secret), `leaked ${secret} to the file`);
  }
  for (const line of lines(dir)) assert.ok(line.args.length <= 400);
  assert.deepEqual(lines(dir)[0].argKeys, ["apiToken", "loginAs", "mockApi", "nested", "password", "steps"]);
});

test("ATLAS_CALL_LOG=off writes nothing", async () => {
  const dir = tempDir();
  const env = { ATLAS_CALL_LOG_DIR: dir, ATLAS_CALL_LOG: "off" };
  assert.equal(callLogDir(env), null);
  let asked = false;
  const out = await withCallLog(
    { tool: "get_route_map", args: {}, version: "1.0.0", env, answeredBy: () => ((asked = true), answeredBy()) },
    async () => text([])
  );
  assert.deepEqual(JSON.parse(out.content[0].text), []);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(asked, false, "nothing is computed for a log that is off");
});

test("the directory is created on demand and defaults under the home directory", () => {
  const dir = path.join(tempDir(), "not", "yet", "there");
  return withCallLog({ tool: "get_route_map", args: {}, version: "1.0.0", answeredBy, env: { ATLAS_CALL_LOG_DIR: dir } }, async () =>
    text([{ path: "/" }])
  ).then(() => {
    assert.equal(lines(dir).length, 1);
    assert.equal(lines(dir)[0].empty, false);
    assert.equal(callLogDir({}), path.join(os.homedir(), ".atlas", "calls"));
  });
});

test("an unwritable log directory does not break the call", async () => {
  // A regular file where the directory should be: mkdir and append both fail.
  const blocker = path.join(tempDir(), "blocker");
  fs.writeFileSync(blocker, "");
  const env = { ATLAS_CALL_LOG_DIR: path.join(blocker, "calls") };
  const result = text({ usages: [] });
  const got = await withCallLog({ tool: "find_component_usages", args: { name: "A" }, version: "1.0.0", answeredBy, env }, async () => result);
  assert.equal(got, result);
  await assert.rejects(
    withCallLog({ tool: "check_page", args: {}, version: "1.0.0", answeredBy, env }, async () => {
      throw new Error("the call's own failure");
    }),
    /the call's own failure/
  );
  // A failing answeredBy is the log's problem, not the call's.
  const dir = tempDir();
  const ok = await withCallLog(
    { tool: "get_route_map", args: {}, version: "1.0.0", env: { ATLAS_CALL_LOG_DIR: dir }, answeredBy: () => { throw new Error("no git"); } },
    async () => text([])
  );
  assert.deepEqual(JSON.parse(ok.content[0].text), []);
  assert.equal(lines(dir)[0].targetRoot, "");
});
