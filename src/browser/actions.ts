import type { FileChooser, Locator, Page } from "playwright";
import type { ApiCall, FlowAction, Measurement, MeasureSpec, NetworkEntry } from "./types.js";
import { isApiRequest } from "./network.js";
import { resolveUploadFiles } from "./upload.js";

/** What an action needs from its caller beyond the page. */
export interface ActionContext {
  /** Where relative `upload` file paths resolve (the workspace root). */
  baseDir?: string;
}

/** What an action reports back: a measurement (`measure`), or a detail for the performed line. */
export interface ActionOutcome {
  measurement?: Measurement;
  /** Appended to describeAction's line, e.g. which files an upload set. */
  detail?: string;
}

/**
 * Execute one interaction. Throws (with Playwright's message) if it can't.
 * Returns the Measurement of a read-only `measure`, or a detail line.
 */
export async function runAction(page: Page, a: FlowAction, ctx: ActionContext = {}): Promise<ActionOutcome | undefined> {
  const timeout = a.timeoutMs ?? 10_000;
  const need = (v: string | undefined, field: string): string => {
    if (!v) throw new Error(`Action "${a.type}" requires a ${field}.`);
    return v;
  };

  if (a.type === "wait") {
    await page.waitForTimeout(a.ms ?? a.timeoutMs ?? 1000);
    return;
  }
  if (a.type === "measure") return { measurement: await measure(page, need(a.selector, "selector"), a.properties) };

  // Selector-less variants never resolve a target.
  if (!a.selector && !a.within) {
    if (a.type === "press") {
      await page.keyboard.press(need(a.key, "key"));
      return;
    }
    if (a.type === "waitFor") {
      await page.waitForTimeout(a.timeoutMs ?? 1000);
      return;
    }
    if (a.type === "scroll") {
      // By (x, y); with neither, to the bottom of the page.
      await page.evaluate(({ x, y }) => {
        if (x == null && y == null) window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(x ?? 0, y ?? 0);
      }, { x: a.x, y: a.y });
      return;
    }
  }

  // Everything else acts on a Locator. Responsive layouts often render the
  // same control twice (desktop + hidden mobile variant), and a plain
  // `.first()` pins the action to whichever match comes first in the DOM —
  // hidden or not — hanging until timeout. filter({ visible: true }) is a
  // live query, so the action targets the first VISIBLE match as soon as one
  // exists; when the first DOM match is already visible this picks the same
  // element `.first()` did. Every action below requires visibility anyway
  // (waitFor's default state is 'visible'), so no working target is lost.
  //
  // A trailing `>> nth=N` is taken off the selector and applied AFTER the
  // visible filter, so it counts visible matches: `button >> nth=1` is the
  // second button on screen, not the second in the DOM (which may be a hidden
  // responsive duplicate).
  const { selector, nth } = splitNth(need(a.selector, "selector"));
  let base: Locator;
  let scopeDetail: string | undefined;
  if (a.within) {
    const scoped = await scopedTarget(page, selector, a.within, nth, timeout);
    if ("error" in scoped) throw await explainFailure(scoped.error, page, scoped.base, pickNth(scoped.base.filter({ visible: true }), nth), a, nth);
    base = scoped.base;
    scopeDetail = scoped.detail;
  } else {
    base = page.locator(selector);
  }
  const target = pickNth(base.filter({ visible: true }), nth);
  const done = (detail?: string): ActionOutcome | undefined => {
    const parts = [detail, scopeDetail].filter(Boolean);
    return parts.length ? { detail: parts.join("; ") } : undefined;
  };

  try {
    switch (a.type) {
      case "drag":
        return done(await drag(page, a, target, timeout));
      case "upload":
        // A file input is usually hidden, so `nth` here counts every match.
        return done(await upload(page, a, nth == null ? base : pickNth(base, nth), target, timeout, ctx));
      case "click":
        await target.click({ timeout });
        return done();
      case "fill":
        await target.fill(a.text ?? "", { timeout });
        return done();
      case "select":
        await target.selectOption(a.text ?? "", { timeout });
        return done();
      case "check":
        await target.check({ timeout });
        return done();
      case "uncheck":
        await target.uncheck({ timeout });
        return done();
      case "hover":
        await target.hover({ timeout });
        return done();
      case "press":
        await target.press(need(a.key, "key"), { timeout });
        return done();
      case "waitFor":
        await target.waitFor({ timeout });
        return done();
      case "scroll":
        // Into view; with x/y, scroll that element's own content by (x, y).
        if (a.x == null && a.y == null) await target.scrollIntoViewIfNeeded({ timeout });
        else await target.evaluate((el, d) => el.scrollBy(d.x ?? 0, d.y ?? 0), { x: a.x, y: a.y });
        return done();
      default:
        throw new Error(`Unknown action type: ${(a as FlowAction).type}`);
    }
  } catch (err) {
    throw await explainFailure(err, page, base, target, a, nth);
  }
}

