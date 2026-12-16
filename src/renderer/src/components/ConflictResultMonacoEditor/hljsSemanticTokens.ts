// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  getHastNodeClasses,
  getHastNodeTextValue,
} from "@renderer/utils/highlight/applyClassToHastLineRange";
import { filePathToLanguage } from "@renderer/utils/highlight/filePathToLanguage";
import {
  MAX_HIGHLIGHT_CHARS,
  highlightToHastLines,
} from "@renderer/utils/highlight/highlightToHastLines";

import type { HighlightLine } from "@renderer/utils/highlight/highlightToHastLines";
import type * as monaco from "monaco-editor";

interface HljsColorRule {
  tokenType: string;
  classes: string[];
  foreground: string;
  fontStyle?: string;
}

// Mirrors the token colors of highlight.js/styles/github-dark.css in source
// order, so the Result editor matches the Current/Base/Incoming previews.
// Monaco cannot paint token backgrounds (`.hljs-addition`/`.hljs-deletion`).
// Descendant selectors (`.hljs-meta .hljs-keyword`) are omitted: the previews
// flatten nested scopes onto one span, so those selectors never match there.
const HLJS_COLOR_RULES: HljsColorRule[] = [
  ...[
    ["hljs-doctag"],
    ["hljs-keyword"],
    ["hljs-template-tag"],
    ["hljs-template-variable"],
    ["hljs-type"],
    ["hljs-variable", "language_"],
  ].map((classes) => ({
    tokenType: "hljs-keyword",
    classes,
    foreground: "ff7b72",
  })),
  ...[
    ["hljs-title"],
    ["hljs-title", "class_"],
    ["hljs-title", "class_", "inherited__"],
    ["hljs-title", "function_"],
  ].map((classes) => ({
    tokenType: "hljs-entity",
    classes,
    foreground: "d2a8ff",
  })),
  ...[
    "hljs-attr",
    "hljs-attribute",
    "hljs-literal",
    "hljs-meta",
    "hljs-number",
    "hljs-operator",
    "hljs-variable",
    "hljs-selector-attr",
    "hljs-selector-class",
    "hljs-selector-id",
  ].map((cls) => ({
    tokenType: "hljs-constant",
    classes: [cls],
    foreground: "79c0ff",
  })),
  ...["hljs-regexp", "hljs-string"].map((cls) => ({
    tokenType: "hljs-string",
    classes: [cls],
    foreground: "a5d6ff",
  })),
  ...["hljs-built_in", "hljs-symbol"].map((cls) => ({
    tokenType: "hljs-variable",
    classes: [cls],
    foreground: "ffa657",
  })),
  ...["hljs-comment", "hljs-code", "hljs-formula"].map((cls) => ({
    tokenType: "hljs-comment",
    classes: [cls],
    foreground: "8b949e",
  })),
  ...[
    "hljs-name",
    "hljs-quote",
    "hljs-selector-tag",
    "hljs-selector-pseudo",
  ].map((cls) => ({
    tokenType: "hljs-tag",
    classes: [cls],
    foreground: "7ee787",
  })),
  { tokenType: "hljs-subst", classes: ["hljs-subst"], foreground: "c9d1d9" },
  {
    tokenType: "hljs-section",
    classes: ["hljs-section"],
    foreground: "1f6feb",
    fontStyle: "bold",
  },
  { tokenType: "hljs-bullet", classes: ["hljs-bullet"], foreground: "f2cc60" },
  {
    tokenType: "hljs-emphasis",
    classes: ["hljs-emphasis"],
    foreground: "c9d1d9",
    fontStyle: "italic",
  },
  {
    tokenType: "hljs-strong",
    classes: ["hljs-strong"],
    foreground: "c9d1d9",
    fontStyle: "bold",
  },
  {
    tokenType: "hljs-addition",
    classes: ["hljs-addition"],
    foreground: "aff5b4",
  },
  {
    tokenType: "hljs-deletion",
    classes: ["hljs-deletion"],
    foreground: "ffdcd7",
  },
];

const firstRuleByTokenType: Record<string, HljsColorRule> = Object.create(null);
for (const rule of HLJS_COLOR_RULES) {
  firstRuleByTokenType[rule.tokenType] ??= rule;
}

