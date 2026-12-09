#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import path from "path";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { loadDotEnvFiles } from "./config/dotenv.js";
import { ALL_TOOLS, SERVER_INSTRUCTIONS } from "./server/toolDefs.js";
import { dispatchTargetedCall } from "./server/dispatch.js";
import { WorkspaceRegistry } from "./server/workspaces.js";
import { resolveSessionRoot } from "./root/rootResolver.js";
import { withCallLog } from "./server/callLog.js";

// The configured workspace root: env, CLI arg, or (unset) the session's cwd /
// the parent of the mcp-server directory. A session started inside a git
// worktree of the configured repository is answered from that worktree.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIGURED_ROOT = process.env.WORKSPACE_ROOT || process.argv[2];
const session = resolveSessionRoot({
  configured: CONFIGURED_ROOT ? path.resolve(CONFIGURED_ROOT) : undefined,
  cwd: process.cwd(),
  fallback: path.resolve(__dirname, "../../"),
  followWorktree: !/^(0|false|off)$/i.test(process.env.ATLAS_FOLLOW_WORKTREE ?? ""),
});
const WORKSPACE_ROOT = session.root;

// A worktree normally has no .env (gitignored): the configured checkout's is
// the fallback for `${ENV_VAR}` login credentials. Existing values are kept.
loadDotEnvFiles([WORKSPACE_ROOT, ...(session.configured && session.configured !== WORKSPACE_ROOT ? [session.configured] : [])]);

// One set of services (config, catalog, watcher, browser) per checkout; the
// session's is loaded now, another worktree's when a call first names it.
const registry = new WorkspaceRegistry(session);
const { ctx, release: releaseStartup } = await registry.acquire();
releaseStartup();
const { config, browserConfig, browser } = ctx;

const TOOLS = ALL_TOOLS;

// package.json is the single source of truth for the version — it sits one
// level above this module in both the src/ (dev) and dist/ (built) layouts.
const { version: VERSION } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

// Create MCP server
const server = new Server(
  { name: "atlas-ui", version: VERSION },
  { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  let answeredBy = { targetRoot: WORKSPACE_ROOT, branch: null as string | null };
  return withCallLog(
    {
      tool: name,
      args,
      version: VERSION,
      answeredBy: () => answeredBy,
    },
    async () => {
      const out = await dispatchTargetedCall(name, args, registry);
      answeredBy = out.answeredBy;
      return out.response;
    }
  );
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Atlas UI MCP Server running on stdio");
  console.error(`Workspace: ${WORKSPACE_ROOT} (${session.source})`);
  console.error(`Config: ${JSON.stringify({
    scanTargets: config.scanTargets?.length,
    routeFiles: config.routeFiles,
    aliases: config.aliases,
    exclude: config.exclude?.length,
  })}`);
  console.error(
    `Browser: devServerUrl=${browser.baseUrl} headless=${browserConfig.headless !== false} ` +
      `login=${browserConfig.login ? "configured" : "none"}`
  );
}

// Cleanup on exit
function shutdown() {
  registry.closeAll().finally(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