/**
 * Split a trailing `>> nth=N` off a selector. Only a trailing one: an `nth`
 * in the middle of a chain (`tr >> nth=0 >> button`) narrows the chain and is
 * left to Playwright.
 */
export function splitNth(selector: string): { selector: string; nth?: number } {
  const m = /^([\s\S]*?)\s*>>\s*nth\s*=\s*(-?\d+)\s*$/.exec(selector);
  if (!m || !m[1].trim()) return { selector };
  return { selector: m[1], nth: Number(m[2]) };
}

/** The `nth` match of a locator (`-1` = the last); the first when `nth` is absent. */
function pickNth(loc: Locator, nth: number | undefined): Locator {
  return nth == null ? loc.first() : loc.nth(nth);
}

/** Box + centre of a visible element (waits for it to be visible). */
async function centreOf(loc: Locator, timeout: number, what: string) {
  await loc.waitFor({ state: "visible", timeout });
  const b = await loc.boundingBox();
  if (!b) throw new Error(`drag: the ${what} has no box (not rendered).`);
  return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2 };
}

/**
 * Real pointer drag: press on the source's centre, move in `steps` to the drop
 * point, release. Chromium turns this into pointer/mouse events for
 * pointer-driven widgets (sliders, sortable lists) AND into native HTML5
 * dragstart/dragover/drop for `draggable` elements — the same machinery as
 * Playwright's dragTo, with an explicit drop point.
 */
async function drag(page: Page, a: FlowAction, source: Locator, timeout: number): Promise<string> {
  if (!a.toSelector && !a.to) throw new Error('Action "drag" requires "toSelector" or "to": {x, y}.');
  if (a.to && (typeof a.to.x !== "number" || typeof a.to.y !== "number")) {
    throw new Error('Action "drag": "to" must be {x: number, y: number}.');
  }
  await source.scrollIntoViewIfNeeded({ timeout });
  const from = await centreOf(source, timeout, `source ${a.selector}`);
  let x: number;
  let y: number;
  if (a.toSelector) {
    const to = splitNth(a.toSelector);
    const t = await centreOf(pickNth(page.locator(to.selector).filter({ visible: true }), to.nth), timeout, `target ${a.toSelector}`);
    ({ x, y } = a.to ? { x: t.x + a.to.x, y: t.y + a.to.y } : { x: t.cx, y: t.cy });
  } else {
    ({ x, y } = { x: from.cx + a.to!.x, y: from.cy + a.to!.y });
  }
  const vp = page.viewportSize();
  if (vp && (x < 0 || y < 0 || x > vp.width || y > vp.height)) {
    throw new Error(
      `drag: the drop point (${Math.round(x)}, ${Math.round(y)}) is outside the ${vp.width}x${vp.height} viewport — ` +
        "scroll so both ends are on screen first, or use a taller `viewport`."
    );
  }
  const steps = Math.max(1, Math.min(Math.round(a.steps ?? 12), 200));
  await page.mouse.move(from.cx, from.cy);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps });
  await page.mouse.up();
  return `from (${Math.round(from.cx)}, ${Math.round(from.cy)}) to (${Math.round(x)}, ${Math.round(y)}) in ${steps} steps`;
}

/**
 * Set files on an `<input type=file>` (hidden ones included — styled upload
 * controls hide the input), or click any other element and answer the file
 * chooser it opens (apps that create the input on the fly). Without `files`,
 * a bundled fixture is picked by the input's `accept`.
 */
