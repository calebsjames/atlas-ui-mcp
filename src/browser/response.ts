import type { CaptureResult } from "./types.js";
import { toApiCalls } from "./actions.js";

/**
 * An MCP tool result with mixed content. The server detects this shape and
 * passes it through instead of JSON-wrapping, so the screenshot reaches the
 * agent as a real image it can look at.
 */
export interface McpContentResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

/** Build a text-summary + screenshot-image result from a capture. */
export function captureResponse(
  summary: Record<string, unknown>,
  capture: CaptureResult
): McpContentResult {
  return {
    content: [
      { type: "text", text: JSON.stringify(summary, null, 2) },
      { type: "image", data: capture.screenshotBase64, mimeType: "image/png" },
    ],
  };
}

/** Trim a capture down to the fields worth showing the agent by default. */
export function diagnostics(capture: CaptureResult) {
  return {
    title: capture.title,
    // Where the page ended (after redirects and actions), when it differs from where it was sent.
    ...(capture.finalUrl && capture.finalUrl !== capture.url ? { finalUrl: capture.finalUrl } : {}),
    clean: capture.clean,
    durationMs: capture.durationMs,
    counts: {
      consoleErrors: capture.consoleErrors.length,
      consoleWarnings: capture.consoleWarnings.length,
      pageErrors: capture.pageErrors.length,
      failedRequests: capture.failedRequests.length,
      requests: capture.requests.length,
    },
    consoleErrors: capture.consoleErrors.map((e) => e.text),
    pageErrors: capture.pageErrors,
    failedRequests: capture.failedRequests.map((r) => ({
      method: r.method,
      url: r.url,
      failure: r.failure,
    })),
    ...(capture.pendingRequests ? { pendingRequests: capture.pendingRequests } : {}),
    ...(capture.measurements ? { measurements: capture.measurements } : {}),
    ...(capture.viewport ? { viewport: capture.viewport } : {}),
    // With stubs in play, show which calls were stubbed (`mocked: true`) next
    // to the real ones, and what each stub matched.
    ...(capture.mockApi ? { mockApi: capture.mockApi } : {}),
    // Asked-for response bodies ride on the same list (`responseBody`).
    ...(capture.captureBodies ? { captureBodies: capture.captureBodies } : {}),
    ...(capture.mockApi || capture.captureBodies ? { apiCalls: toApiCalls(capture.requests) } : {}),
    ...(capture.signedInAs ? { signedInAs: capture.signedInAs } : {}),
    // The session had expired: this call signed in again and retried once.
    ...(capture.reloggedIn ? { reloggedIn: true, reloginReason: capture.reloginReason } : {}),
    // The login works but the page still looks signed out (e.g. a role without access).
    ...(capture.stillSignedOut ? { stillSignedOut: true, warning: capture.warning } : {}),
    screenshotPath: capture.screenshotPath,
  };
}
