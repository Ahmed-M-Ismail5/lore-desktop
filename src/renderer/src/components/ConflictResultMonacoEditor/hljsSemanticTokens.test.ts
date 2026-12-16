// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { MAX_HIGHLIGHT_CHARS } from "@renderer/utils/highlight/highlightToHastLines";
import { lowlight } from "@renderer/utils/highlight/lowlight";
import { describe, expect, it, vi } from "vitest";

import {
  HLJS_SEMANTIC_TOKENS_LEGEND,
  createHljsSemanticTokensBuilder,
  hljsThemeRules,
  hljsTokenType,
} from "./hljsSemanticTokens";
import { getConflictResultTheme, tokenForeground } from "./monacoTheme";

interface DecodedToken {
  line: number;
  column: number;
  text: string;
  type: string;
}

function decode(content: string, data: Uint32Array): DecodedToken[] {
  const lines = content.split(/\r\n|\r|\n/);
  const tokens: DecodedToken[] = [];
  let line = 0;
  let column = 0;
  for (let i = 0; i < data.length; i += 5) {
    const [deltaLine, deltaStart, length, typeIndex] = data.slice(i, i + 4);
    line += deltaLine;
    column = deltaLine === 0 ? column + deltaStart : deltaStart;
    tokens.push({
      line,
      column,
      text: lines[line].slice(column, column + length),
      type: HLJS_SEMANTIC_TOKENS_LEGEND.tokenTypes[typeIndex],
    });
  }
  return tokens;
}

function themeColor(tokenType: string): string | undefined {
  return getConflictResultTheme().rules.find((r) => r.token === tokenType)
    ?.foreground;
}

const toLines = (content: string) => content.split(/\r\n|\r|\n/);

const buildHljsSemanticTokens = (filePath: string, content: string) =>
  createHljsSemanticTokensBuilder()(filePath, toLines(content));

describe("createHljsSemanticTokensBuilder", () => {
  it("colors TypeScript the way the highlight.js previews do", () => {
    const content = [
      "// note",
      'export function greet(name: string) { return "hi" + 42; }',
    ].join("\n");

    const tokens = decode(
      content,
      buildHljsSemanticTokens("src/greet.ts", content)
    );

    expect(tokens).toEqual(
      expect.arrayContaining([
        { line: 0, column: 0, text: "// note", type: "hljs-comment" },
        { line: 1, column: 0, text: "export", type: "hljs-keyword" },
        { line: 1, column: 16, text: "greet", type: "hljs-entity" },
        { line: 1, column: 28, text: "string", type: "hljs-variable" },
        { line: 1, column: 45, text: '"hi"', type: "hljs-string" },
        { line: 1, column: 52, text: "42", type: "hljs-constant" },
      ])
    );
  });

  it("keeps token positions aligned with CRLF line endings", () => {
    const content = "int a = 1;\r\n// c\r\n";

    const tokens = decode(content, buildHljsSemanticTokens("a.cpp", content));

    expect(tokens).toEqual([
      { line: 0, column: 0, text: "int", type: "hljs-keyword" },
      { line: 0, column: 8, text: "1", type: "hljs-constant" },
      { line: 1, column: 0, text: "// c", type: "hljs-comment" },
    ]);
  });

  it("detects the language like the previews when the extension is unmapped", () => {
    const content = '#!/bin/bash\necho "hello"\n';

    const tokens = decode(content, buildHljsSemanticTokens("run", content));

    expect(tokens.map((t) => t.type)).toContain("hljs-string");
  });

  it("reuses the detected language for later edits of the same file", () => {
    const build = createHljsSemanticTokensBuilder();
    const highlightAuto = vi.spyOn(lowlight, "highlightAuto");

    build("run", toLines('#!/bin/bash\necho "hello"\n'));
    build("run", toLines('#!/bin/bash\necho "hello world"\n'));
    build("other", toLines('#!/bin/bash\necho "hello"\n'));
    build("notes", toLines("foo bar baz\n"));
    build("notes", toLines("foo bar baz qux\n"));

    expect(highlightAuto).toHaveBeenCalledTimes(3);
    highlightAuto.mockRestore();
  });

  it("detects the language once an oversized unmapped file shrinks below the cap", () => {
    const build = createHljsSemanticTokensBuilder();
    const script = '#!/bin/bash\necho "hello"';

    build("run", [script, "x".repeat(MAX_HIGHLIGHT_CHARS)]);
    const content = `${script}\n`;
    const tokens = decode(content, build("run", toLines(content)));

    expect(tokens.map((t) => t.type)).toContain("hljs-string");
  });

  it("keeps deleted display-only lines from recoloring live code", () => {
    const content = "/*\nconst a = 1;\n*/";

    const tokens = decode(
      content,
      createHljsSemanticTokensBuilder()("a.ts", toLines(content), [1, 3])
    );

    expect(tokens).toEqual([
      { line: 0, column: 0, text: "/*", type: "hljs-comment" },
      { line: 1, column: 0, text: "const", type: "hljs-keyword" },
      { line: 1, column: 10, text: "1", type: "hljs-constant" },
      { line: 2, column: 0, text: "*/", type: "hljs-comment" },
    ]);
  });

  it("emits no tokens for plain text files", () => {
    const content = "function x() {}";

    expect(buildHljsSemanticTokens("notes.txt", content)).toHaveLength(0);
  });
});

describe("hljsTokenType", () => {
  it("resolves flattened scopes by CSS cascade order", () => {
    // `.hljs-meta` comes after `.hljs-keyword` in github-dark.css.
    expect(hljsTokenType(["hljs-meta", "hljs-keyword"])).toBe("hljs-constant");
    // `.hljs-variable.language_` is more specific than the later `.hljs-variable`.
    expect(hljsTokenType(["hljs-variable", "language_"])).toBe("hljs-keyword");
    expect(hljsTokenType(["hljs-title", "function_"])).toBe("hljs-entity");
    expect(hljsTokenType(["hljs-params"])).toBeUndefined();
  });
});

describe("conflict result theme", () => {
  it("uses the github-dark palette for every highlight.js token type", () => {
    expect(themeColor("hljs-keyword")).toBe("ff7b72");
    expect(themeColor("hljs-entity")).toBe("d2a8ff");
    expect(themeColor("hljs-constant")).toBe("79c0ff");
    expect(themeColor("hljs-string")).toBe("a5d6ff");
    expect(themeColor("hljs-variable")).toBe("ffa657");
    expect(themeColor("hljs-comment")).toBe("8b949e");
    expect(themeColor("hljs-tag")).toBe("7ee787");
    for (const type of HLJS_SEMANTIC_TOKENS_LEGEND.tokenTypes) {
      expect(hljsThemeRules.some((r) => r.token === type)).toBe(true);
    }
  });

  it("leaves Monarch tokens and unclassed text to the default foreground", () => {
    const theme = getConflictResultTheme();
    expect(theme.rules.map((r) => r.token)).toEqual([
      "",
      ...HLJS_SEMANTIC_TOKENS_LEGEND.tokenTypes,
    ]);
  });
});

describe("tokenForeground", () => {
  it("falls back to a valid color when the EDS variable does not resolve", () => {
    expect(tokenForeground("var(--missing)")).toBe("#c9d1d9");
    expect(tokenForeground("#ffffffF2")).toBe("#ffffffF2");
  });
});
