// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { filePathToLanguage } from "@renderer/utils/highlight/filePathToLanguage";
import { BlockResolutionChoice } from "@shared/conflicts";

import type { ConflictBlock } from "@shared/conflicts";

export const VIEWZONE_HEIGHT = 24;
export const SAVE_DEBOUNCE_MS = 300;

// Remap highlight.js language IDs that differ from Monaco's built-in IDs
const HLJS_TO_MONACO: Record<string, string> = {
  bash: "shell",
  dos: "bat",
  text: "plaintext",
  verse: "plaintext",
  protobuf: "plaintext",
};

export function getLanguageFromPath(filePath: string): string {
  const lang = filePathToLanguage(filePath);
  if (!lang) return "plaintext";
  return HLJS_TO_MONACO[lang] ?? lang;
}

export const EDITOR_OPTIONS = {
  readOnly: false,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  lineNumbersMinChars: 3,
  glyphMargin: false,
  lineDecorationsWidth: 9,
  folding: false,
  renderLineHighlight: "none" as const,
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  overviewRulerBorder: false,
  scrollbar: {
    vertical: "visible" as const,
    horizontal: "visible" as const,
    useShadows: false,
    verticalScrollbarSize: 8,
    horizontalScrollbarSize: 8,
    verticalSliderSize: 8,
    horizontalSliderSize: 8,
  },
  fontSize: 14,
  lineHeight: 21,
  fontFamily:
    "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
  automaticLayout: true,
  wordWrap: "off" as const,
  // Bracket colors would differ from the highlight.js previews.
  bracketPairColorization: { enabled: false },
  // Required for the highlight.js semantic tokens that color the Result panel.
  "semanticHighlighting.enabled": true,
  // Disable features not needed in a conflict resolution editor
  inlayHints: { enabled: "off" as const },
  quickSuggestions: false,
  suggestOnTriggerCharacters: false,
  parameterHints: { enabled: false },
  codeLens: false,
  hover: { enabled: false },
  contextmenu: false,
};

// Resolve lines for a block given a resolution choice
export function getBlockLines(
  block: ConflictBlock,
  choice: BlockResolutionChoice
): string[] {
  switch (choice) {
    case BlockResolutionChoice.ACCEPT_CURRENT:
      return block.oursLines;
    case BlockResolutionChoice.ACCEPT_INCOMING:
      return block.theirsLines;
    case BlockResolutionChoice.ACCEPT_BOTH:
      return [...block.oursLines, ...block.theirsLines];
    case BlockResolutionChoice.IGNORE:
      return block.baseLines;
  }
}
