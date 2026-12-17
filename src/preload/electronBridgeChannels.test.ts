// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { ipcEvent } from "@shared/ipcEvents";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { INVOKE_CHANNELS, ON_CHANNELS, SEND_CHANNELS } from "./electronBridge";

const RENDERER_SRC = path.resolve(__dirname, "../renderer/src");

const DIRECTIONS: Record<string, Record<string, true>> = {
  send: SEND_CHANNELS,
  invoke: INVOKE_CHANNELS,
  on: ON_CHANNELS,
  once: ON_CHANNELS,
};

function rendererSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : rendererSourceFiles(full);
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      return [];
    }
    return [full];
  });
}

type Scan = {
  // Direction -> channel value -> first file:line that uses it.
  used: Record<string, Record<string, string>>;
  // `ipcEvent.X` passed to a call whose method is not send/invoke/on/once.
  other: string[];
};

function scanRenderer(): Scan {
  const used: Scan["used"] = Object.create(null);
  const other: string[] = [];
  for (const direction of Object.keys(DIRECTIONS)) {
    used[direction] = Object.create(null);
  }
  for (const file of rendererSourceFiles(RENDERER_SRC)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const first = node.arguments[0];
        if (
          first &&
          ts.isPropertyAccessExpression(first) &&
          ts.isIdentifier(first.expression) &&
          first.expression.text === "ipcEvent"
        ) {
          const name = first.name.text as keyof typeof ipcEvent;
          const value = ipcEvent[name];
          const where = `${path.relative(RENDERER_SRC, file)}:${
            source.getLineAndCharacterOfPosition(first.getStart()).line + 1
          }`;
          const direction = node.expression.name.text;
          if (value && DIRECTIONS[direction]) {
            used[direction][value] ??= where;
          } else if (value) {
            other.push(`${where} ${direction}(ipcEvent.${name})`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { used, other };
}

describe("electron bridge channel allowlists", () => {
  const scan = scanRenderer();

  it("finds the renderer call sites", () => {
    expect(Object.keys(scan.used.send).length).toBeGreaterThan(0);
    expect(Object.keys(scan.used.invoke).length).toBeGreaterThan(0);
    expect(Object.keys(scan.used.on).length).toBeGreaterThan(0);
  });

  it("allows every channel the renderer uses, in the direction it uses it", () => {
    const missing: string[] = [];
    for (const [direction, channels] of Object.entries(scan.used)) {
      for (const [channel, where] of Object.entries(channels)) {
        if (!DIRECTIONS[direction][channel]) {
          missing.push(`${direction} ${channel} (${where})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("lists no channel the renderer does not use", () => {
    const unused: string[] = [];
    const lists: [string, Record<string, true>, string[]][] = [
      ["send", SEND_CHANNELS, ["send"]],
      ["invoke", INVOKE_CHANNELS, ["invoke"]],
      ["on", ON_CHANNELS, ["on", "once"]],
    ];
    for (const [kind, list, directions] of lists) {
      for (const channel of Object.keys(list)) {
        if (!directions.some((d) => scan.used[d][channel])) {
          unused.push(`${kind} ${channel}`);
        }
      }
    }
    expect(unused).toEqual([]);
  });

  it("reports calls it cannot attribute to a direction", () => {
    expect(scan.other).toEqual([]);
  });
});