async function upload(
  page: Page,
  a: FlowAction,
  base: Locator,
  visible: Locator,
  timeout: number,
  ctx: ActionContext
): Promise<string> {
  const first = base.first();
  await first.waitFor({ state: "attached", timeout });
  const input = await first.evaluate((el) =>
    el instanceof HTMLInputElement && el.type === "file" ? { accept: el.accept || "", multiple: el.multiple } : null
  );
  let chooser: FileChooser | undefined;
  let accept: string;
  let multiple: boolean;
  if (input) {
    ({ accept, multiple } = input);
  } else {
    try {
      [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout }), visible.click({ timeout })]);
    } catch (err) {
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      throw new Error(
        `Action "upload": ${a.selector} is not an <input type=file> and clicking it opened no file chooser (${msg}). ` +
          "Point the selector at the file input, or at the control that opens the file picker."
      );
    }
    accept = (await chooser.element().getAttribute("accept").catch(() => null)) ?? "";
    multiple = chooser.isMultiple();
  }
  const files = await resolveUploadFiles(a.files, accept, ctx.baseDir);
  if (files.paths.length > 1 && !multiple) {
    throw new Error(`Action "upload": ${files.paths.length} files given, but the input takes one (no "multiple").`);
  }
  if (chooser) await chooser.setFiles(files.paths, { timeout });
  else await first.setInputFiles(files.paths, { timeout });
  return `${files.detail} via ${chooser ? "the file chooser" : "the file input"}`;
}

/** Actions Playwright only performs on an ENABLED element (its actionability check). */
const NEEDS_ENABLED = new Set<FlowAction["type"]>(["click", "fill", "select", "check", "uncheck"]);

/**
 * On timeout, say WHY when the page can tell us: everything that matched is
 * hidden, the scoped (`within`) container does not exist, or the target is
 * disabled. The raw Playwright log shows retries against a resolved node,
 * which reads like a flaky click rather than a selector or state problem.
 */
async function explainFailure(
  err: unknown,
  page: Page,
  base: Locator,
  target: Locator,
  a: FlowAction,
  nth?: number
): Promise<unknown> {
  if (!(err instanceof Error) || !err.message.includes("Timeout")) return err;
  const on = `Action "${a.type}" on ${a.selector}${a.within ? ` within ${JSON.stringify(a.within)}` : ""}`;
  try {
    const total = await base.count();
    if (total === 0 && a.within && a.selector) {
      const alone = await page.locator(splitNth(a.selector).selector).count();
      const scope = parseWithin(a.within);
      return new Error(
        "selector" in scope
          ? `${on}: no match. "within" was read as a container SELECTOR (it uses Playwright selector syntax); ` +
            `${a.selector} alone matches ${alone} element(s) on the page. ${err.message}`
          : `${on}: no element contains both that text and a match for ${a.selector} ` +
            `(${a.selector} alone matches ${alone} element(s) on the page). "within" is matched as TEXT ` +
            `(case-insensitive substring of the row/card); to scope by a container selector instead, write it with ` +
            `an engine prefix, e.g. "within": "css=tr.selected". ${err.message}`
      );
    }
    const visible = total > 0 ? await base.filter({ visible: true }).count() : 0;
    if (total > 0 && visible === 0) {
      return new Error(
        `Action "${a.type}" on ${a.selector}: ${total} match(es) but none visible ` +
          `(hidden duplicates / collapsed container?). ${err.message}`,
      );
    }
    if (nth != null && visible > 0 && visible <= (nth < 0 ? -nth - 1 : nth)) {
      return new Error(
        `${on}: only ${visible} visible match(es) (${total} in all), so \`>> nth=${nth}\` has nothing to pick — ` +
          `a trailing nth counts VISIBLE matches, from 0. ${err.message}`
      );
    }
    if (total > 0 && NEEDS_ENABLED.has(a.type)) {
      const state = await target.evaluate(
        (el) => {
          const aria = el.closest('[aria-disabled="true"]');
          const name = (e: Element) => `<${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}>`;
          return {
            native: el.matches(":disabled"),
            aria: aria ? (aria === el ? "self" : name(aria)) : null,
          };
        },
        undefined,
        { timeout: 1000 }
      );
      if (state.native) {
        return new Error(
          `${on}: the target is natively disabled (the \`disabled\` attribute, or a disabled <fieldset>), so the ` +
            `${a.type} timed out waiting for it to be enabled. A disabled control cannot be clicked, focused or ` +
            `activated from the keyboard: it is disabled by design until a precondition is met (a required field, ` +
            `a selection, a permission). Satisfy that first, or report the disabled state as the finding. ${err.message}`
        );
      }
      if (state.aria) {
        const press = JSON.stringify({ type: "press", selector: a.selector, ...(a.within ? { within: a.within } : {}), key: "Space" });
        return new Error(
          `${on}: the target is disabled: aria-disabled="true"${state.aria === "self" ? "" : ` on its ancestor ${state.aria}`}. ` +
            `Playwright waits for a control to be enabled, so the ${a.type} timed out. Either the control is disabled by ` +
            `design (a precondition such as a required field or a selection is not met: satisfy it, or report the ` +
            `disabled state as the finding), or the app still handles activation on it (an aria-disabled control stays ` +
            `focusable): then use ${press} (or "Enter"), which does not wait for enabled. ${err.message}`
        );
      }
    }
  } catch {
    // Page navigated away or closed mid-diagnosis — keep the original error.
  }
  return err;
}

