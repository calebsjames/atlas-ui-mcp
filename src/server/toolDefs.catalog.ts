/**
 * MCP tool definitions for the static-analysis (catalog) tools.
 * Browser-driven tools live in toolDefs.browser.ts.
 */

export const LAYER_ENUM = [
  "component", "page", "hook", "service", "adapter", "context", "store", "dto", "type", "util", "root",
];

export const CATALOG_TOOLS = [
  {
    name: "list_all_components",
    description:
      "List the codebase catalog as compact summaries: { totalCount, lastScanned, byLayer, components } where each entry has name, architecture layer, category, relative path, and description/routePath when present. byLayer counts cover the whole catalog; `layer` filters the components list. Pass verbose:true for full metadata objects (large). Follow up with get_component_detail for one item's full data. If a coverageWarning field is present, the scan targets missed most of the app's UI files — read it and fix .atlas-ui.json scanTargets before trusting the catalog.",
    inputSchema: {
      type: "object",
      properties: {
        layer: {
          type: "string",
          description: "Optional: filter the components list to one architecture layer",
          enum: LAYER_ENUM,
        },
        verbose: {
          type: "boolean",
          description:
            "Return full Component objects instead of compact summaries (default false; large output)",
        },
      },
      required: [],
    },
  },
  {
    name: "search_components",
    description:
      "Search across the full codebase (components, pages, hooks, services, adapters, stores, DTOs, types) by name, path, description, or keywords. Uses fuzzy matching and multi-token scoring. Returns compact summaries (name, layer, path, _score) ranked by relevance — follow up with get_component_detail / get_component_props for full data.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            'Search query - component name, keyword, or multi-word phrase (e.g., "order card", "checkout button")',
        },
        layer: {
          type: "string",
          description:
            "Optional: filter results to a specific architecture layer",
          enum: LAYER_ENUM,
        },
        limit: {
          type: "number",
          description: "Maximum results to return (default 20)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_component_props",
    description:
      "Get the DECLARED TypeScript prop interface for a specific component — prop names, types, required status, default values, and JSDoc descriptions. Supports both interface and type alias prop definitions. Provide either `name` (catalog lookup) or `componentPath` (file path). If the result is `ambiguous`, re-call with `file` to disambiguate. This is the contract, not the traffic: for the prop VALUES actually passed at each mount site (which of three call sites passes scope=\"all\"), use find_component_usages, whose template usages carry staticProps/boundProps.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: 'Catalog component name (e.g., "Button"). Alternative to componentPath.',
        },
        componentPath: {
          type: "string",
          description:
            'Relative path to component file from workspace root (e.g., "src/components/ui/button.tsx")',
        },
        file: {
          type: "string",
          description: "Optional path substring to disambiguate when `name` matches multiple files",
        },
      },
      required: [],
    },
  },
  {
    name: "find_similar_components",
    description:
      "Find components similar to a natural language description using keyword AND structural matching. Scores based on name, hooks, child components, data fetching pattern, and architecture layer. Returns up to 15 results.",
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description:
            'Natural language description (e.g., "button for submitting forms", "hook that fetches order data")',
        },
      },
      required: ["description"],
    },
  },
  {
    name: "compare_implementations",
    description:
      "Compare two implementations at SUB-FILE granularity and report exactly where they diverge — the safety check to run before unifying near-duplicates that find_similar_components / search_components rank together. Give two symbol references { file, symbol, enclosingSymbol? }; each resolves a function, arrow, class/static method, object getter/method, or computed()/useMemo()/useCallback() (compared by its callback body). Returns verdict `equivalent` (byte-equal after normalization — safe to unify) or `diverges`, plus classified divergences (literal / callee-changed / guard-changed / added-block / removed-block / changed) with source snippets and file line spans. Normalization strips comments/formatting and canonicalizes quotes & numeric literals; identifiers and type annotations are preserved. Works for both Vue (SFC <script> is extracted) and React. b.file may be omitted to compare two symbols in the same file. Note: Options-API `this.x` vs composable `x.value` access styles are NOT normalized in v1.",
    inputSchema: {
      type: "object",
      properties: {
        a: {
          type: "object",
          description: "First implementation to compare.",
          properties: {
            file: {
              type: "string",
              description:
                'File containing the symbol — a catalog-relative path, path suffix, or workspace-relative/absolute path (e.g. "src/utils/clubFormTransformer.ts").',
            },
            symbol: {
              type: "string",
              description:
                'Name of the function/method/computed/property to compare (e.g. "transformOrderToClub", "groupedShotData").',
            },
            enclosingSymbol: {
              type: "string",
              description:
                'Optional: the enclosing function/class/object to scope the search into when `symbol` alone is ambiguous (e.g. "createOrderInventoryIdHelpers" for one of its getters).',
            },
          },
          required: ["file", "symbol"],
        },
        b: {
          type: "object",
          description: "Second implementation to compare. `file` may be omitted to reuse a.file.",
          properties: {
            file: { type: "string", description: "File containing the symbol (defaults to a.file)." },
            symbol: { type: "string", description: "Name of the symbol to compare." },
            enclosingSymbol: {
              type: "string",
              description: "Optional enclosing symbol to disambiguate the search.",
            },
          },
          required: ["symbol"],
        },
        maxDivergences: {
          type: "number",
          description: "Cap the number of reported divergences (default 40).",
        },
      },
      required: ["a", "b"],
    },
  },
  {
    name: "get_component_detail",
    description:
      "Get detailed information about a specific component, page, hook, service, adapter, or store by name. Returns full metadata including props, hooks, state, child components, event handlers, data fetching pattern, test ids, form-field selectors, accessibility, API endpoints, and architecture layer. If the name matches multiple items, returns `ambiguous` with candidates — re-call with `file`.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Item name (e.g., "Button", "OrderDetail", "useCart", "orderAdapter", "orderService")',
        },
        file: {
          type: "string",
          description:
            "Optional file path to disambiguate if multiple items have the same name",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "find_component_usages",
    description:
      "Find where ANY exported symbol is used across the codebase — a component mounted in a template/JSX, a hook/composable called, or a plain exported function (DTO predicates, utils) called. Works for symbols that are not the primary export of their file. Returns { symbol, resolution, externalUsageCount, selfModuleUsageCount, usages, siblingExports?, suggestions?, caveats }. " +
      "`resolution.status` distinguishes `indexed` / `indexed-as-export` (the symbol exists — an empty usages list is a real 'unused') from `not-in-catalog` (the lookup missed; `suggestions` lists near-matches). Each usage has file, parent item, line, and usageType `template` | `jsx` | `import` | `call`; usages inside the declaring module are marked `scope: \"self-module\"`. " +
      "PROPS AT THE MOUNT SITE (Vue SFCs): each template usage carries `staticProps` (literal values actually passed, e.g. scope=\"all\"), `boundProps` / `vModelProps` (the expression SOURCE for `:prop=\"x\"` — a pointer into that file's script, NOT a value), `flagProps` (valueless attributes), `spreadProps` (`v-bind=\"obj\"`, an unknown set), and `renderedWhen` (the governing v-if/v-show/v-for). Use this — not get_component_props, which reports the DECLARED interface — to learn which literal each mount site passes. " +
      "METHODS: `Owner.method` (e.g. `ProjectService.createProject`, `fittingAdapter.getSessions`) or a bare method name no module exports (`createProject`) resolves at method level (`resolution.status: \"indexed-as-member\"`, `members`), matching `Owner.method(` / `Owner.method` in importers of the owner and `this.method` inside it; each usage's `resolvesTo` names the member (usageType `call` or `reference`). " +
      "SAME NAME IN TWO FILES: when a name is declared in more than one file, every usage carries `resolvesTo` (the declaring file its import points at); pass `file` (a path substring) to scope the whole report to one declaration.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Symbol to search for — component, hook, service, or plain exported function (e.g., "Button", "useCart", "isOrderItemSettled", "OrderService.createOrder")',
        },
        file: {
          type: "string",
          description:
            "Optional path substring choosing ONE declaration when the name is declared in several files; only usages whose import resolves to it are returned.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "get_architecture_overview",
    description:
      "Get a high-level overview of the entire application architecture. Returns counts by layer (components, pages, hooks, services, adapters, contexts), category breakdown, data flow chains (page -> hook -> service), and route map. If a coverageWarning field is present, the scan targets missed most of the app's UI files — read it and fix .atlas-ui.json scanTargets before trusting the catalog.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_dependency_chain",
    description:
      "Get the full dependency chain for any component, hook, or service. Returns both upstream (what uses it) and downstream (what it depends on) relationships. Supports recursive traversal with depth parameter (1-3). Useful for understanding impact of changes and tracing data flow.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Item name (e.g., "CheckoutButton", "useCart")',
        },
        depth: {
          type: "number",
          description:
            "Recursion depth (1-3, default 1). Depth 2+ includes nested dependsOn/usedBy on child nodes.",
        },
        file: {
          type: "string",
          description: "Optional path substring to disambiguate when the name matches multiple files",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "get_route_map",
    description:
      "Get the complete route -> page -> component mapping. Returns all routes (React Router or Vue Router) with their page components, protection status, hooks/composables used, child components rendered, dynamic segments, and nested route hierarchy.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_section_map",
    description:
      "The section-map companion to get_route_map, for SPAs that multiplex ONE route into several in-app sections (a role shell / tabbed page / sidebar switch where the lists are section switches, not routes). For each routed page (and each page/root shell) it detects a view multiplexer — a single state variable gating sibling views (Vue `v-if=\"view === 'x'\"`, React `{tab === 'x' && <X/>}`) — and returns each container's `selector` (the state variable), its `route` when routed, and `sections[]`. Each section has an `id` (the literal value), the `child` component it renders, `reachedBy` (`query` | `click` | `unknown`), a `queryParam` when the view syncs to the URL, and an `activator` ({selector,label}) — the control that switches to it — when statically identifiable. When the variable is set by a CHILD component's event (`@tab-change=\"handleTabChange\"` whose handler assigns its argument, `@change=\"tab = $event\"`, `v-model:active-tab=\"tab\"`), the section is `click` with an activator marked `inferred: true` (+ `via`, the component and event): a text selector for a control labelled like the section's value (case-, spacing- and dash-insensitive, anchored). A compound section reached that way has `activators` — one click per variable, the coarser switch (fewer values: the rail) before the finer (its tabs). Gates are parsed as expressions: `a === 'x' || a === 'y'` yields one section per literal, and an `&&` compound (`section === 'Projects' && tab === 'Club Fittings'`) yields one section whose `conditions` lists every {var: value} it needs. A `queryParam` is reported only when the URL value actually flows into the variable (not when it is mapped through a lookup table). Section ids are the exact literals the app compares against (case-sensitive in the app — e.g. `/home?view=Customers`); the runtime tools' `section` argument matches them case- and whitespace-insensitively and errors with the valid ids when nothing matches. Works for both Vue and React. Returns `{ containers, note? }`; `note` explains an empty result.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_hook_detail",
    description:
      "Get detailed information about a custom hook or Vue composable. Resolves by SYMBOL NAME regardless of directory: a `use*`-named export is found whether it lives in src/composables/, src/services/, or anywhere else, and whether or not it is its file's primary export. Returns parameters, return type, query keys, adapter/service calls, data fetching pattern, which components use it, plus `architectureLayer` (the FILE's layer as indexed — a composable in src/services/ honestly reports `service`), `isPrimaryExport`, `siblingExports`, and a `caveat` flagging which fields are file-level rather than symbol-scoped. If the name matches multiple hooks, returns `ambiguous` with candidates — re-call with `file`. A name that resolves to nothing returns `found: false` WITH `suggestions` (near-matches, including matches on other modules' exported symbols) — never a bare miss.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: 'Hook name (e.g., "useCart", "useOrders")',
        },
        file: {
          type: "string",
          description: "Optional path substring to disambiguate when the name matches multiple files",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "find_dead_code",
    description:
      "Find dead code — exported components, hooks, services, and adapters that are never imported or used anywhere else in the codebase, AND class / adapter-object methods (`Owner.method`, `unusedMethods`) that nothing calls or references. Returns unused exports and methods with reasons; read `methodCaveat` (dynamic access and framework-invoked methods can look unused) and confirm with a grep before deleting.",
    inputSchema: {
      type: "object",
      properties: {
        layer: {
          type: "string",
          description:
            "Optional: limit dead code search to a specific architecture layer",
          enum: LAYER_ENUM,
        },
      },
      required: [],
    },
  },
  {
    name: "get_data_flow",
    description:
      "Trace the full data path from a component through composables/stores → services → adapters → API endpoints, INCLUDING data fetched by child components. Returns per-chain detail (each tagged with the `via` render path that reached it) plus `allEndpoints` — the union of every endpoint the rendered route hits. Store-mediated flows (Pinia/Zustand) are traced too. Large traces come back with `mode: \"summary\"` (owners + counts; allEndpoints still complete) — pass summary:false for every chain. An EMPTY trace carries `resolved: true` and a `reason`; a lookup miss is `found: false`. If the name matches multiple items, returns `ambiguous` with candidates — re-call with `file`.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Component or composable name (e.g., "ProjectModal", "useProjectModal")',
        },
        depth: {
          type: "number",
          description:
            "How deep into the child component tree to trace (default 3). 0 = the target's own calls only.",
        },
        summary: {
          type: "boolean",
          description:
            "Summary mode: allEndpoints plus per-owner chain/endpoint counts instead of every chain. Turns on automatically when the full trace exceeds ~20k characters (a whole shell page); pass false to force full chains, true to force the summary.",
        },
        file: {
          type: "string",
          description: "Optional path substring to disambiguate when the name matches multiple files",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "find_dangling_listeners",
    description:
      "Find dead event wiring across the catalog: a parent binds @some-event on a child component that never fires it — either the child DECLARES the event but never emit()s it (dead plumbing), or it neither declares nor emits it (a typo/renamed event). Native DOM events and children with dynamic/undeclared emit APIs are excluded to avoid false positives. This is the cross-component companion to the per-component emitsDead/emitsFired fields (see get_component_detail). Vue only. Pass `file` to scope to parents under a path substring.",
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "Optional path substring — only check parent components whose path matches.",
        },
      },
      required: [],
    },
  },
  {
    name: "audit_template_patterns",
    description:
      "Repo-wide template-layer design-drift audit for Vue overlays/modals — the one-call replacement for grepping overlay classes, backdrop @click handlers, Teleport, z-index, and header markup. Returns per-component signals (overlays + whether the backdrop click uses .self, Teleport target, z-index values, headings) plus synthesized findings: backdrop-click-missing-self, overlay-not-teleported, modal-no-heading, zindex-exceeds-max (only when templatePatterns.maxZIndex is configured), and more. Raw per-component signals are also on get_component_detail.templatePatterns. Vue only. Pass `file` to scope by path substring.",
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "Optional path substring — only audit components whose path matches.",
        },
      },
      required: [],
    },
  },
  {
    name: "server_info",
    description:
      "Which atlas-ui code is answering and against what: version, git sha + dirty flag of the atlas-ui install, dist build time vs this process's start (a `build.stale` note means the running server is OLDER than the build on disk — reconnect the MCP), workspaceRoot, the effective config, catalog size / lastScanned / byLayer / unscannedDirs (directories under src/ the catalog does not index), browser login state per profile with WHO it signs in as (`account`: the login email resolved from config/env — never a password — and the app's own signed-in user, roles and impersonation as last read from storage), and whether the dev server answers (HTTP status + page <title>). Pass refresh:true to reload the WHOLE .atlas-ui.json (scan targets, aliases, route files, browser) and rescan the catalog without restarting — use it after editing config, or when results look stale.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Reload the full config and rescan before reporting (default false).",
        },
      },
      required: [],
    },
  },
  {
    name: "whats_affected",
    description:
      "The edit→verify glue: given changed files (or auto-detected from git status when omitted), walk the dependency graph UPSTREAM to find every component/page affected by the change, map those to routes, and return concrete verification targets — ready-to-run check_page/render_component suggestions. Each changed file gets a risk classification (low/medium/high/critical with a scoring breakdown: layer, blast radius, routes reached, direct dependents) and the result carries an overallRisk; routes and suggested checks are ordered riskiest-first. Affected items carry gatedBy when they mount their dependency behind v-if/v-show/v-for (e.g. a modal) — drive that guard during verification or the change won't be exercised. Call it after editing to know exactly what to re-check in the browser and how carefully.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description:
            'Workspace-relative changed files (e.g., ["src/composables/useOrders.ts"]). Omit to auto-detect from git status.',
        },
        offset: {
          type: "number",
          description:
            "Skip this many affected items (for paging past the default 100-item page). Default 0.",
        },
        maxItems: {
          type: "number",
          description: "Page size for affectedItems (max 500). Default 100.",
        },
        maxDistance: {
          type: "number",
          description:
            "Cap the upstream walk at this distance (1 = direct users only). Default 5.",
        },
      },
      required: [],
    },
  },
];
