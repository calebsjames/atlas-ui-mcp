import fs from "fs";
import os from "os";
import path from "path";

/**
 * Per-call log: one JSON line per tool call, appended to a local file.
 *
 *   <dir>/atlas-ui-<YYYY-MM>.jsonl      (UTC month)
 *   <dir> = $ATLAS_CALL_LOG_DIR, else ~/.atlas/calls
 *   ATLAS_CALL_LOG=off disables it.
 *
 * It exists to answer "which tools are called, which fail, which silently find
 * nothing, and against which checkout" from data instead of from memory.
 * Nothing leaves the machine. Logging never changes or fails a call: every I/O
 * error is swallowed and nothing is written to stdout (the MCP channel).
 */

export const CALL_LOG_SERVER = "atlas-ui";
const ARGS_MAX = 400;
const ERROR_MAX = 300;
const REDACTED = "[redacted]";

export interface CallLogLine {
  ts: string;
  server: string;
  version: string;
  tool: string;
  argKeys: string[];
  args: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  resultChars: number;
  empty: boolean | null;
  targetRoot: string;
  branch: string | null;
  cwd: string;
  pid: number;
}

type Env = Record<string, string | undefined>;

/** Where the log goes, or null when logging is off. */
export function callLogDir(env: Env = process.env): string | null {
  if ((env.ATLAS_CALL_LOG ?? "").trim().toLowerCase() === "off") return null;
  const dir = env.ATLAS_CALL_LOG_DIR?.trim();
  return dir ? path.resolve(dir) : path.join(os.homedir(), ".atlas", "calls");
}

export function callLogFile(dir: string, ts: Date): string {
  return path.join(dir, `${CALL_LOG_SERVER}-${ts.toISOString().slice(0, 7)}.jsonl`);
}

// ─── Redaction ──────────────────────────────────────────────────────────────

/** A key whose value is a credential whatever tool it is passed to. */
const SECRET_KEY = /pass|secret|token|credential|authori[sz]ation|cookie|api[-_]?key|bearer|^otp$|^pin$|^auth$/i;
/** Response stubs: a mocked body or header can carry anything, so its value is never logged. */
const MOCK_VALUE_KEYS = new Set(["json", "body", "headers"]);
/** Actions that type or choose a value into the page. */
const TYPING_ACTIONS = new Set(["fill", "type", "select"]);

/**
 * A copy of the arguments that is safe to write down: credential-like keys,
 * text typed into the page and mocked response bodies are replaced by a
 * marker. Keys and structure are kept, so the log still shows what was asked.
 */
