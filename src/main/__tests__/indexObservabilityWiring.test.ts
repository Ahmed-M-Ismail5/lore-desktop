// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { CallExpression, Node } from "typescript";

// index.ts starts the whole app on import, so its wiring is checked from the
// source instead: the shutdown order is what keeps a consent save off a closed
// database.
const INDEX_PATH = path.resolve(__dirname, "../index.ts");
const source = ts.createSourceFile(
  INDEX_PATH,
  readFileSync(INDEX_PATH, "utf8"),
  ts.ScriptTarget.Latest,
  true
);

function calleeName(call: CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function callsIn(root: Node): CallExpression[] {
  const calls: CallExpression[] = [];
  const visit = (node: Node) => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return calls;
}

function onlyCall(calls: CallExpression[], name: string): CallExpression {
  const matches = calls.filter((call) => calleeName(call) === name);
  expect(matches, `calls to ${name}`).toHaveLength(1);
  return matches[0];
}

function mentions(node: Node, identifier: string): boolean {
  let found = false;
  const visit = (child: Node) => {
    if (ts.isIdentifier(child) && child.text === identifier) found = true;
    if (!found) ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

const allCalls = callsIn(source);

describe("index.ts observability wiring", () => {
  it("passes startObservability's lore recorder to initLoreIPC", () => {
    const start = onlyCall(allCalls, "startObservability");
    const declaration = start.parent;
    expect(ts.isVariableDeclaration(declaration)).toBe(true);
    const hooksName = (declaration as ts.VariableDeclaration).name.getText();

    const initLore = onlyCall(allCalls, "initLoreIPC");
    const passed = initLore.arguments.some(
      (arg) =>
        ts.isPropertyAccessExpression(arg) &&
        arg.name.text === "loreObservability" &&
        arg.expression.getText() === hooksName
    );
    expect(passed).toBe(true);
  });

  it("marks app ready right after the hooks are created", () => {
    const start = onlyCall(allCalls, "startObservability");
    const ready = onlyCall(allCalls, "markAppReady");
    expect(ready.getStart()).toBeGreaterThan(start.getEnd());
    const whenReady = onlyCall(allCalls, "whenReady");
    const chain = whenReady.parent.parent as CallExpression;
    expect(calleeName(chain)).toBe("then");
    expect(callsIn(chain)).toContain(ready);
    expect(callsIn(chain)).toContain(start);
  });

  it("marks the window shown when the main window is first shown", () => {
    const shown = onlyCall(allCalls, "markWindowShown");
    let node: Node = shown;
    while (!ts.isCallExpression(node) || calleeName(node) !== "on") {
      node = node.parent;
    }
    expect((node as CallExpression).arguments[0].getText()).toBe(
      '"ready-to-show"'
    );
    expect(mentions(node, "browserWindowShown")).toBe(true);
  });

  it("reports every repository activation, not only LOAD_REPOSITORY", () => {
    const loaded = onlyCall(allCalls, "onRepositoryLoaded");
    let scope: Node = loaded;
    while (!ts.isFunctionDeclaration(scope)) scope = scope.parent;
    expect(scope.name?.text).toBe("setRepositoryPathAndInitFS");
  });

  it("watches the console view's renderer as the console when the view is built", () => {
    const watch = onlyCall(allCalls, "watchRendererView");
    let scope: Node = watch;
    while (!ts.isFunctionDeclaration(scope)) scope = scope.parent;
    expect(scope.name?.text).toBe("buildConsoleView");
    expect(watch.arguments.map((arg) => arg.getText())).toEqual([
      "view.webContents",
      '"console"',
    ]);
  });

  it("initialises observability IPC after the database IPC", () => {
    const initDb = onlyCall(allCalls, "initDbIPC");
    const ready = onlyCall(allCalls, "afterDatabaseReady");
    expect(ready.getStart()).toBeGreaterThan(initDb.getStart());
  });

  it("stops consent IPC before the database closes and flushes after", () => {
    const setup = onlyCall(allCalls, "setupShutDown");
    const callback = setup.arguments.find(
      (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)
    );
    expect(callback).toBeDefined();
    const shutdownCalls = callsIn(callback!);

    const closeDb = shutdownCalls.filter(
      (call) =>
        calleeName(call) === "all" &&
        call.expression.getText().startsWith("Promise.") &&
        mentions(call, "shutdownDbIPC")
    );
    expect(closeDb).toHaveLength(1);

    // Plugins may still record while deactivating; only the DB must outlive them.
    const plugins = shutdownCalls.filter(
      (call) => calleeName(call) !== "all" && mentions(call, "shutdownPlugins")
    );
    expect(plugins).toHaveLength(1);
    const before = onlyCall(shutdownCalls, "beforeDatabaseClose");
    const after = onlyCall(shutdownCalls, "afterWorkersStopped");

    expect(before.getStart()).toBeGreaterThan(plugins[0].getEnd());
    expect(before.getEnd()).toBeLessThan(closeDb[0].getStart());
    expect(after.getStart()).toBeGreaterThan(closeDb[0].getEnd());
  });
});
