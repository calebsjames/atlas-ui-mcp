import type { BrowserSession } from "../browser/session.js";
import type { ApiMock, FlowAction, ResolvedFlowStep } from "../browser/types.js";
import type { RouteAnalyzer } from "../analyzer/routeAnalyzer.js";
import type { ComponentScanner } from "../scanner/componentScanner.js";
import type { CacheManager } from "../cache/cacheManager.js";
import type { BrowserConfig } from "../types.js";
import {
  publicUrlCheck,
  resolveRoute,
  revealOnRoute,
  routeForUrl,
  unrevealedSectionWarning,
} from "../browser/resolveRoute.js";
import { getRouteMap, type RouteMapEntry } from "./getRouteMap.js";
import type { McpContentResult } from "../browser/response.js";
import { toAbsoluteUrl } from "../util.js";
import type { WaitUntil } from "../browser/quiet.js";

export interface FlowStep {
  /** Navigation target for this step: a catalog component, a route path, or an absolute URL. */
  component?: string;
  route?: string;
  url?: string;
  /** Reveal this section (by id) inside the step's navigation target after loading. */
  section?: string;
  params?: Record<string, string>;
  /** Interactions to run after navigating (or on the current page if no nav target). */
  actions?: FlowAction[];
  /** Human label for this step in the report. */
  label?: string;
  /** Extra settle time (ms) after this step before screenshotting. */
  settleMs?: number;
  /** Skip the screenshot for this step. */
  noScreenshot?: boolean;
  /** Continue the flow even if an action in this step fails. */
  continueOnError?: boolean;
  /** This step's navigation wait strategy (default: the flow's, else "quiet"). */
  waitUntil?: WaitUntil;
  /** Resize the page before this step (persists for later steps). */
  viewport?: { width: number; height: number };
}

/**
 * Walk a sequence of screens against ONE persistent page, driving forms along
 * the way: navigate, then click/fill/select/press, screenshot each step, and
 * aggregate diagnostics into a single pass/fail. Because the page persists,
 * login → fill form → submit → assert-next-screen works as one flow.
 */
