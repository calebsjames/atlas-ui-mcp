import type { BrowserSession } from "../browser/session.js";
import type { RouteMapEntry } from "./getRouteMap.js";
import { captureResponse, diagnostics, type McpContentResult } from "../browser/response.js";
import { toAbsoluteUrl } from "../util.js";
import type { WaitUntil } from "../browser/quiet.js";
import type { ApiMock, MeasureSpec } from "../browser/types.js";
import { publicUrlCheck } from "../browser/resolveRoute.js";

/**
 * The "did my change break anything" workhorse. Navigate to a URL (absolute,
 * or a path relative to the dev server) and return a screenshot plus runtime
 * diagnostics: console errors, uncaught exceptions, and failed network calls.
 */
export async function checkPage(
  args: {
    url: string;
    fullPage?: boolean;
    settleMs?: number;
    waitUntil?: WaitUntil;
    public?: boolean;
    loginAs?: string;
    viewport?: { width: number; height: number };
    measure?: MeasureSpec[];
    measureProperties?: string[];
    mockApi?: ApiMock[];
    captureBodies?: string[];
  },
  session: BrowserSession,
  /** The route map, when available: a public page bounced to the login page is no signed-out signal. */
  routes?: () => Promise<RouteMapEntry[]>
): Promise<McpContentResult> {
  const url = toAbsoluteUrl(session.baseUrl, args.url);
  const isPublicUrl = routes ? publicUrlCheck(await routes().catch(() => [])) : undefined;

  const capture = await session.capture(url, {
    ...(isPublicUrl ? { isPublicUrl } : {}),
    label: "check",
    fullPage: args.fullPage,
    settleMs: args.settleMs,
    waitUntil: args.waitUntil,
    requireAuth: !args.public,
    loginAs: args.loginAs,
    viewport: args.viewport,
    measure: args.measure,
    measureProperties: args.measureProperties,
    mockApi: args.mockApi,
    captureBodies: args.captureBodies,
  });

  return captureResponse({ url, ...diagnostics(capture) }, capture);
}
