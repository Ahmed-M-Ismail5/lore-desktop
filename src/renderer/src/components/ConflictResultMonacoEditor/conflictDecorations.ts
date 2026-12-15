// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { BlockResolutionChoice, resolutionLabelKeys } from "@shared/conflicts";

import { decorationClassNames } from "./monacoTheme";

import type { ResultBlockRange } from "@renderer/utils/buildMergedResult";
import type { BlockResolutions } from "@shared/conflicts";
import type * as monaco from "monaco-editor";

export interface BlockLineData {
  blockIndex: number;
  currentLines: string[];
  baseLines: string[];
}

export const MAX_LCS_CELLS = 250_000;

// Above the cap the O(m * n) DP table is too costly for the main thread, so
// match a greedy in-order subsequence in O(m + n) time. This preserves both
// line order and multiplicity without allocating a DP table.
function computeUnchangedGreedySubsequence(
  currentLines: string[],
  baseLines: string[],
  start: number,
  curEnd: number,
  baseEnd: number
): number[] {
  const positions: Record<string, number[]> = Object.create(null);
  for (let j = start; j < baseEnd; j++) {
    const line = baseLines[j];
    (positions[line] ??= []).push(j);
  }
  const cursors: Record<string, number> = Object.create(null);
  const matched: number[] = [];
  let minBaseIndex = start;
  for (let i = start; i < curEnd; i++) {
    const line = currentLines[i];
    const list = positions[line];
    if (!list) continue;
    let cursor = cursors[line] ?? 0;
    while (cursor < list.length && list[cursor] < minBaseIndex) {
      cursor++;
    }
    if (cursor < list.length) {
      matched.push(i);
      minBaseIndex = list[cursor] + 1;
      cursor++;
    }
    cursors[line] = cursor;
  }
  return matched;
}

