// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";

import { hljsThemeRules } from "./hljsSemanticTokens";

import type * as monaco from "monaco-editor";

export const CONFLICT_RESULT_THEME = "conflict-result-dark";

// Resolve a CSS variable reference (e.g. "var(--eds_300_xxx)") to a hex
// color string that Monaco's defineTheme accepts (#RRGGBB or #RRGGBBAA).
// EDS tokens may resolve to rgba() or #hex — both are normalised to hex.
function resolveColor(cssVar: string): string {
  const varMatch = cssVar.match(/^var\((.+)\)$/);
  if (!varMatch) return cssVar;

  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(varMatch[1])
    .trim();
  if (raw.startsWith("#")) return raw;

  const rgbaMatch = raw.match(
    /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/
  );
  if (!rgbaMatch) return raw;

  const [, r, g, b, a] = rgbaMatch;
  const hex = [r, g, b]
    .map((c) => Number(c).toString(16).padStart(2, "0"))
    .join("");
  if (a === undefined) return `#${hex}`;
  return `#${hex}${alphaHex(a)}`;
}

function alphaHex(opacity: string): string {
  return Math.round(Number(opacity) * 255)
    .toString(16)
    .padStart(2, "0");
}

// EDS ships translucent colors as a solid color plus a separate opacity
// token, but Monaco needs them combined into one #RRGGBBAA value.
function resolveTranslucentColor(colorVar: string, opacityVar: string): string {
  return `${resolveColor(colorVar).slice(0, 7)}${alphaHex(resolveColor(opacityVar))}`;
}

// Monaco throws on a token color that is not #RRGGBB[AA], which would abort the
// editor mount, so an unresolvable EDS value falls back to github-dark's text color.
export function tokenForeground(cssVar: string): string {
  const color = resolveColor(cssVar);
  return /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color) ? color : "#c9d1d9";
}

// Token colors come from hljsThemeRules, applied to semantic tokens built from
// the same highlight.js output as the other conflict panels. Monarch tokens and
// unclassed text use the previews' text color.
// Editor chrome `colors` use EDS design tokens, resolved to hex at mount time.
function createConflictResultTheme(): monaco.editor.IStandaloneThemeData {
  const resolve = resolveColor;
  return {
    base: "vs-dark",
    inherit: false,
    rules: [
      {
        token: "",
        foreground: tokenForeground(themeVars.color.foreground.primary),
      },
      ...hljsThemeRules,
    ],
    colors: {
      "editor.background": resolve(themeVars.color.neutral[100]),
      "editor.foreground": resolve(themeVars.color.foreground.primary),
      "editor.lineHighlightBackground": resolve(themeVars.color.neutral[150]),
      "editorLineNumber.foreground": resolve(
        themeVars.color.foreground.secondary
      ),
      "editorLineNumber.activeForeground": resolve(
        themeVars.color.foreground.primary
      ),
      "editor.selectionBackground": resolveTranslucentColor(
        themeVars.color.palette.blue[500],
        themeVars.opacity.highlight
      ),
      "editor.inactiveSelectionBackground": resolve(
        themeVars.color.transparent.light["065"]
      ),
      "editorGutter.background": resolve(
        themeVars.color.background.elevated.medium
      ),
      "editorCursor.foreground": resolve(themeVars.color.foreground.primary),

      // Scrollbar — match global 8px scrollbar (always visible when scrollable)
      "scrollbarSlider.background": resolve(themeVars.color.border.subtle),
      "scrollbarSlider.hoverBackground": resolve(
        themeVars.color.transparent.light["035"]
      ),
      "scrollbarSlider.activeBackground": resolve(
        themeVars.color.transparent.light["035"]
      ),
      "scrollbar.shadow": resolve(themeVars.color.transparent.full),

      // Borders & widgets
      "editorWidget.background": resolve(
        themeVars.color.background.elevated.low
      ),
      "editorWidget.border": resolve(themeVars.color.border.subtle),
    },
  };
}

// Cached theme instance — avoids repeated getComputedStyle calls (18 per
// creation) that block the main thread on every Monaco mount.
let cachedTheme: monaco.editor.IStandaloneThemeData | null = null;

export function getConflictResultTheme(): monaco.editor.IStandaloneThemeData {
  if (!cachedTheme) {
    cachedTheme = createConflictResultTheme();
  }
  return cachedTheme;
}

// CSS classes used by Monaco deltaDecorations for conflict block styling
export const decorationClassNames = {
  unresolvedBlock: "conflict-block-unresolved",
  unresolvedBlockLine: "conflict-block-unresolved-line",
  resolvedBlockLine: "conflict-block-resolved-line",
  insertLineBackground: "conflict-insert-line-bg",
  insertLineGutter: "conflict-insert-line-gutter",
  deletedLineBackground: "conflict-deleted-line-bg",
  deletedLineGutter: "conflict-deleted-line-gutter",
} as const;
