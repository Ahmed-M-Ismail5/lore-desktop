// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { BlockResolutionChoice } from "@shared/conflicts";
import { describe, expect, it } from "vitest";

import {
  MAX_LCS_CELLS,
  buildBlockDecorations,
  computeUnchangedIndices,
  createUnchangedCache,
} from "./conflictDecorations";

import type { BlockLineData } from "./conflictDecorations";

const lines = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`);

const insertLineNumbers = (
  decos: ReturnType<typeof buildBlockDecorations>
): number[] =>
  decos.filter((d) => d.options.className).map((d) => d.range.startLineNumber);

describe("buildBlockDecorations", () => {
  const resolutions = { 0: BlockResolutionChoice.CURRENT };

  it("decorates only lines that differ from base", () => {
    const data: BlockLineData[] = [
      { blockIndex: 0, currentLines: ["a", "X", "c"], baseLines: ["a", "c"] },
    ];
    const decos = buildBlockDecorations(
      [{ blockIndex: 0, startLine: 5, endLine: 7 }],
      resolutions,
      {},
      data
    );
    expect(insertLineNumbers(decos)).toEqual([6]);
  });

  it("reuses cached results for untouched blocks and shifts their lines", () => {
    const cache = createUnchangedCache();
    const res = {
      0: BlockResolutionChoice.CURRENT,
      1: BlockResolutionChoice.CURRENT,
    };
    const second: BlockLineData = {
      blockIndex: 1,
      currentLines: ["p", "NEW", "q"],
      baseLines: ["p", "q"],
    };
    const first = (cur: string[]): BlockLineData => ({
      blockIndex: 0,
      currentLines: cur,
      baseLines: ["a"],
    });

    buildBlockDecorations(
      [
        { blockIndex: 0, startLine: 1, endLine: 1 },
        { blockIndex: 1, startLine: 3, endLine: 5 },
      ],
      res,
      {},
      [first(["a"]), second],
      cache
    );
    expect(cache.misses).toBe(2);

    const decos = buildBlockDecorations(
      [
        { blockIndex: 0, startLine: 1, endLine: 3 },
        { blockIndex: 1, startLine: 5, endLine: 7 },
      ],
      res,
      {},
      [
        first(["a", "t", "y"]),
        { ...second, currentLines: [...second.currentLines] },
      ],
      cache
    );
    expect(cache.misses).toBe(3);
    expect(insertLineNumbers(decos)).toEqual([2, 3, 6]);
  });

  it("misses the cache when only the base lines change", () => {
    const cache = createUnchangedCache();
    const res = { 0: BlockResolutionChoice.CURRENT };
    const range = [{ blockIndex: 0, startLine: 1, endLine: 3 }];
    const currentLines = ["a", "b", "c"];

    const before = buildBlockDecorations(
      range,
      res,
      {},
      [{ blockIndex: 0, currentLines, baseLines: ["a", "c"] }],
      cache
    );
    expect(insertLineNumbers(before)).toEqual([2]);
    expect(cache.misses).toBe(1);

    const after = buildBlockDecorations(
      range,
      res,
      {},
      [
        {
          blockIndex: 0,
          currentLines: [...currentLines],
          baseLines: ["a", "b"],
        },
      ],
      cache
    );
    expect(cache.misses).toBe(2);
    expect(insertLineNumbers(after)).toEqual([3]);
  });

  it("skips LCS above the cap but keeps the unresolved outline", () => {
    const side = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 10;
    const current = lines("c", side);
    current[0] = "shared";
    const base = [...lines("b", side)];
    base[0] = "shared";
    const cache = createUnchangedCache();
    const start = Date.now();
    const decos = buildBlockDecorations(
      [{ blockIndex: 0, startLine: 1, endLine: side }],
      null,
      {},
      [{ blockIndex: 0, currentLines: current, baseLines: base }],
      cache
    );
    expect(Date.now() - start).toBeLessThan(1000);
    expect(decos.some((d) => d.options.blockClassName)).toBe(true);
    expect(insertLineNumbers(decos)).toHaveLength(side - 1);
  });

  it("drops cached entries for blocks that are no longer present", () => {
    const cache = createUnchangedCache();
    const res = {
      0: BlockResolutionChoice.ACCEPT_LOCAL,
      1: BlockResolutionChoice.ACCEPT_LOCAL,
    };
    buildBlockDecorations(
      [
        { blockIndex: 0, startLine: 1, endLine: 1 },
        { blockIndex: 1, startLine: 3, endLine: 4 },
      ],
      res,
      {},
      [
        { blockIndex: 0, currentLines: ["a"], baseLines: ["a"] },
        { blockIndex: 1, currentLines: ["b", "c"], baseLines: ["b"] },
      ],
      cache
    );
    expect(Object.keys(cache.entries)).toEqual(["0", "1"]);

    buildBlockDecorations(
      [{ blockIndex: 0, startLine: 1, endLine: 1 }],
      res,
      {},
      [{ blockIndex: 0, currentLines: ["a"], baseLines: ["a"] }],
      cache
    );
    expect(Object.keys(cache.entries)).toEqual(["0"]);
  });
});

describe("computeUnchangedIndices", () => {
  it("matches by LCS for small inputs", () => {
    expect(
      [...computeUnchangedIndices(["a", "x", "b"], ["a", "b"])].sort(
        (a, b) => a - b
      )
    ).toEqual([0, 2]);
  });

  it("falls back to an order- and multiplicity-preserving subsequence above the cap", () => {
    const side = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 10;
    const cur = lines("c", side);
    const base = lines("b", side);
    cur[3] = base[7];
    cur[4] = base[7];
    cur[5] = base[7];
    expect([...computeUnchangedIndices(cur, base)]).toEqual([3]);

    const reversedBase = lines("r", side);
    const reversedCur = [...reversedBase].reverse();
    expect(computeUnchangedIndices(reversedCur, reversedBase).size).toBe(1);
  });
});
