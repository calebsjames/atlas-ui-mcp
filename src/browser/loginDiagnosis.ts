import type { ConsoleEntry, NetworkEntry } from "./types.js";

/**
 * Why did the login pre-step not reach its success check?
 *
 * "waitForURL: Timeout" names the symptom. The page's own network and console
 * during the login usually name the cause: the backend the app calls is not
 * running, the server refused the credentials, the browser blocked the call,
 * or the submit action never sent anything.
 */

export interface LoginTraffic {
  /** Requests issued while the login ran. */
  requests: NetworkEntry[];
  failedRequests: NetworkEntry[];
  consoleErrors: ConsoleEntry[];
}

const STATIC = new Set(["document", "stylesheet", "script", "image", "font", "media", "manifest"]);
const isCall = (r: NetworkEntry) => !STATIC.has(r.resourceType);

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** One or two sentences for the login error, or "" when the traffic says nothing. */
export function explainLoginFailure(t: LoginTraffic, baseUrl: string): string {
  const appOrigin = originOf(baseUrl);
  const cors = t.consoleErrors.find((c) => /CORS policy|Cross-Origin Request Blocked/i.test(c.text));
  if (cors) {
    const target = /at '([^']+)'/.exec(cors.text)?.[1];
    return (
      `The browser blocked the app's request${target ? ` to ${originOf(target)}` : ""} (CORS): the server it calls does not allow ` +
      `the origin ${appOrigin}. A dev server on a non-default port needs that origin allowed by the API it talks to.`
    );
  }

  const unreachable = t.failedRequests.filter(
    (r) => isCall(r) && /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_TIMED_OUT|ERR_EMPTY_RESPONSE|NS_ERROR_CONNECTION_REFUSED/i.test(r.failure ?? "")
  );
  if (unreachable.length) {
    const origins = [...new Set(unreachable.map((r) => originOf(r.url)))];
    const first = unreachable[0];
    return (
      `The server the app calls did not answer: ${unreachable.length} request${unreachable.length > 1 ? "s" : ""} to ${origins.join(", ")} failed ` +
      `(${first.method} ${pathOf(first.url)}: ${first.failure}). The backend behind this dev server is not running or not reachable; ` +
      "the login form and credentials were not the problem."
    );
  }

  const calls = t.requests.filter(isCall);
  const serverErrors = calls.filter((r) => (r.status ?? 0) >= 500);
  if (serverErrors.length) {
    const r = serverErrors[0];
    return `The server failed during sign-in: ${r.method} ${pathOf(r.url)} answered ${r.status} (${originOf(r.url)}).`;
  }
  const refused = calls.filter((r) => r.method !== "GET" && [400, 401, 403, 404, 422, 429].includes(r.status ?? 0));
  if (refused.length) {
    const r = refused[refused.length - 1];
    return (
      `The server refused the sign-in: ${r.method} ${pathOf(r.url)} answered ${r.status} (${originOf(r.url)}). ` +
      (r.status === 404
        ? "The app is calling an endpoint that server does not have."
        : r.status === 429
          ? "Too many attempts; wait before retrying."
          : "Check the credentials for this profile.")
    );
  }

  const otherFailed = t.failedRequests.filter(isCall);
  if (otherFailed.length) {
    const r = otherFailed[0];
    return `A request failed during sign-in: ${r.method} ${r.url} (${r.failure}).`;
  }
  if (!calls.some((r) => r.method !== "GET")) {
    return (
      "The page sent no request after the login actions ran: the last action did not submit the form " +
      "(wrong submit selector, a disabled button, or client-side validation stopped it)."
    );
  }
  return "";
}
