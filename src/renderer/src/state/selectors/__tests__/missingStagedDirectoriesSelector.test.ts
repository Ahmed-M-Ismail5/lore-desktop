// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import {
  selectMissingStagedDirectories,
  selectTruncatedStagedDirectories,
} from "../missingStagedDirectoriesSelector";

import type { RootState } from "../../store";

const file = (path: string) => ({ path, type: LoreNodeType.FILE });
const node = (relativePath: string, children?: unknown[]) => ({
  name: relativePath.split("/").pop(),
  relativePath,
  type: children ? "directory" : "file",
  isFetched: !!children,
  children,
});

function makeState(
  paths: string[],
  srcChildren: string[],
  pagination: Record<string, unknown>
) {
  return {
    filesTree: {
      list: {
        rev: [
          node(
            "src",
            srcChildren.map((c) => node(c))
          ),
        ],
      },
      pagination: { rev: pagination },
    },
    repositories: {
      lastLoadedRepositoryHash: "repo",
      list: {
        repo: {
          statusFiles: paths.map(file),
          statusRevision: { revisionLocal: "rev" },
        },
      },
    },
  } as unknown as RootState;
}

const truncated = { src: { loaded: 1, total: 2, isLoadingMore: false } };

describe("selectTruncatedStagedDirectories", () => {
  it("does not page a truncated folder for a deleted entry", () => {
    const state = makeState(["src/a.ts"], ["src/a.ts"], truncated);
    const files = (
      state.repositories as unknown as {
        list: Record<string, { statusFiles: unknown[] }>;
      }
    ).list.repo;
    files.statusFiles = [
      {
        path: "src/gone.ts",
        type: LoreNodeType.FILE,
        action: LoreFileAction.DELETE,
      },
    ];
    expect(selectTruncatedStagedDirectories(state)).toEqual([]);
  });

  it("reports a truncated listed folder missing a changed file", () => {
    const state = makeState(["src/z.ts"], ["src/a.ts"], truncated);
    expect(selectTruncatedStagedDirectories(state)).toEqual(["/src"]);
    expect(selectMissingStagedDirectories(state)).toEqual(["/src"]);
  });

  it("ignores a truncated folder whose changed file is loaded", () => {
    const state = makeState(["src/a.ts"], ["src/a.ts"], truncated);
    expect(selectTruncatedStagedDirectories(state)).toEqual([]);
    expect(selectMissingStagedDirectories(state)).toEqual([]);
  });

  it("ignores a folder that is not truncated", () => {
    const state = makeState(["src/z.ts"], ["src/a.ts"], {});
    expect(selectTruncatedStagedDirectories(state)).toEqual([]);
  });
});