const HLJS_TOKEN_TYPES = Object.keys(firstRuleByTokenType);

const tokenTypeIndex: Record<string, number> = Object.create(null);
HLJS_TOKEN_TYPES.forEach((type, index) => {
  tokenTypeIndex[type] = index;
});

export const HLJS_SEMANTIC_TOKENS_LEGEND: monaco.languages.SemanticTokensLegend =
  { tokenTypes: HLJS_TOKEN_TYPES, tokenModifiers: [] };

export const hljsThemeRules: monaco.editor.ITokenThemeRule[] =
  HLJS_TOKEN_TYPES.map((tokenType) => {
    const { foreground, fontStyle } = firstRuleByTokenType[tokenType];
    return { token: tokenType, foreground, ...(fontStyle && { fontStyle }) };
  });

// Applies CSS cascade order: the most specific matching rule wins, ties go to
// the later rule.
export function hljsTokenType(classNames: string[]): string | undefined {
  let winner: HljsColorRule | undefined;
  for (const rule of HLJS_COLOR_RULES) {
    if (!rule.classes.every((cls) => classNames.includes(cls))) continue;
    if (!winner || rule.classes.length >= winner.classes.length) {
      winner = rule;
    }
  }
  return winner?.tokenType;
}

// Encodes the previews' highlight.js output as Monaco semantic tokens:
// [deltaLine, deltaStartColumn, length, tokenTypeIndex, modifiers] per token.
function encodeSemanticTokens(hast: HighlightLine[]): Uint32Array {
  const data: number[] = [];
  let prevLine = 0;
  let prevStart = 0;

  hast.forEach((line, lineIndex) => {
    let column = 0;
    for (const node of line) {
      const length = getHastNodeTextValue(node).length;
      const tokenType = length
        ? hljsTokenType(getHastNodeClasses(node))
        : undefined;
      if (tokenType) {
        const deltaLine = lineIndex - prevLine;
        data.push(
          deltaLine,
          deltaLine === 0 ? column - prevStart : column,
          length,
          tokenTypeIndex[tokenType],
          0
        );
        prevLine = lineIndex;
        prevStart = column;
      }
      column += length;
    }
  });

  return new Uint32Array(data);
}

// Tokens are rebuilt after every edit, so the language highlight.js detects for
// an unmapped file is reused instead of running highlightAuto (every grammar)
// again. Create a new builder when the content is reloaded so it is detected
// afresh, as the previews do.
export function createHljsSemanticTokensBuilder() {
  let detected: { filePath: string; language: string } | null = null;

  // Display-only lines (deleted lines shown inline) are highlighted apart from
  // the live content, so a deleted `/*` cannot turn live code into a comment.
  return (
    filePath: string,
    lines: string[],
    displayOnlyLineNumbers: number[] = []
  ): Uint32Array => {
    const displayOnly = new Set(displayOnlyLineNumbers);
    const liveIndexes: number[] = [];
    const displayOnlyIndexes: number[] = [];
    lines.forEach((_, index) => {
      (displayOnly.has(index + 1) ? displayOnlyIndexes : liveIndexes).push(
        index
      );
    });

    const language =
      detected?.filePath === filePath
        ? detected.language
        : filePathToLanguage(filePath);
    const liveContent = liveIndexes.map((index) => lines[index]).join("\n");
    const live = highlightToHastLines(language, liveContent);
    // Above the cap nothing was detected, so keep detecting once it shrinks.
    if (liveContent.length <= MAX_HIGHLIGHT_CHARS) {
      // "text" stops a file no grammar recognizes being re-detected per edit.
      detected = {
        filePath,
        language: live.language || (liveContent && "text"),
      };
    }
    const displayOnlyHast = displayOnlyIndexes.length
      ? highlightToHastLines(
          live.language || language,
          displayOnlyIndexes.map((index) => lines[index]).join("\n")
        ).hast
      : [];

    const hast: HighlightLine[] = lines.map(() => []);
    liveIndexes.forEach((lineIndex, i) => {
      hast[lineIndex] = live.hast[i] ?? [];
    });
    displayOnlyIndexes.forEach((lineIndex, i) => {
      hast[lineIndex] = displayOnlyHast[i] ?? [];
    });
    return encodeSemanticTokens(hast);
  };
}