// Computes which indices in currentLines are "unchanged" relative to baseLines
// using LCS. Lines matched by LCS are considered unchanged (same content, possibly
// at a different position due to insertions/deletions around them).
export function computeUnchangedIndices(
  currentLines: string[],
  baseLines: string[]
): Set<number> {
  const unchanged = new Set<number>();
  let prefix = 0;
  const minLen = Math.min(currentLines.length, baseLines.length);
  while (prefix < minLen && currentLines[prefix] === baseLines[prefix]) {
    unchanged.add(prefix);
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    currentLines[currentLines.length - 1 - suffix] ===
      baseLines[baseLines.length - 1 - suffix]
  ) {
    unchanged.add(currentLines.length - 1 - suffix);
    suffix++;
  }
  const curEnd = currentLines.length - suffix;
  const baseEnd = baseLines.length - suffix;
  const m = curEnd - prefix;
  const n = baseEnd - prefix;
  if (m === 0 || n === 0) return unchanged;
  if ((m + 1) * (n + 1) > MAX_LCS_CELLS) {
    for (const idx of computeUnchangedGreedySubsequence(
      currentLines,
      baseLines,
      prefix,
      curEnd,
      baseEnd
    )) {
      unchanged.add(idx);
    }
    return unchanged;
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0)
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (currentLines[prefix + i - 1] === baseLines[prefix + j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (currentLines[prefix + i - 1] === baseLines[prefix + j - 1]) {
      unchanged.add(prefix + i - 1);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  return unchanged;
}

interface UnchangedCacheEntry {
  currentLines: string[];
  baseLines: string[];
  unchanged: Set<number>;
}

// Per-block LCS results keyed by block index. Indices are relative to the
// block start, so entries stay valid when edits elsewhere shift its line numbers.
export interface UnchangedCache {
  entries: Record<number, UnchangedCacheEntry>;
  misses: number;
}

export function createUnchangedCache(): UnchangedCache {
  return { entries: Object.create(null), misses: 0 };
}

function sameLines(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getUnchanged(
  cache: UnchangedCache | undefined,
  blockIndex: number,
  currentLines: string[],
  baseLines: string[]
): Set<number> {
  const hit = cache?.entries[blockIndex];
  if (
    hit &&
    sameLines(hit.currentLines, currentLines) &&
    sameLines(hit.baseLines, baseLines)
  ) {
    return hit.unchanged;
  }
  const unchanged = computeUnchangedIndices(currentLines, baseLines);
  if (cache) {
    cache.misses++;
    cache.entries[blockIndex] = { currentLines, baseLines, unchanged };
  }
  return unchanged;
}

function addPerLineDecorations(
  decorations: monaco.editor.IModelDeltaDecoration[],
  startLine: number,
  ld: BlockLineData,
  cache: UnchangedCache | undefined
): void {
  const { currentLines, baseLines } = ld;
  const unchanged = getUnchanged(cache, ld.blockIndex, currentLines, baseLines);
  for (let i = 0; i < currentLines.length; i++) {
    if (unchanged.has(i)) continue;

    const lineNumber = startLine + i;
    decorations.push({
      range: {
        startLineNumber: lineNumber,
        startColumn: 1,
        endLineNumber: lineNumber,
        endColumn: Number.MAX_SAFE_INTEGER,
      },
      options: {
        isWholeLine: true,
        className: decorationClassNames.insertLineBackground,
        marginClassName: decorationClassNames.insertLineGutter,
        stickiness: 1, // NeverGrowsWhenTypingAtEdges
      },
    });
  }
}

export function buildBlockDecorations(
  blockRanges: ResultBlockRange[],
  blockResolutions: BlockResolutions | null,
  manuallyEditedBlocks: Record<number, true>,
  blockLineData: BlockLineData[],
  cache?: UnchangedCache
): monaco.editor.IModelDeltaDecoration[] {
  const decorations: monaco.editor.IModelDeltaDecoration[] = [];
  const lineDataByBlock: Record<number, BlockLineData> = {};
  for (const ld of blockLineData) {
    lineDataByBlock[ld.blockIndex] = ld;
  }

  for (const range of blockRanges) {
    const choice = blockResolutions?.[range.blockIndex];
    const isManual = manuallyEditedBlocks[range.blockIndex];
    const startLine = range.startLine;
    const endLine = Math.max(range.startLine, range.endLine);
    const ld = lineDataByBlock[range.blockIndex];

    if (isManual) {
      // Manually edited — per-line green for lines differing from base
      if (ld) {
        addPerLineDecorations(decorations, startLine, ld, cache);
      }
      continue;
    }

    if (!choice || choice === BlockResolutionChoice.IGNORE) {
      // Unresolved or ignored — red outline + per-line green for changed lines
      decorations.push({
        range: {
          startLineNumber: startLine,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn: Number.MAX_SAFE_INTEGER,
        },
        options: {
          isWholeLine: true,
          blockClassName: decorationClassNames.unresolvedBlock,
          marginClassName: decorationClassNames.unresolvedBlockLine,
          stickiness: 1, // NeverGrowsWhenTypingAtEdges
        },
      });
      if (ld && !choice && ld.baseLines.length > 0) {
        addPerLineDecorations(decorations, startLine, ld, cache);
      }
    } else {
      // Resolved — per-line green for lines differing from base
      if (ld) {
        addPerLineDecorations(decorations, startLine, ld, cache);
      }
    }
  }

  if (cache) {
    const activeBlocks: Record<number, true> = Object.create(null);
    for (const range of blockRanges) {
      activeBlocks[range.blockIndex] = true;
    }
    for (const key of Object.keys(cache.entries)) {
      if (!activeBlocks[Number(key)]) {
        delete cache.entries[Number(key)];
      }
    }
  }

  return decorations;
}

export interface ViewZoneConfig {
  blockIndex: number;
  afterLineNumber: number;
  labelKey: string;
}

export function buildViewZoneConfigs(
  blockRanges: ResultBlockRange[],
  blockResolutions: BlockResolutions | null,
  manuallyEditedBlocks: Record<number, true>
): ViewZoneConfig[] {
  return blockRanges.map((range) => {
    const choice = blockResolutions?.[range.blockIndex];
    const isManual = manuallyEditedBlocks[range.blockIndex];

    let labelKey: string;
    if (isManual) {
      labelKey = "conflicts.resolution.manuallyResolved";
    } else if (choice) {
      labelKey = resolutionLabelKeys[choice];
    } else {
      labelKey = "conflicts.resolution.unresolved";
    }

    return {
      blockIndex: range.blockIndex,
      afterLineNumber: range.startLine - 1,
      labelKey,
    };
  });
}
