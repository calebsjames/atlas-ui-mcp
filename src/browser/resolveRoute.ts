import type { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import type { ComponentScanner } from "../scanner/componentScanner.js";
import type { CacheManager } from "../cache/cacheManager.js";
import type { FlowAction } from "./types.js";
import { getRouteMap, type RouteMapEntry } from "../tools/getRouteMap.js";
import {
  ensureCatalog,
  findByLayers,
  isAmbiguousMatch,
  nameNotFound,
  resolveName,
  ROUTE_OWNER_LAYERS,
} from "../tools/shared.js";
import { captureFlowSkeleton, planMountPath, type MountHop } from "./mountPath.js";
import { listSectionIds, closestSections, listSections, planSectionReveal } from "./sectionReveal.js";
import { toAbsoluteUrl } from "../util.js";

/** The signed-in account a route's id segments can be filled from (BrowserSession.accountContext). */
export interface AccountContext {
  /** Where the account's login landed, e.g. `/coach/7f3a…` — its own page, with its own id in the path. */
  landingUrl?: string;
  userId?: string;
}

export interface ResolvedRoute {
  url: string;
  routePath: string;
  component: string;
  isProtected: boolean;
  /** Dynamic segments that were filled, with the value used. */
  filledParams: Record<string, string>;
  /** Dynamic segments we had to guess a value for (no param supplied). */
  guessedParams: string[];
  /** Dynamic segments filled from the signed-in account's own page (where its login landed). */
  accountParams?: string[];
  /**
   * Interactions to run AFTER navigating to reveal a section that a click
   * switches to (not URL-addressable). The runtime tools run these before they
   * screenshot / read the network, so the section's own render and traffic are
   * what get captured.
   */
  revealActions?: FlowAction[];
  /**
   * Present when the resolved target is a section inside a view-multiplexing
   * container (a one-route shell). Describes how it was revealed: a URL query
   * param (already appended to `url`), a click (see `revealActions`), or
   * `unknown` when no static reveal exists (an interaction is needed).
   */
  viewSection?: {
    container: string;
    section?: string;
    selector?: string;
    via: "query" | "click" | "unknown";
    condition?: string;
    /** A compound section's `{var: value}` conditions. */
    conditions?: Record<string, string>;
    /** Whether we auto-revealed (query appended or revealActions attached). */
    applied: boolean;
    note?: string;
    /** When not applied: the page's sections and how each is reached, so a caller can say which ones it could reveal. */
    sections?: Array<{ id: string; reachedBy: string }>;
  };
  /**
   * Set when no route renders the component directly: the path from the
   * nearest routed ancestor (first) down to the target (last), each hop with
   * the guard that mounts it and whether load + section reveals reach it.
   */
  mountPath?: MountHop[];
  /** Some hop needs an app-state change (open a modal, select a row) — see captureFlowSteps. */
  stateGated?: boolean;
  /** Ready-to-run capture_flow `steps` that walk mountPath (TODO selectors where none is known). */
  captureFlowSteps?: Array<Record<string, unknown>>;
}

/**
 * Resolve a catalog component name OR a raw route path into a concrete URL on
 * the running dev server. This is the bridge: the static route map already
 * knows which URL renders a given component, so the agent never has to hunt.
 */
export async function resolveRoute(
  opts: {
    baseUrl: string;
    component?: string;
    route?: string;
    /** Reveal this section (by id) inside the resolved container page. */
    section?: string;
    params?: Record<string, string>;
    defaultParams?: Record<string, string>;
    /** Path substring disambiguating a component name declared in several files. */
    file?: string;
    /**
     * The signed-in account, asked for only when a dynamic segment has no
     * value in `params`: the segment is then filled from the account's
     * landing URL when that URL is the same page (same static segments before
     * it). Omit for a public call. Order: params, the account, defaultParams,
     * a placeholder guess.
     */
    account?: () => Promise<AccountContext | undefined>;
  },
  routeAnalyzer: RouteAnalyzer,
  scanner: ComponentScanner,
  cache: CacheManager
): Promise<ResolvedRoute> {
  const routes = await getRouteMap(routeAnalyzer, scanner, cache);
  const params = { ...opts.params };
  const filler = segmentFiller(opts.baseUrl, params, opts.defaultParams ?? {}, opts.account);
  const fill = filler.fill;

  let match: RouteMapEntry | undefined;
  /** Set when `route` was a concrete path of a dynamic route: the URL is the caller's, not a filled pattern. */
  let concrete: FilledPath | undefined;
  if (opts.route) {
    match =
      routes.find((r) => r.path === opts.route) ||
      // tolerate a path passed without/with a leading slash
      routes.find((r) => r.path.replace(/^\//, "") === opts.route!.replace(/^\//, ""));
    if (!match && !opts.route.split(/[/?#]/).some((seg) => DYNAMIC_SEGMENT.test(seg))) {
      // A concrete path (`/prescriber/7f3a…`, ids already filled in) is the
      // page its pattern (`/prescriber/:id`) renders: opened as given, and a
      // `section` of that page is revealed like any other. It used to count
      // as unmapped, and the section was dropped without a word.
      const hit = routeForUrl(opts.route, routes);
      if (hit) {
        match = hit.route;
        concrete = { url: toAbsoluteUrl(opts.baseUrl, opts.route), filled: hit.params, guessed: [], fromAccount: [] };
      }
    }
    if (!match) {
      if (opts.section != null) {
        throw new Error(
          `Can't reveal section "${opts.section}": route ${opts.route} matches no route in the route map, ` +
            "so its sections are unknown. Pass a route from get_route_map (or the component), or drop " +
            '"section" and reach it with click actions.'
        );
      }
      // Raw path the agent wants to hit directly, even if not in the catalog.
      const { url, filled, guessed, fromAccount } = await fill(opts.route);
      return {
        url,
        routePath: opts.route,
        component: "(unmapped route)",
        isProtected: false,
        filledParams: filled,
        guessedParams: guessed,
        ...(fromAccount.length ? { accountParams: fromAccount } : {}),
      };
    }
  }

  if (!opts.route && opts.component) {
    const wanted = opts.component.toLowerCase();
    // Exact route-component match only. The old substring fallback let a
    // short name ("Home") grab whichever page contained it.
    match = routes.find((r) => r.component.toLowerCase() === wanted);
    if (!match) {
      return resolveViaMountPath(opts, filler, routes, scanner, cache);
    }
  } else if (!match) {
    throw new Error('Provide either "component" or "route".');
  }

  const { url, filled, guessed, fromAccount } = concrete ?? (await fill(match.path));

  const reveal =
    opts.section != null
      ? await revealOnRoute(match, url, { sectionId: opts.section }, cache)
      : { url, revealActions: undefined, viewSection: undefined };
  const finalUrl = reveal.url;
  const revealActions = reveal.revealActions;
  const viewSection = reveal.viewSection;

  return {
    url: finalUrl,
    routePath: match.path,
    component: match.component,
    isProtected: match.isProtected,
    filledParams: filled,
    guessedParams: guessed,
    ...(fromAccount.length ? { accountParams: fromAccount } : {}),
    ...(revealActions ? { revealActions } : {}),
    ...(viewSection ? { viewSection } : {}),
  };
}

/** One filled route path. */
interface FilledPath {
  url: string;
  filled: Record<string, string>;
  guessed: string[];
  /** Segments taken from the signed-in account's landing URL. */
  fromAccount: string[];
}

/** A dynamic route segment: `:name`, `:name?` or `[name]`. */
const DYNAMIC_SEGMENT = /^:([A-Za-z0-9_]+)\??$|^\[([A-Za-z0-9_]+)\]$/;

/**
 * Fill a route's dynamic segments, in order of trust: the call's `params`;
 * the signed-in account's own page (its login's landing URL, when it is the
 * same page: every static segment before this one matches, and at least one
 * does); `defaultParams` (browser.routeParams); a placeholder guess ("1" for
 * an id-like name, else "sample"). The account is asked for once, and only
 * when a segment has no param.
 */
function segmentFiller(
  baseUrl: string,
  params: Record<string, string>,
  defaults: Record<string, string>,
  account?: () => Promise<AccountContext | undefined>
): SegmentFiller {
  let ctxPromise: Promise<AccountContext | undefined> | undefined;
  // A failed sign-in (or a session without one) just means no account values: guess as before.
  const accountCtx = () =>
    (ctxPromise ??= account ? Promise.resolve().then(account).catch(() => undefined) : Promise.resolve(undefined));
  const landingSegments = async () => {
    const ctx = await accountCtx();
    if (!ctx?.landingUrl) return undefined;
    try {
      return new URL(ctx.landingUrl).pathname.split("/");
    } catch {
      return undefined;
    }
  };

  const fill = async (routePath: string): Promise<FilledPath> => {
    const segs = routePath.split("/");
    const needsAccount = segs.some((seg) => {
      const m = DYNAMIC_SEGMENT.exec(seg);
      return m && params[m[1] || m[2]] == null;
    });
    const land = needsAccount && account ? await landingSegments() : undefined;
    const filled: Record<string, string> = {};
    const guessed: string[] = [];
    const fromAccount: string[] = [];
    const out = segs.map((seg, i) => {
      const m = DYNAMIC_SEGMENT.exec(seg);
      if (!m) return seg;
      const name = m[1] || m[2];
      let value = params[name];
      if (value == null && land) {
        const own = landingValue(segs, land, i);
        if (own != null) {
          value = own;
          fromAccount.push(name);
        }
      }
      if (value == null && defaults[name] != null) value = defaults[name];
      if (value == null) {
        // Sensible guess so the page at least renders; id-like → "1", else "sample".
        value = /id$/i.test(name) ? "1" : "sample";
        guessed.push(name);
      }
      filled[name] = value;
      return value;
    });
    return { url: toAbsoluteUrl(baseUrl, out.join("/")), filled, guessed, fromAccount };
  };
  return { fill, landingUrl: async () => (account ? (await accountCtx())?.landingUrl : undefined) };
}

/** Fills route paths (segmentFiller), and says where the signed-in account landed. */
interface SegmentFiller {
  fill: (routePath: string) => Promise<FilledPath>;
  /** The account's landing URL, when the call is signed in (asks for it). */
  landingUrl: () => Promise<string | undefined>;
}

/**
 * The landing URL's value for route segment `i`, when the landing URL is the
 * same page up to it: every static segment before `i` equal (and at least one
 * — a leading `/:slug` would match any page), dynamic ones taken as they come.
 */
export function landingValue(routeSegs: string[], landingSegs: string[], i: number): string | undefined {
  if (i >= landingSegs.length || !landingSegs[i]) return undefined;
  let statics = 0;
  for (let j = 0; j < i; j++) {
    if (DYNAMIC_SEGMENT.test(routeSegs[j])) continue;
    if (routeSegs[j].toLowerCase() !== (landingSegs[j] ?? "").toLowerCase()) return undefined;
    if (routeSegs[j]) statics++;
  }
  if (statics === 0) return undefined;
  try {
    return decodeURIComponent(landingSegs[i]);
  } catch {
    return landingSegs[i];
  }
}

/**
 * Which route pattern a concrete URL (absolute or dev-server-relative) lands
 * on, with the dynamic segment values it carries — so a later step can reveal
 * a section of the page an earlier raw-`url` step opened.
 */
export function routeForUrl(
  url: string,
  routes: RouteMapEntry[]
): { route: RouteMapEntry; params: Record<string, string> } | undefined {
  let pathname: string;
  try {
    pathname = new URL(url, "http://placeholder").pathname;
  } catch {
    return undefined;
  }
  const norm = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
  pathname = norm(pathname);
  // Static routes first, so `/home` never loses to `/:slug`.
  const ordered = [...routes].sort((a, b) => Number(a.isDynamic) - Number(b.isDynamic));
  for (const route of ordered) {
    const names: string[] = [];
    const pattern = norm(route.path)
      .split("/")
      .map((seg) => {
        const m = /^:([A-Za-z0-9_]+)\??$|^\[([A-Za-z0-9_]+)\]$/.exec(seg);
        if (m) {
          names.push(m[1] || m[2]);
          return "([^/]+)";
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    const hit = new RegExp(`^${pattern}$`).exec(pathname);
    if (!hit) continue;
    const params: Record<string, string> = {};
    names.forEach((n, i) => (params[n] = decodeURIComponent(hit[i + 1])));
    return { route, params };
  }
  return undefined;
}

/**
 * Plan how to reveal a section (by id or by the child it renders) on the page
 * a route renders, starting from a concrete `url` of that route. Query
 * reveals are merged into `url` (an existing value for the key is replaced);
 * click reveals come back as `revealActions`. An unknown section id throws
 * with the valid ids — it used to fall through silently to the default view.
 */
export async function revealOnRoute(
  match: RouteMapEntry,
  url: string,
  target: { sectionId?: string; child?: string },
  cache: CacheManager
): Promise<{ url: string; revealActions?: FlowAction[]; viewSection?: ResolvedRoute["viewSection"] }> {
  const page = findByLayers(cache.getByName(match.component), ROUTE_OWNER_LAYERS);
  if (!page) {
    if (target.sectionId == null) return { url };
    // Asked for by id and the page's source is not in the catalog: say so, never a silent default view.
    return {
      url,
      viewSection: {
        container: match.component,
        via: "unknown",
        condition: "the page component's source was not found in the catalog, so its sections are unknown",
        applied: false,
        note:
          `Section "${target.sectionId}" was not revealed: ${match.component} (${match.path}) was not found ` +
          "in the component catalog, so its sections are unknown — the default view is shown.",
        sections: [],
      },
    };
  }
  const plan = await planSectionReveal(page.path, page.name, target);
  if (!plan) {
    if (target.sectionId == null) return { url };
    const valid = await listSectionIds(page.path, page.name);
    const close = closestSections(target.sectionId, valid);
    throw new Error(
      valid.length
        ? `No section "${target.sectionId}" on ${page.name} (${match.path}). ` +
            (close.length ? `Did you mean ${close.map((c) => JSON.stringify(c)).join(" or ")}? ` : "") +
            "Valid sections: " +
            valid.map((v) => JSON.stringify(v)).join(", ") +
            ". Ids match case- and whitespace-insensitively; see get_section_map."
        : `${page.name} (${match.path}) has no statically detected sections, so section ` +
            `"${target.sectionId}" can't be revealed. Drop "section" or drive the UI with capture_flow.`
    );
  }
  let finalUrl = url;
  for (const q of [plan.queryParam, ...(plan.alsoQuery ?? [])]) {
    if (q) finalUrl = setQueryParam(finalUrl, q.key, q.value);
  }
  return {
    url: finalUrl,
    ...(plan.actions ? { revealActions: plan.actions } : {}),
    viewSection: {
      container: plan.container,
      ...(plan.section != null ? { section: plan.section } : {}),
      ...(plan.selector != null ? { selector: plan.selector } : {}),
      via: plan.via,
      ...(plan.condition ? { condition: plan.condition } : {}),
      ...(plan.conditions ? { conditions: plan.conditions } : {}),
      applied: plan.applied,
      ...(plan.note ? { note: plan.note } : {}),
      ...(!plan.applied ? { sections: await listSections(page.path, page.name) } : {}),
    },
  };
}

/**
 * A predicate for PageOptions.isPublicUrl from the route map: a URL is public
 * when it lands on a route the map knows and marks unprotected. Only when the
 * map marks at least one route protected — otherwise it cannot tell public
 * from protected and nothing is called public. (The app's root is never a
 * signed-out signal anyway; see BrowserSession.)
 */
export function publicUrlCheck(routes: RouteMapEntry[]): (url: string) => boolean {
  const anyProtected = routes.some((r) => r.isProtected);
  return (url) => {
    if (!anyProtected) return false;
    const hit = routeForUrl(url, routes);
    return !!hit && !hit.route.isProtected && hit.route.protection !== "unknown";
  };
}

/**
 * The warning for a section that was asked for and could not be revealed:
 * the page will show its default section, and these are the ones that can be.
 * Undefined when the section was revealed (or none was asked for).
 */
export function unrevealedSectionWarning(
  requested: string | undefined,
  vs: ResolvedRoute["viewSection"] | undefined
): string | undefined {
  if (!vs || vs.applied || requested == null) return undefined;
  const reachable = (vs.sections ?? []).filter((s) => s.reachedBy !== "unknown");
  const unreachable = (vs.sections ?? []).filter((s) => s.reachedBy === "unknown");
  return (
    `Section "${requested}" of ${vs.container} could not be revealed: no URL query and no click switches to it ` +
    `statically (${vs.condition ?? (vs.conditions ? JSON.stringify(vs.conditions) : `keyed on ${vs.selector ?? "app state"}`)}). ` +
    "The step shows the page's default section, not that one. " +
    (reachable.length
      ? `Sections this page can reveal: ${reachable.map((s) => `"${s.id}" (${s.reachedBy})`).join(", ")}. `
      : "No section of this page has a static reveal. ") +
    (unreachable.length > 1 ? `Not revealable: ${unreachable.map((s) => `"${s.id}"`).join(", ")}. ` : "") +
    "Reach it with your own click actions instead of `section`."
  );
}

/** Set `key=value` on a URL's query, replacing an existing value; values are %-encoded. */
export function setQueryParam(url: string, key: string, value: string): string {
  const hashAt = url.indexOf("#");
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const qAt = base.indexOf("?");
  const pathPart = qAt >= 0 ? base.slice(0, qAt) : base;
  const pairs = (qAt >= 0 ? base.slice(qAt + 1) : "")
    .split("&")
    .filter(Boolean)
    .filter((pair) => {
      const k = pair.split("=")[0];
      try {
        return decodeURIComponent(k.replace(/\+/g, " ")) !== key;
      } catch {
        return k !== key;
      }
    });
  pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  return `${pathPart}?${pairs.join("&")}${hash}`;
}

/**
 * No route renders the component: walk up to its nearest routed ancestor and
 * reveal each hop that a URL query or section click can reach. A hop behind
 * an app-state guard (a modal's `v-if`) can't be reached by navigation alone;
 * the result says so (stateGated) and carries capture_flow steps for it.
 */
async function resolveViaMountPath(
  opts: { baseUrl: string; component?: string; section?: string; file?: string },
  filler: SegmentFiller,
  routes: RouteMapEntry[],
  scanner: ComponentScanner,
  cache: CacheManager
): Promise<ResolvedRoute> {
  const name = opts.component!;
  const catalog = await ensureCatalog(scanner, cache);
  const resolved = resolveName(cache.getByName(name), name, opts.file, { preferRenderable: true });
  if (resolved === null) {
    const nf = nameNotFound(name, cache);
    throw new Error(
      `No catalog component "${name}", so no route can render it.` +
        (nf.suggestions.length
          ? ` Did you mean: ${nf.suggestions.map((s) => s.matchedExport ?? s.name).join(", ")}?`
          : " Use search_components to find it.")
    );
  }
  if (isAmbiguousMatch(resolved)) {
    throw new Error(
      `"${name}" names ${resolved.candidates.length} files: ` +
        resolved.candidates.map((c) => c.relativePath).join(", ") +
        '. Pass "file" (a path substring) to pick one.'
    );
  }
  const target = resolved.node;
  const fill = filler.fill;
  // Which routed pages would open with a placeholder id: they cost more than
  // an extra app-state hop, so a static page (or the account's own page) wins.
  const guessedRoutes = new Set<string>();
  for (const r of routes) {
    if (r.isDynamic && (await fill(r.path)).guessed.length) guessedRoutes.add(r.path);
  }
  // The page the signed-in account lands on is one it can open; a role's
  // render goes through its own shell when that shell mounts the target.
  const landing = await filler.landingUrl();
  const home = landing ? routeForUrl(landing, routes)?.route : undefined;
  const plan = await planMountPath(target, routes, catalog.components, cache, {
    needsGuess: (r) => guessedRoutes.has(r.path),
    ...(home ? { accountHome: home } : {}),
  });
  if (!plan) {
    throw new Error(
      `No routed page mounts "${name}" (${target.relativePath}) — walked up to 8 levels of ` +
        `renderers/consumers without reaching a route. It may be mounted dynamically, from the app ` +
        `root only, or not at all; check find_component_usages, or pass an explicit "route".`
    );
  }

  const { url: baseUrl, filled, guessed, fromAccount } = await fill(plan.route.path);
  let url = baseUrl;
  for (const q of plan.query) url = setQueryParam(url, q.key, q.value);
  let revealActions = [...plan.revealActions];
  let viewSection: ResolvedRoute["viewSection"];
  if (opts.section != null) {
    const r = await revealOnRoute(plan.route, url, { sectionId: opts.section }, cache);
    url = r.url;
    revealActions = [...(r.revealActions ?? []), ...revealActions];
    viewSection = r.viewSection;
  }
  const finalPlan = { ...plan, revealActions };

  return {
    url,
    routePath: plan.route.path,
    component: plan.route.component,
    isProtected: plan.route.isProtected,
    filledParams: filled,
    guessedParams: guessed,
    ...(fromAccount.length ? { accountParams: fromAccount } : {}),
    ...(revealActions.length ? { revealActions } : {}),
    ...(viewSection ? { viewSection } : {}),
    mountPath: plan.hops,
    stateGated: plan.stateGated,
    ...(plan.stateGated ? { captureFlowSteps: captureFlowSkeleton(finalPlan, url) } : {}),
  };
}