export function redactArgs(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[…]";
  if (Array.isArray(value)) return value.map((v) => redactArgs(v, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const typing = typeof obj.type === "string" && TYPING_ACTIONS.has(obj.type);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (SECRET_KEY.test(key) || MOCK_VALUE_KEYS.has(key) || (typing && (key === "text" || key === "value"))) {
      out[key] = REDACTED;
    } else {
      out[key] = redactArgs(v, depth + 1);
    }
  }
  return out;
}

// ─── What the result says ───────────────────────────────────────────────────

const len = (v: unknown): number | undefined => (Array.isArray(v) ? v.length : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** `found:false` is how the name-lookup tools say "no such catalog item". */
const notFound = (body: unknown): boolean | undefined => {
  const o = obj(body);
  if (!o) return undefined;
  return o.found === false ? true : undefined;
};
const emptyList = (key: string) => (body: unknown): boolean | undefined => {
  const n = len(obj(body)?.[key]);
  return n === undefined ? undefined : n === 0;
};
const zeroCount = (key: string) => (body: unknown): boolean | undefined => {
  const n = obj(body)?.[key];
  return typeof n === "number" ? n === 0 : undefined;
};
const lookup = (body: unknown): boolean | undefined => notFound(body) ?? (obj(body) ? false : undefined);

/**
 * `empty` per tool: true when the call succeeded and found nothing, false when
 * it found something, undefined (logged as null) when the shape does not say.
 * Tools not listed (the browser tools, server_info, compare_implementations)
 * have no "found nothing" answer and always log null.
 */
const EMPTY_BY_TOOL: Record<string, (body: unknown) => boolean | undefined> = {
  list_all_components: emptyList("components"),
  search_components: (b) => (len(b) === undefined ? undefined : len(b) === 0),
  find_similar_components: (b) => (len(b) === undefined ? undefined : len(b) === 0),
  get_route_map: (b) => (len(b) === undefined ? undefined : len(b) === 0),
  get_component_detail: lookup,
  get_hook_detail: lookup,
  get_dependency_chain: lookup,
  get_component_props: (b) => {
    const o = obj(b);
    if (!o) return b === null ? true : undefined;
    if (o.found === false) return true;
    if ("props" in o) return o.props === null || (obj(o.props) ? Object.keys(o.props as object).length === 0 : undefined);
    return undefined;
  },
  get_data_flow: (b) => notFound(b) ?? emptyList("allEndpoints")(b),
  find_component_usages: emptyList("usages"),
  get_section_map: emptyList("containers"),
  whats_affected: emptyList("affectedItems"),
  find_dangling_listeners: zeroCount("danglingCount"),
  audit_template_patterns: zeroCount("findingCount"),
  find_dead_code: (b) => {
    const a = zeroCount("totalUnused")(b);
    const m = zeroCount("totalUnusedMethods")(b);
    return a === undefined || m === undefined ? undefined : a && m;
  },
  get_architecture_overview: (b) => zeroCount("totalItems")(obj(b)?.summary),
};

export function deriveEmpty(tool: string, body: unknown): boolean | null {
  const rule = EMPTY_BY_TOOL[tool];
  if (!rule) return null;
  try {
    return rule(body) ?? null;
  } catch {
    return null;
  }
}

interface ResultFacts {
  ok: boolean;
  error?: string;
  resultChars: number;
  empty: boolean | null;
}

/** Read ok / error / size / empty off an MCP tool result. */
export function describeResult(tool: string, result: unknown): ResultFacts {
  const content = (result as { content?: unknown })?.content;
  const texts = Array.isArray(content)
    ? content
        .filter((c): c is { type: "text"; text: string } => (c as any)?.type === "text" && typeof (c as any)?.text === "string")
        .map((c) => c.text)
    : [];
  const resultChars = texts.reduce((n, t) => n + t.length, 0);
  let body: unknown;
  let parsed = false;
  if (texts.length) {
    try {
      body = JSON.parse(texts[0]);
      parsed = true;
    } catch {
      /* not JSON */
    }
  }
  const bodyError = parsed ? obj(body)?.error : undefined;
  const isError = (result as { isError?: unknown })?.isError === true;
  if (isError || (bodyError !== undefined && bodyError !== null && bodyError !== false)) {
    const message =
      typeof bodyError === "string" ? bodyError : bodyError !== undefined ? JSON.stringify(bodyError) : texts[0] ?? "error";
    return { ok: false, error: String(message).slice(0, ERROR_MAX), resultChars, empty: null };
  }
  return { ok: true, resultChars, empty: parsed ? deriveEmpty(tool, body) : null };
}

// ─── Writing ────────────────────────────────────────────────────────────────

function appendLine(line: CallLogLine, started: Date, env: Env): void {
  try {
    const dir = callLogDir(env);
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(callLogFile(dir, started), JSON.stringify(line) + "\n");
  } catch {
    // The log is best effort: a full disk or a read-only home must not surface.
  }
}

export interface LoggedCall {
  tool: string;
  args: unknown;
  version: string;
  /** The checkout that answered, read after the call (a per-call root is only known then). */
  answeredBy: () => { targetRoot: string; branch: string | null };
  env?: Env;
}

/**
 * Run one tool call and append its line. The call's own result or exception
 * passes through untouched.
 */
export async function withCallLog<T>(call: LoggedCall, run: () => Promise<T>): Promise<T> {
  const env = call.env ?? process.env;
  if (!callLogDir(env)) return run();
  const started = new Date();
  const t0 = performance.now();
  let facts: ResultFacts;
  let result: T | undefined;
  let thrown: { error: unknown } | undefined;
  try {
    result = await run();
  } catch (error) {
    thrown = { error };
  }
  try {
    if (thrown) {
      const message = thrown.error instanceof Error ? thrown.error.message : String(thrown.error);
      facts = { ok: false, error: message.slice(0, ERROR_MAX), resultChars: 0, empty: null };
    } else {
      facts = describeResult(call.tool, result);
    }
    const args = obj(call.args) ?? {};
    let where: { targetRoot: string; branch: string | null };
    try {
      where = call.answeredBy();
    } catch {
      where = { targetRoot: "", branch: null };
    }
    let argText = "";
    try {
      argText = JSON.stringify(redactArgs(args)) ?? "";
    } catch {
      argText = "[unserializable]";
    }
    appendLine(
      {
        ts: started.toISOString(),
        server: CALL_LOG_SERVER,
        version: call.version,
        tool: call.tool,
        argKeys: Object.keys(args).sort(),
        args: argText.slice(0, ARGS_MAX),
        durationMs: Math.round(performance.now() - t0),
        ok: facts.ok,
        ...(facts.ok ? {} : { error: facts.error ?? "error" }),
        resultChars: facts.resultChars,
        empty: facts.empty,
        targetRoot: where.targetRoot,
        branch: where.branch,
        cwd: process.cwd(),
        pid: process.pid,
      },
      started,
      env
    );
  } catch {
    // never let the log change the outcome
  }
  if (thrown) throw thrown.error;
  return result as T;
}
