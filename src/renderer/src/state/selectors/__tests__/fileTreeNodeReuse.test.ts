// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { reuseUnchangedNodes } from "../lastLoadedRepositoryFileTreeSelector";

import type { FsNode } from "@shared/fs";

const file = (relativePath: string, extra: Partial<FsNode> = {}): FsNode =>
  ({
    name: relativePath.split("/").pop(),
    relativePath,
    fullPath: `/repo/${relativePath}`,
    type: "file",
    isFetched: true,
    ...extra,
  }) as FsNode;

const dir = (relativePath: string, children: FsNode[]): FsNode =>
  ({
    name: relativePath,
    relativePath,
    fullPath: `/repo/${relativePath}`,
    type: "directory",
    isFetched: true,
    children,
  }) as FsNode;

const build = (changedName?: string) => [
  dir("a", [file("a/1.ts"), file("a/2.ts", { status: { size: 1 } as never })]),
  dir("b", [
    file("b/1.ts", changedName ? { isStaged: true } : {}),
    file("b/2.ts"),
  ]),
];

describe("reuseUnchangedNodes", () => {
  it("returns the previous array when nothing changed", () => {
    const previous = build();

    expect(reuseUnchangedNodes(previous, build())).toBe(previous);
  });

  it("keeps untouched folders and children when one file changes", () => {
    const previous = build();
    const next = reuseUnchangedNodes(previous, build("b/1.ts"));

    expect(next).not.toBe(previous);
    expect(next[0]).toBe(previous[0]);
    expect(next[1]).not.toBe(previous[1]);
    expect(next[1].children?.[0]).not.toBe(previous[1].children?.[0]);
    expect(next[1].children?.[1]).toBe(previous[1].children?.[1]);
  });

  it("uses the new nodes when there is no previous tree", () => {
    const next = build();

    expect(reuseUnchangedNodes(undefined, next)).toBe(next);
  });
});
