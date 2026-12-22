import type { BrowserSession } from "../browser/session.js";
import type { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import type { ComponentScanner } from "../scanner/componentScanner.js";
import type { CacheManager } from "../cache/cacheManager.js";
import type { BrowserConfig } from "../types.js";
import { publicUrlCheck, resolveRoute } from "../browser/resolveRoute.js";
import { getRouteMap } from "./getRouteMap.js";
import { captureResponse, diagnostics, type McpContentResult } from "../browser/response.js";
import type { ApiMock, MeasureSpec } from "../browser/types.js";

/**
 * Render a catalog component (or a raw route) in the live app and screenshot it.
 * The static route map resolves component → URL, so the agent just names the
 * component it changed and gets back a render + diagnostics.
 */
export async function renderComponent(
  args: {
    component?: string;
    route?: string;
    section?: string;
    params?: Record<string, string>;
    fullPage?: boolean;
    settleMs?: number;
    public?: boolean;
    file?: string;
    loginAs?: string;
    viewport?: { width: number; height: number };
    measure?: MeasureSpec[];
    measureProperties?: string[];
    mockApi?: ApiMock[];
    captureBodies?: string[];
  },
  session: BrowserSession,
  routeAnalyzer: RouteAnalyzer,
  scanner: ComponentScanner,
  cache: CacheManager,
  browserConfig: BrowserConfig
): Promise<McpContentResult> {
  const resolved = await resolveRoute(
    {
      baseUrl: session.baseUrl,
      component: args.component,
      route: args.route,
      section: args.section,
      params: args.params,
      defaultParams: browserConfig.routeParams,
      ...(args.file ? { file: args.file } : {}),
      // Resolved after sign-in: an id segment the account's own page carries (`/coach/:id`) is filled from it.
      ...(args.public ? {} : { account: () => session.accountContext(args.loginAs) }),
    },
    routeAnalyzer,
    scanner,
    cache
  );

  const capture = await session.capture(resolved.url, {
    isPublicUrl: publicUrlCheck(await getRouteMap(routeAnalyzer, scanner, cache)),
    label: resolved.component,
    fullPage: args.fullPage,
    settleMs: args.settleMs,
    requireAuth: !args.public,
    loginAs: args.loginAs,
    viewport: args.viewport,
    measure: args.measure,
    measureProperties: args.measureProperties,
    mockApi: args.mockApi,
    captureBodies: args.captureBodies,
    // Reveal a click-switched section (if any) after load, before the screenshot.
    actions: resolved.revealActions,
  });

  const notes: string[] = [];
  if (args.public && resolved.isProtected) {
    notes.push(
      "Rendered with login skipped (public:true), but this route is marked protected — " +
        "expect a login/redirect. Drop public to render it authenticated."
    );
  }
  if (resolved.accountParams?.length) {
    notes.push(
      `Filled ${resolved.accountParams.join(", ")} from the signed-in account's own page (where its login landed): ` +
        resolved.accountParams.map((p) => `${p}=${resolved.filledParams[p]}`).join(", ") +
        ". Pass \"params\" to open another record."
    );
  }
  if (resolved.guessedParams.length) {
    notes.push(
      `Guessed values for dynamic segments: ${resolved.guessedParams.join(", ")}. ` +
        `Pass "params" (or set browser.routeParams in config) for real data.`
    );
  }
  if (resolved.isProtected) {
    notes.push(
      "This route is marked protected — if you see a login/redirect, the app needs an authenticated session."
    );
  }
  if (resolved.mountPath) {
    const path = resolved.mountPath.map((h) => h.component).join(" > ");
    if (resolved.stateGated) {
      const gates = resolved.mountPath
        .filter((h) => !h.revealed)
        .map((h) => `${h.component} (${h.gate})`)
        .join(", ");
      notes.push(
        `No route renders "${args.component}" directly; it mounts via ${path}. The screenshot shows ` +
          `${resolved.component} with every URL/section reveal applied, but ${gates} sits behind app ` +
          "state — the target is NOT on screen. Run capture_flow with captureFlowSteps (replace any " +
          "<TODO> selector) to open it."
      );
      for (const h of resolved.mountPath.filter((x) => x.opensByQuery)) {
        notes.push(
          `${h.component} may also open from the URL: ${h.opensByQuery!.readIn} reads ?${h.opensByQuery!.key}= — ` +
            `add ${h.opensByQuery!.key}=<an existing record's id> to the first step's url (take an id from the list's apiCalls).`
        );
      }
    } else {
      notes.push(`No route renders "${args.component}" directly; reached via ${path} (all hops revealed by URL/section).`);
    }
  }
  if (resolved.viewSection) {
    const vs = resolved.viewSection;
    const target = args.section ? `Section "${args.section}"` : `"${args.component}"`;
    if (vs.applied) {
      notes.push(
        vs.via === "query"
          ? `${target} is a section of ${vs.container} — auto-appended a query param to reveal it.`
          : `${target} is a section of ${vs.container} — clicked its activator after load to reveal it ` +
              `(reported in performed).`
      );
    } else {
      notes.push(
        vs.note ??
          `${target} is a section of ${vs.container} (keyed on ${vs.selector}) with no statically ` +
            `resolvable reveal — the screenshot likely shows the default view; an interaction is needed.`
      );
    }
  }

  return captureResponse(
    {
      resolved: {
        component: resolved.component,
        routePath: resolved.routePath,
        url: resolved.url,
        filledParams: resolved.filledParams,
        ...(resolved.guessedParams.length ? { guessedParams: resolved.guessedParams } : {}),
        ...(resolved.accountParams?.length ? { accountParams: resolved.accountParams } : {}),
        isProtected: resolved.isProtected,
        ...(resolved.viewSection ? { viewSection: resolved.viewSection } : {}),
        ...(resolved.mountPath ? { mountPath: resolved.mountPath, targetMounted: !resolved.stateGated } : {}),
      },
      ...(resolved.captureFlowSteps ? { captureFlowSteps: resolved.captureFlowSteps } : {}),
      performed: capture.performed,
      notes,
      ...diagnostics(capture),
    },
    capture
  );
}