/** A selector engine prefix (`text=`, `role=`, `css=`, `xpath=`, `data-testid=`, …). */
const ENGINE_PREFIX =
  /^(?:text|role|css|xpath|id|data-testid|data-test-id|data-test|nth|visible|has|has-not|has-text|has-not-text|internal:[a-z-]+|_react|_vue)\s*=/i;

/**
 * Does this selector use syntax only Playwright understands (an engine prefix,
 * a `>>` chain, XPath, or a quoted-text shorthand)? Such a selector cannot be
 * embedded in a CSS `:has(...)`.
 */
export function isPlaywrightSyntax(selector: string): boolean {
  const s = selector.trim();
  return s.includes(">>") || ENGINE_PREFIX.test(s) || s.startsWith("//") || s.startsWith("..") || /^(["']).*\1$/s.test(s);
}

/**
 * How to read `within`: text (the documented form), or — when it is written
 * in Playwright selector syntax — a container selector. `text=RK-003` is text
 * (the `text=` engine would match only the innermost node holding the text,
 * never the row around it).
 */
export function parseWithin(within: string): { text: string | RegExp } | { selector: string } {
  const s = within.trim();
  const text = /^text\s*=\s*([\s\S]*)$/i.exec(s);
  if (text && !s.includes(">>")) {
    const v = text[1].trim();
    const re = /^\/(.+)\/([a-z]*)$/s.exec(v);
    if (re) {
      try {
        return { text: new RegExp(re[1], re[2]) };
      } catch {
        /* not a regex after all — literal text */
      }
    }
    const quoted = /^(["'])([\s\S]*)\1$/.exec(v);
    return { text: quoted ? quoted[2] : v };
  }
  if (s.includes(">>") || ENGINE_PREFIX.test(s)) return { selector: s };
  return { text: within };
}

/**
 * The innermost elements that contain both the `within` text and a `selector`
 * match — the lowest common containers, i.e. "the rows". `:has-text(T):has(S)`
 * matches every ancestor satisfying both; excluding elements that contain
 * another such element leaves only the innermost, so ancestors (body, list
 * wrapper) never win and same-text matches in OTHER rows are excluded because
 * their row doesn't contain this row's text.
 *
 * A plain CSS `selector` is composed into one CSS selector. A `selector` in
 * Playwright syntax (`text=Open`, `role=button[name="Open"]`) is not valid
 * inside `:has(...)`, so the same rule is built from locator filters instead.
 */
function innermostContainers(page: Page, selector: string, text: string | RegExp): Locator {
  if (typeof text === "string" && !isPlaywrightSyntax(selector)) {
    const container = `:has-text(${JSON.stringify(text)}):has(${selector})`;
    return page.locator(`${container}:not(:has(${container}))`);
  }
  const containers = () => page.locator("*").filter({ hasText: text, has: page.locator(selector) });
  return containers().filter({ hasNot: containers() });
}

/**
 * Resolve `selector` inside the container `within` names. A `within` written
 * as a selector (`css=tr.selected`, `role=row[name="RK-003"]`, anything with
 * `>>`) is the container itself. Written as text, it is the innermost element
 * holding both that text and a visible `selector` match (see
 * innermostContainers) — and when more than one such container exists (a
 * featured card whose list mentions another card's title), the one whose OWN
 * label is the text wins (see pickContainer); a tie is an error listing the
 * candidates, never a silent first-in-page-order pick. Waits (up to the
 * action's timeout) for a candidate to appear; a wait that times out comes
 * back as `error` for explainFailure.
 */
async function scopedTarget(
  page: Page,
  selector: string,
  within: string,
  nth: number | undefined,
  timeout: number
): Promise<{ base: Locator; detail?: string } | { error: Error; base: Locator }> {
  const scope = parseWithin(within);
  if ("selector" in scope) return { base: page.locator(scope.selector).locator(selector) };
  const containers = innermostContainers(page, selector, scope.text);
  const all = containers.locator(selector);
  try {
    await all.filter({ visible: true }).first().waitFor({ state: "visible", timeout });
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)), base: all };
  }
  const pick = await pickContainer(containers, selector, scope.text, nth);
  if (!pick) return { base: all };
  if ("candidates" in pick) {
    throw new Error(
      `Action on ${selector} within ${JSON.stringify(within)}: ${pick.candidates.length} containers hold both that text and a ` +
        `visible match, and none is a better match than the others (${pick.why}). Candidates, in page order: ` +
        pick.candidates.map((c, i) => `${i + 1}) ${c}`).join("; ") +
        `. Make "within" text only the one you mean contains (e.g. its full title), scope by a container selector ` +
        `("css=…", "role=…"), or use a selector only that one matches.`
    );
  }
  return { base: containers.nth(pick.index).locator(selector), detail: pick.detail };
}

/** How many containers pickContainer ranks; more than this and the first ones are ranked. */
const MAX_CONTAINER_CANDIDATES = 25;

interface ContainerInfo {
  index: number;
  /** 4: its aria-label is the text; 3: a heading/label in it is the text; 2: its text starts with it; 1: some element in it is exactly the text; 0: contains it. */
  tier: number;
  why: string;
  /** Elements inside it. */
  size: number;
  describe: string;
}

/**
 * Of the innermost containers holding the `within` text and a visible target,
 * pick the one whose own label is the text: its accessible name, then a
 * heading/label/legend/th in it that is exactly the text, then text that
 * starts with it (a card's title comes first), then any element that is
 * exactly the text, then a plain substring. At an equal rank the smaller
 * container wins when it is at most half the size of the next; otherwise the
 * pick is ambiguous and the candidates come back for the error. Undefined
 * when no candidate could be read (the caller falls back to every container).
 */
async function pickContainer(
  containers: Locator,
  selector: string,
  text: string | RegExp,
  nth: number | undefined
): Promise<
  { index: number; detail: string } | { candidates: string[]; why: string } | undefined
> {
  const count = Math.min(await containers.count(), MAX_CONTAINER_CANDIDATES);
  const arg = typeof text === "string" ? { text } : { re: { source: text.source, flags: text.flags } };
  const ranked: ContainerInfo[] = [];
  for (let i = 0; i < count; i++) {
    const c = containers.nth(i);
    const visible = await c.locator(selector).filter({ visible: true }).count().catch(() => 0);
    if (visible === 0 || (nth != null && nth >= 0 && visible <= nth)) continue;
    const info = await c.evaluate(rankContainer, arg).catch(() => null);
    if (info) ranked.push({ index: i, ...info });
  }
  if (ranked.length === 0) return undefined;
  const order = [...ranked].sort((a, b) => b.tier - a.tier || a.size - b.size);
  const [best, next] = order;
  if (next && next.tier === best.tier && best.size * 2 > next.size) {
    const tied = ranked.filter((r) => r.tier === best.tier);
    return { candidates: tied.map((r) => r.describe), why: `each: ${best.why}` };
  }
  const others = ranked.filter((r) => r !== best);
  const detail =
    `in ${best.describe}` +
    (others.length
      ? ` — chosen of ${ranked.length} containers holding the text (${best.why}${next && next.tier === best.tier ? ", and smaller" : ""}); ` +
        `not ${others.slice(0, 3).map((o) => o.describe).join(", ")}${others.length > 3 ? ", …" : ""}`
      : "");
  return { index: best.index, detail };
}

/** Runs in the page: how well a container's own label matches the `within` text (see pickContainer). */
function rankContainer(
  el: Element,
  arg: { text?: string; re?: { source: string; flags: string } }
): Omit<ContainerInfo, "index"> {
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const re = arg.re ? new RegExp(arg.re.source, arg.re.flags.replace(/[gy]/g, "")) : null;
  const want = norm(arg.text).toLowerCase();
  const equals = (s: string | null | undefined) => {
    const t = norm(s);
    if (!t) return false;
    if (re) {
      const m = t.match(re);
      return !!m && m.index === 0 && m[0].length === t.length;
    }
    return t.toLowerCase() === want;
  };
  const startsWith = (s: string) => {
    const t = norm(s);
    if (re) {
      const m = t.match(re);
      return !!m && m.index === 0 && !/[\p{L}\p{N}]/u.test(t.charAt(m[0].length));
    }
    return t.toLowerCase().startsWith(want) && !/[\p{L}\p{N}]/u.test(t.charAt(want.length));
  };
  const visibleText = (e: Element) => norm((e as HTMLElement).innerText ?? e.textContent);

  let name = el.getAttribute("aria-label") ?? "";
  const labelledBy = el.getAttribute("aria-labelledby");
  if (!name && labelledBy) {
    name = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
  }
  const headings = el.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading],legend,caption,label,th,dt,summary,figcaption");
  let tier = 0;
  let why = "it only contains the text";
  if (name && equals(name)) [tier, why] = [4, "its accessible name is the text"];
  else if ([...headings].some((h) => equals(h.textContent))) [tier, why] = [3, "a heading or label in it is exactly the text"];
  else if (startsWith(visibleText(el))) [tier, why] = [2, "its text starts with the text"];
  else if ([...el.querySelectorAll("*")].some((d) => equals(d.textContent))) [tier, why] = [1, "an element in it is exactly the text"];

  const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  const lead = visibleText(el);
  const describe =
    `<${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls.length ? "." + cls.join(".") : ""}> ` +
    JSON.stringify(lead.length > 60 ? lead.slice(0, 60) + "…" : lead);
  return { tier, why, size: el.getElementsByTagName("*").length, describe };
}

