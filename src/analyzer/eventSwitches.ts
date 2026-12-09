import ts from "typescript";
import { NodeTypes } from "@vue/compiler-dom";
import type { ElementNode } from "@vue/compiler-dom";
import { eventBindings, expressionSource, isComponentElement, pascalize, walkElements } from "./sfcParser.js";

/**
 * A state variable a CHILD COMPONENT switches by handing the new value up:
 * `<SectionTabs @tab-change="handleTabChange" />` with
 * `function handleTabChange(id) { activeTab.value = id }`, an inline
 * `@change="activeTab = $event"`, `(id) => (activeTab = id)`, or
 * `v-model:active-tab="activeTab"`. The literal each section compares the
 * variable to is then what the child's control emits — usually its label —
 * which no literal `@click="activeTab = 'x'"` in this template shows.
 */
export interface EventSwitch {
  /** The variable assigned (without `.value`). */
  variable: string;
  /** The component whose event sets it, e.g. "SectionTabs". */
  component: string;
  /** `@tab-change → handleTabChange`, `v-model:active-tab`. */
  via: string;
}

/**
 * Every variable a child component's event (or v-model) assigns from the
 * value it emits. Keys on Vue directives and the script's own functions only,
 * never on app-specific names. `script` is the SFC's script + script setup.
 */
export function findEventSwitches(templateAst: unknown, script: string): Map<string, EventSwitch> {
  const out = new Map<string, EventSwitch>();
  const functions = scriptFunctions(script);
  walkElements(templateAst as Parameters<typeof walkElements>[0], (el: ElementNode) => {
    if (!isComponentElement(el) || el.tag === "component") return;
    const component = pascalize(el.tag);
    const add = (variable: string, via: string) => {
      if (!out.has(variable)) out.set(variable, { variable, component, via });
    };
    for (const p of el.props) {
      if (p.type !== NodeTypes.DIRECTIVE || p.name !== "model" || !p.exp) continue;
      const v = plainVariable(expressionSource(p.exp).trim());
      const arg = p.arg?.type === NodeTypes.SIMPLE_EXPRESSION && p.arg.isStatic ? `:${p.arg.content}` : "";
      if (v) add(v, `v-model${arg}`);
    }
    for (const ev of eventBindings(el)) {
      if (!ev.expression) continue;
      for (const { variable, handler } of assignedFromPayload(ev.expression, functions)) {
        add(variable, `@${ev.event}${handler ? ` → ${handler}` : ""}`);
      }
    }
  });
  return out;
}

/** `activeTab` or `activeTab.value` → "activeTab"; anything else → undefined. */
function plainVariable(expr: string): string | undefined {
  const m = /^([A-Za-z_$][\w$]*)(?:\.value)?$/.exec(expr);
  return m ? m[1] : undefined;
}

/** A script function: its parameter names and its body. */
interface ScriptFunction {
  params: string[];
  body: ts.Node;
}

/** Top-level-ish named functions of the script: declarations and `const f = (…) => …` / function expressions. */
function scriptFunctions(script: string): Map<string, ScriptFunction> {
  const out = new Map<string, ScriptFunction>();
  if (!script) return out;
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile("s.ts", script, ts.ScriptTarget.Latest, true);
  } catch {
    return out;
  }
  const paramNames = (ps: ts.NodeArray<ts.ParameterDeclaration>) =>
    ps.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""));
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) out.set(n.name.text, { params: paramNames(n.parameters), body: n.body });
    if (
      ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      out.set(n.name.text, { params: paramNames(n.initializer.parameters), body: n.initializer.body });
    }
    // Options API: methods: { handleTabChange(id) { this.activeTab = id } }
    if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.body && !out.has(n.name.text)) {
      out.set(n.name.text, { params: paramNames(n.parameters), body: n.body });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Variables assigned directly from identifier `param` in `body`: `x = p`, `x.value = p`, `this.x = p`. */
function assignedFrom(body: ts.Node, param: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.right) &&
      n.right.text === param
    ) {
      const l = n.left;
      let v: string | undefined;
      if (ts.isIdentifier(l)) v = l.text;
      else if (ts.isPropertyAccessExpression(l)) {
        if (l.expression.kind === ts.SyntaxKind.ThisKeyword) v = l.name.text;
        else if (ts.isIdentifier(l.expression) && l.name.text === "value") v = l.expression.text;
      }
      if (v && !out.includes(v)) out.push(v);
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}

/**
 * What an event handler expression assigns from the event's payload:
 * `handler` (the payload is its first argument), `handler($event, …)`,
 * `x = $event`, `(id) => (x = id)`.
 */
function assignedFromPayload(
  expr: string,
  functions: Map<string, ScriptFunction>
): Array<{ variable: string; handler?: string }> {
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile("e.ts", `(${expr});`, ts.ScriptTarget.Latest, true);
  } catch {
    return [];
  }
  const stmt = sf.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) return [];
  let e: ts.Expression = stmt.expression;
  while (ts.isParenthesizedExpression(e)) e = e.expression;

  const viaFunction = (name: string, argIndex: number) => {
    const fn = functions.get(name);
    const param = fn?.params[argIndex];
    return fn && param ? assignedFrom(fn.body, param).map((variable) => ({ variable, handler: name })) : [];
  };
  if (ts.isIdentifier(e)) return viaFunction(e.text, 0);
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
    const i = e.arguments.findIndex((a) => ts.isIdentifier(a) && a.text === "$event");
    return i >= 0 ? viaFunction(e.expression.text, i) : [];
  }
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
    const out: Array<{ variable: string; handler?: string }> = [];
    e.parameters.forEach((p) => {
      if (!ts.isIdentifier(p.name)) return;
      for (const variable of assignedFrom(e.body, p.name.text)) out.push({ variable });
      // `(id) => handleTabChange(id)`
      const call = ts.isCallExpression(e.body) ? e.body : undefined;
      if (call && ts.isIdentifier(call.expression)) {
        const k = call.arguments.findIndex((a) => ts.isIdentifier(a) && a.text === (p.name as ts.Identifier).text);
        if (k >= 0) out.push(...viaFunction(call.expression.text, k));
      }
    });
    return out;
  }
  // Inline statement(s): `activeTab = $event`
  return assignedFrom(e, "$event").map((variable) => ({ variable }));
}

/**
 * A text selector for a control labelled like `value`: case-insensitive, any
 * spacing, `-`/`_` or camelCase between words — `"Line Items"`,
 * `"line-items"` and `"lineItems"` all find a tab reading "Line Items".
 * Anchored, so it matches the label's own element (not a container around it)
 * and not a longer label ("All Projects" for "Projects").
 */
export function labelTextSelector(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  if (!words.length) return `text="${value}"`;
  return `text=/^\\s*${words.join("[\\s_-]*")}\\s*$/i`;
}