export async function captureFlow(
  args: {
    steps: FlowStep[];
    settleMs?: number;
    public?: boolean;
    waitUntil?: WaitUntil;
    loginAs?: string;
    viewport?: { width: number; height: number };
    mockApi?: ApiMock[];
    captureBodies?: string[];
  },
  session: BrowserSession,
  routeAnalyzer: RouteAnalyzer,
  scanner: ComponentScanner,
  cache: CacheManager,
  browserConfig: BrowserConfig
): Promise<McpContentResult> {
  if (!Array.isArray(args.steps) || args.steps.length === 0) {
    throw new Error("Provide a non-empty `steps` array.");
  }

  // Resolve each step's navigation target (if any) to a concrete URL up front.
  // `current` tracks the page the flow is on (route + params + url), so a
  // `section`-only step can reveal a section of it.
  const resolved: ResolvedFlowStep[] = [];
  let routes: RouteMapEntry[] | undefined;
  const routeMap = async () => (routes ??= await getRouteMap(routeAnalyzer, scanner, cache));
  let current: { route: RouteMapEntry; url: string } | undefined;
  // A route's id segments come from the signed-in account's own page (where
  // its login landed) before a placeholder is guessed; asked for only when a
  // segment has no param, and never for a public flow.
  const account = args.public ? undefined : () => session.accountContext(args.loginAs);
  const warnings: string[] = [];

  for (let i = 0; i < args.steps.length; i++) {
    const step = args.steps[i] ?? {};
    let url: string | undefined;
    let revealActions: FlowAction[] | undefined;
    let warning: string | undefined;

    if (step.url) {
      // Accept absolute URLs or dev-server-relative paths, like check_page does.
      url = toAbsoluteUrl(session.baseUrl, step.url);
      const hit = routeForUrl(url, await routeMap());
      current = hit ? { route: hit.route, url } : undefined;
      if (step.section) {
        if (!current) {
          throw new Error(
            `Step ${i + 1}: can't reveal section "${step.section}" — ${step.url} matches no route in the route map.`
          );
        }
        const r = await revealOnRoute(current.route, url, { sectionId: step.section }, cache);
        url = r.url;
        revealActions = r.revealActions;
        warning = unrevealedSectionWarning(step.section, r.viewSection);
        current = { ...current, url };
      }
    } else if (step.component || step.route) {
      const r = await resolveRoute(
        {
          baseUrl: session.baseUrl,
          component: step.component,
          route: step.route,
          section: step.section,
          params: step.params,
          defaultParams: browserConfig.routeParams,
          ...(account ? { account } : {}),
        },
        routeAnalyzer,
        scanner,
        cache
      );
      url = r.url;
      revealActions = r.revealActions;
      warning = unrevealedSectionWarning(step.section, r.viewSection);
      if (r.guessedParams.length) {
        warnings.push(
          `Step ${i + 1}: guessed ${r.guessedParams.map((p) => `"${p}"`).join(", ")} in ${r.routePath} (${url}). ` +
            'Pass the step\'s "params" for a real record.'
        );
      }
      const route = (await routeMap()).find((x) => x.path === r.routePath);
      current = route ? { route, url } : undefined;
    } else if (step.section) {
      // Section-only step: a navigation WITHIN the page the flow is on — a URL
      // query reveal re-navigates; a click reveal acts on the current page.
      if (!current) {
        throw new Error(
          `Step ${i + 1}: "section" needs a page to reveal it on — give this step (or an earlier one) ` +
            `a component, route or url of a page that get_section_map lists.`
        );
      }
      const r = await revealOnRoute(current.route, current.url, { sectionId: step.section }, cache);
      if (r.viewSection?.via === "query") {
        url = r.url;
        current = { ...current, url };
      }
      revealActions = r.revealActions;
      warning = unrevealedSectionWarning(step.section, r.viewSection);
    }
    if (warning) warnings.push(`Step ${i + 1}: ${warning}`);
    // A step with neither navigation nor actions is a settle/screenshot of
    // the current page — allowed.

    // Reveal a click-switched section first, then run the step's own actions.
    const actions = revealActions ? [...revealActions, ...(step.actions ?? [])] : step.actions;

    resolved.push({
      label:
        step.label ||
        step.component ||
        step.route ||
        step.url ||
        (step.section ? `section ${step.section}` : `step ${i + 1}`),
      url,
      actions,
      settleMs: step.settleMs,
      noScreenshot: step.noScreenshot,
      continueOnError: step.continueOnError,
      ...(step.waitUntil ? { waitUntil: step.waitUntil } : {}),
      ...(step.viewport ? { viewport: step.viewport } : {}),
      ...(warning ? { warning } : {}),
    });
  }

  const flow = await session.runFlowDetailed(resolved, {
    settleMs: args.settleMs,
    requireAuth: !args.public,
    waitUntil: args.waitUntil,
    loginAs: args.loginAs,
    isPublicUrl: publicUrlCheck(await routeMap()),
    viewport: args.viewport,
    mockApi: args.mockApi,
    captureBodies: args.captureBodies,
  });
  const stepResults = flow.steps;

  const content: McpContentResult["content"] = [];
  const summaries = stepResults.map((r, i) => ({
    step: i + 1,
    label: r.label,
    url: r.url,
    finalUrl: r.finalUrl,
    title: r.title,
    performed: r.performed,
    error: r.error,
    ...(r.warning ? { warning: r.warning } : {}),
    clean: r.clean,
    consoleErrors: r.consoleErrors,
    pageErrors: r.pageErrors,
    failedRequests: r.failedRequests.map((f) => ({ method: f.method, url: f.url, failure: f.failure })),
    requestCount: r.requestCount,
    apiCalls: r.apiCalls,
    ...(r.pendingRequests ? { pendingRequests: r.pendingRequests } : {}),
    ...(r.measurements ? { measurements: r.measurements } : {}),
    screenshotPath: r.screenshotPath,
  }));

  const completed = stepResults.length;
  const allClean = stepResults.every((r) => r.clean);
  const stoppedEarly = completed < resolved.length;

  content.push({
    type: "text",
    text: JSON.stringify(
      {
        passed: allClean && !stoppedEarly,
        stoppedEarly,
        stepsCompleted: `${completed}/${resolved.length}`,
        ...(warnings.length ? { warnings } : {}),
        ...(flow.mockApi ? { mockApi: flow.mockApi } : {}),
        ...(flow.captureBodies ? { captureBodies: flow.captureBodies } : {}),
        signedInAs: flow.signedInAs,
        ...(flow.reloggedIn ? { reloggedIn: true, reloginReason: flow.reloginReason } : {}),
        ...(flow.stillSignedOut ? { stillSignedOut: true, warning: flow.warning } : {}),
        steps: summaries,
      },
      null,
      2
    ),
  });
  for (const r of stepResults) {
    if (r.screenshotBase64) {
      content.push({ type: "image", data: r.screenshotBase64, mimeType: "image/png" });
    }
  }

  return { content };
}