/**
 * check_page / render_component `measure` → one target per entry. An entry is
 * a selector, or `{selector, properties}`; `measureProperties` applies to the
 * entries that name no properties of their own. Throws on a malformed entry,
 * so a typo is an error and not a measurement with the default styles.
 */
export function measureTargets(
  measure: unknown,
  measureProperties?: unknown
): Array<{ selector: string; properties?: string[] }> {
  const props = (v: unknown, where: string): string[] | undefined => {
    if (v == null) return undefined;
    const list = typeof v === "string" ? [v] : v;
    if (!Array.isArray(list) || list.some((p) => typeof p !== "string" || !p.trim())) {
      throw new Error(`${where} must be a list of CSS property names, e.g. ["background-color", "padding-left"].`);
    }
    return list.length ? list.map((p: string) => p.trim()) : undefined;
  };
  const shared = props(measureProperties, "measureProperties");
  if (measure == null) {
    if (shared) throw new Error("measureProperties needs `measure`: the selectors whose computed styles to read.");
    return [];
  }
  const entries = typeof measure === "string" || !Array.isArray(measure) ? [measure] : measure;
  return entries.map((entry, i) => {
    const spec = (typeof entry === "string" ? { selector: entry } : entry) as { selector?: unknown; properties?: unknown } | null;
    if (!spec || typeof spec !== "object" || typeof spec.selector !== "string" || !spec.selector.trim()) {
      throw new Error(
        `measure[${i}] must be a selector or {selector, properties}, e.g. "#save" or ` +
          '{"selector": "#save", "properties": ["background-color"]}.'
      );
    }
    const own = props(spec.properties, `measure[${i}].properties`) ?? shared;
    return { selector: spec.selector, ...(own ? { properties: own } : {}) };
  });
}

