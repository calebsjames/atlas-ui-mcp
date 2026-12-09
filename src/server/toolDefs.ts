import { CATALOG_TOOLS } from "./toolDefs.catalog.js";
import { BROWSER_TOOLS } from "./toolDefs.browser.js";

/**
 * The full tool list, with the two arguments every tool shares added in one
 * place: `root` (which checkout answers) on all of them, `baseUrl` (which
 * local dev server is driven) on the tools that use the browser.
 */

const ROOT_ARG = {
  type: "string",
  description:
    "Optional: answer from another git worktree of the same repository instead of the session's checkout. " +
    "A worktree's absolute path, its directory name, or its branch (as listed by `git worktree list`; " +
    "server_info lists them). Anything else is refused. The response's trailing `meta` says which checkout answered.",
};

const BASE_URL_ARG = {
  type: "string",
  description:
    "Optional: drive this local dev server instead of browser.devServerUrl, for this call only: an origin on this " +
    'machine such as "http://localhost:5174" (loopback only). Use it with `root` when a worktree runs its own dev ' +
    "server: the configured dev server serves ONE checkout, and `meta.warning` says so when it is not the one whose " +
    "source answered. Each base URL has its own browser session and sign-in.",
};

const TAKES_BASE_URL = new Set([...BROWSER_TOOLS.map((t) => t.name), "server_info"]);

type ToolDef = { name: string; description: string; inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] } };

export const ALL_TOOLS: ToolDef[] = ([...CATALOG_TOOLS, ...BROWSER_TOOLS] as ToolDef[]).map((tool) => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      root: ROOT_ARG,
      ...(TAKES_BASE_URL.has(tool.name) ? { baseUrl: BASE_URL_ARG } : {}),
    },
  },
}));

export const SERVER_INSTRUCTIONS = [
  "atlas-ui: component, route and data-flow intelligence for a Vue or React app, plus browser tools that render it.",
  "WHICH CHECKOUT ANSWERS: every response ends with a `meta` item {workspaceRoot, branch, head, dirtyFiles, source}. " +
    "A session started inside a git worktree of the configured repository is answered from that worktree. Pass " +
    'root:"<worktree path | directory name | branch>" on any tool to ask about another worktree. If meta.workspaceRoot ' +
    "is not the checkout you are editing, do not trust the answer for files you changed.",
  "BROWSER TOOLS AND WORKTREES: the dev server serves one checkout. Browser tools read source from the answering " +
    "checkout and render whatever the dev server serves; when those differ, meta.warning starts with MIXED CHECKOUTS. " +
    'Start the worktree\'s own dev server on another port and pass baseUrl:"http://localhost:<port>" (loopback only).',
  "server_info shows the build, the session's checkout, the repository's worktrees, the configured login profiles and the dev server.",
].join("\n");