const DEFAULT_MEASURE_STYLES = ["display", "position", "overflow-x", "overflow-y", "z-index", "font-size"];
const MAX_MEASURED = 10;

/**
 * Read-only geometry + computed styles for every element matching `selector`
 * (first 10), plus page-level scroll/overflow context. Never mutates the page.
 */
async function measure(page: Page, selector: string, properties?: string[]): Promise<Measurement> {
  const props = properties?.length ? properties : DEFAULT_MEASURE_STYLES;
  const loc = page.locator(selector);
  const count = await loc.count();
  const elements: Measurement["elements"] = [];
  for (let i = 0; i < Math.min(count, MAX_MEASURED); i++) {
    elements.push(
      await loc.nth(i).evaluate((el, ps) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const styles: Record<string, string> = {};
        for (const p of ps) styles[p] = cs.getPropertyValue(p);
        const round = (n: number) => Math.round(n * 10) / 10;
        return {
          x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height),
          visible: r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
          scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight,
          clientWidth: el.clientWidth, clientHeight: el.clientHeight,
          overflowsX: el.scrollWidth > el.clientWidth + 1,
          styles,
        };
      }, props)
    );
  }
  const pageInfo = await page.evaluate(pageOverflow);
  return { selector, count, elements, page: pageInfo };
}

/**
 * Runs in the page: viewport, scroll position and whether the page overflows
 * horizontally. `scrollWidth > innerWidth` alone is not overflow when html or
 * body clips it (`overflow-x: hidden | clip`): the page cannot scroll sideways
 * then, and the extra width is usually an off-canvas drawer or a translated
 * slide. Under a clip, overflow is reported only when a visible element starts
 * inside the viewport and sticks out past its right edge (content cut off),
 * and is not clipped by an ancestor of its own; those elements are named.
 */
function pageOverflow(): Measurement["page"] {
  const de = document.documentElement;
  const body = document.body;
  const clips = (el: Element | null) => !!el && /^(hidden|clip)$/.test(getComputedStyle(el).overflowX);
  const clippedBy = clips(de) ? "html" : clips(body) ? "body" : undefined;
  const base = {
    viewportWidth: innerWidth,
    viewportHeight: innerHeight,
    scrollX: Math.round(scrollX),
    scrollY: Math.round(scrollY),
    scrollWidth: de.scrollWidth,
  };
  if (!clippedBy) return { ...base, horizontalOverflow: de.scrollWidth > innerWidth };
  // Under a clip scrollWidth may or may not include what was cut off, so look at what is on screen.

  const vw = innerWidth;
  const sticking: string[] = [];
  const reported: Element[] = [];
  const all = body ? body.getElementsByTagName("*") : [];
  for (let i = 0; i < all.length && i < 5000 && sticking.length < 3; i++) {
    const el = all[i];
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.right <= vw + 1 || r.left >= vw) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0") continue;
    // Clipped by its own scroller / overflow-hidden ancestor that ends inside the viewport: not visible past the edge.
    let clipped = false;
    for (let p = el.parentElement; p && p !== body && p !== de; p = p.parentElement) {
      if (/^(hidden|clip|auto|scroll)$/.test(getComputedStyle(p).overflowX) && p.getBoundingClientRect().right <= vw + 1) {
        clipped = true;
        break;
      }
    }
    if (clipped) continue;
    // Report the outermost element that sticks out, not each of its children.
    if (reported.some((r) => r.contains(el))) continue;
    reported.push(el);
    const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    sticking.push(`<${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls ? "." + cls : ""}> right edge ${Math.round(r.right)}px`);
  }
  return {
    ...base,
    horizontalOverflow: sticking.length > 0,
    clippedX: clippedBy,
    ...(sticking.length ? { overflowingElements: sticking } : {}),
  };
}

/** One-line, secret-safe description of an action for the report (`detail` from its outcome). */
export function describeAction(a: FlowAction, detail?: string): string {
  const line = describeActionLine(a, detail);
  // drag and upload put their detail in the line; the rest append it (e.g. which `within` container was used).
  return detail && a.type !== "drag" && a.type !== "upload" ? `${line} — ${detail}` : line;
}

function describeActionLine(a: FlowAction, detail?: string): string {
  const scope = a.within ? ` within "${a.within}"` : "";
  switch (a.type) {
    case "drag":
      return (
        (a.toSelector
          ? `dragged ${a.selector}${scope} onto ${a.toSelector}${a.to ? ` at (+${a.to.x}, +${a.to.y})` : ""}`
          : `dragged ${a.selector}${scope} by (${a.to?.x ?? 0}, ${a.to?.y ?? 0})`) + (detail ? ` — ${detail}` : "")
      );
    case "upload":
      return `uploaded ${detail ?? "file(s)"} to ${a.selector}${scope}`;
    case "fill":
      // Show length, not value — fields may hold passwords/tokens.
      return `filled ${a.selector}${scope} (${(a.text ?? "").length} chars)`;
    case "select":
      return `selected ${JSON.stringify(a.text ?? "")} in ${a.selector}${scope}`;
    case "press":
      return a.selector ? `pressed ${a.key} on ${a.selector}${scope}` : `pressed ${a.key}`;
    case "waitFor":
      return a.selector ? `waited for ${a.selector}${scope}` : `waited ${a.timeoutMs ?? 1000}ms`;
    case "wait":
      return `waited ${a.ms ?? a.timeoutMs ?? 1000}ms`;
    case "scroll":
      return a.selector
        ? a.x == null && a.y == null
          ? `scrolled ${a.selector}${scope} into view`
          : `scrolled ${a.selector}${scope} by (${a.x ?? 0}, ${a.y ?? 0})`
        : a.x == null && a.y == null
          ? "scrolled to the bottom"
          : `scrolled the page by (${a.x ?? 0}, ${a.y ?? 0})`;
    case "measure":
      return `measured ${a.selector}`;
    default:
      return `${a.type} ${a.selector ?? ""}${scope}`.trim();
  }
}

/**
 * Reduce a network-buffer slice to the app's API calls: keep xhr/fetch or any
 * URL under `/api/`, drop the query string, dedupe by method + pathname, and
 * cap the list so a chatty step can't flood the report. Carries each call's
 * response size and row-count summary when one was captured, so payload/count
 * assertions land in the same report as {method, path, status}.
 */
export function toApiCalls(requests: NetworkEntry[]): ApiCall[] {
  const MAX_PER_SLICE = 30;
  // One path polled with an ever-changing query must not fill the list.
  const MAX_QUERIES_PER_PATH = 5;
  const seen = new Set<string>();
  const perPath = new Map<string, number>();
  // Calls whose body was asked for (`captureBodies`) are kept apart from the
  // dedupe-and-cap above: a repeat with a DIFFERENT body is kept too, and
  // they never count against (or get cut by) the 30-call cap — a requested
  // body is not lost to a chatty step.
  const lastBody = new Map<string, unknown>();
  let plain = 0;
  let withBody = 0;
  const out: ApiCall[] = [];
  for (const r of requests) {
    if (!isApiRequest(r)) continue;
    const p = toPathname(r.url);
    const key = r.method + " " + p;
    // The query string rides on its own field, so what was sent
    // (`?needsAttention=true`) can be read off the entry; `path` stays bare.
    const query = toSearch(r.url);
    const call = {
      method: r.method, path: p, status: r.status, ...(query ? { query } : {}),
      ...bodyFields(r), ...(r.mocked ? { mocked: true } : {}),
    };
    if (r.responseBody) {
      const bodyKey = key + query;
      const prev = lastBody.get(bodyKey);
      if (prev === r.responseBody || (prev && r.responseBody.omitted) || withBody >= MAX_PER_SLICE) continue;
      lastBody.set(bodyKey, r.responseBody);
      withBody++;
      out.push({ ...call, responseBody: r.responseBody });
      continue;
    }
    // Deduped by method + path + query: the same path with another query is another call.
    const variants = perPath.get(key) ?? 0;
    if (seen.has(key + query) || variants >= MAX_QUERIES_PER_PATH || plain >= MAX_PER_SLICE) continue;
    seen.add(key + query);
    perPath.set(key, variants + 1);
    plain++;
    out.push(call);
  }
  return out;
}

/** URL → its query string including "?", or "" when there is none. */
function toSearch(url: string): string {
  try {
    return new URL(url).search;
  } catch {
    return "";
  }
}

/** The response-size / row-count fields of an entry, each omitted when absent. */
export function bodyFields(
  r: NetworkEntry
): Pick<ApiCall, "bytes" | "rowCount" | "rowsFrom" | "totalCount"> {
  return {
    ...(r.bytes != null ? { bytes: r.bytes } : {}),
    ...(r.rowCount != null ? { rowCount: r.rowCount } : {}),
    ...(r.rowsFrom != null ? { rowsFrom: r.rowsFrom } : {}),
    ...(r.totalCount != null ? { totalCount: r.totalCount } : {}),
  };
}

/** URL → pathname (query dropped). Non-URL strings pass through unchanged. */
function toPathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
