// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { describe, expect, it } from "vitest";

import { selectLastLoadedRepositoryStatusFileIndexes } from "../lastLoadedRepositoryStatusFileIndexesSelector";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { RootState } from "@renderer/state/store";

const REPO_PATH = "/repos/staging-test";
const REPO_KEY = hashRepositoryPath(REPO_PATH);
const REPO_ID = "repo-staging";

const makeStatusFile = (
  path: string,
  flagStaged: number
): LoreRepositoryStatusFileEventData =>
  ({
    path,
    size: 100,
    action: 2,
    type: 1,
    flagStaged,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as LoreRepositoryStatusFileEventData;

const buildState = (
  statusFiles: LoreRepositoryStatusFileEventData[],
  optimisticStaging: Record<string, boolean> = {}
): RootState =>
  ({
    repositories: {
      lastLoadedRepositoryHash: REPO_KEY,
      list: {
        [REPO_KEY]: {
          id: REPO_ID,
          repositoryPath: REPO_PATH,
          statusFiles,
          statusRevision: { revisionLocal: "rev-1" },
        },
      },
    },
    submitFlow: {
      conflictResolutions: {},
      blockConflictResolutions: {},
      optimisticStaging: Object.keys(optimisticStaging).length
        ? { [REPO_ID]: optimisticStaging }
        : {},
    },
  }) as unknown as RootState;

// Reference implementation: the old O(dirs × files) algorithm, used to verify
// the new bottom-up pass produces identical output.
function referenceDirStagingMap(
  statusFiles: LoreRepositoryStatusFileEventData[],
  stagedPathsSet: Set<string>
): Record<string, boolean> {
  const directoryPaths = new Set<string>();
  for (const statusFile of statusFiles) {
    const parts = statusFile.path.split("/");
    if (parts.length > 1) {
      let path = "";
      for (let i = 0; i < parts.length - 1; i++) {
        path = path ? `${path}/${parts[i]}` : parts[i];
        directoryPaths.add(path);
      }
    }
  }

  const result: Record<string, boolean> = Object.create(null);
  for (const dirPath of directoryPaths) {
    const prefix = dirPath + "/";
    const allChildrenStaged = statusFiles.every(
      (s) =>
        s.path === dirPath ||
        !s.path.startsWith(prefix) ||
        stagedPathsSet.has(s.path)
    );
    result[dirPath] = allChildrenStaged;
  }
  return result;
}

describe("directoryStagingMap", () => {
  it("marks directory true when all descendants are staged", () => {
    const files = [
      makeStatusFile("src/a.ts", 1),
      makeStatusFile("src/b.ts", 1),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["src"]).toBe(true);
  });

  it("marks directory false when some descendants are unstaged", () => {
    const files = [
      makeStatusFile("src/a.ts", 1),
      makeStatusFile("src/b.ts", 0),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["src"]).toBe(false);
  });

  it("marks directory false when all descendants are unstaged", () => {
    const files = [
      makeStatusFile("src/a.ts", 0),
      makeStatusFile("src/b.ts", 0),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["src"]).toBe(false);
  });

  it("handles nested directories with mixed staging", () => {
    const files = [
      makeStatusFile("src/components/Button.tsx", 1),
      makeStatusFile("src/components/Input.tsx", 0),
      makeStatusFile("src/utils/helpers.ts", 1),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["src/components"]).toBe(false);
    expect(result?.directoryStagingMap["src/utils"]).toBe(true);
    expect(result?.directoryStagingMap["src"]).toBe(false);
  });

  it("handles deeply nested paths", () => {
    const files = [
      makeStatusFile("a/b/c/d/file1.ts", 1),
      makeStatusFile("a/b/c/d/file2.ts", 1),
      makeStatusFile("a/b/e/file3.ts", 0),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["a/b/c/d"]).toBe(true);
    expect(result?.directoryStagingMap["a/b/c"]).toBe(true);
    expect(result?.directoryStagingMap["a/b/e"]).toBe(false);
    expect(result?.directoryStagingMap["a/b"]).toBe(false);
    expect(result?.directoryStagingMap["a"]).toBe(false);
  });

  it("omits root-level files from directoryStagingMap", () => {
    const files = [makeStatusFile("root.ts", 1), makeStatusFile("src/a.ts", 0)];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    expect(result?.directoryStagingMap["src"]).toBe(false);
    expect("root.ts" in (result?.directoryStagingMap ?? {})).toBe(false);
  });

  it("respects optimistic staging overrides", () => {
    const files = [
      makeStatusFile("src/a.ts", 0),
      makeStatusFile("src/b.ts", 0),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files, { "src/a.ts": true, "src/b.ts": true })
    );
    expect(result?.directoryStagingMap["src"]).toBe(true);
  });

  it("handles a status entry whose path is also a directory key", () => {
    const files = [
      makeStatusFile("src", 0),
      makeStatusFile("src/a.ts", 1),
      makeStatusFile("src/b.ts", 1),
    ];
    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    const actual = result!.directoryStagingMap;
    const stagedSet = result!.stagedPathsSet;
    const expected = referenceDirStagingMap(files, stagedSet);

    // "src" as a directory key reflects only real descendants (a.ts, b.ts),
    // not the "src" entry itself — both implementations must agree.
    expect(actual["src"]).toBe(expected["src"]);
    expect(actual["src"]).toBe(true);
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  });

  it("matches reference implementation on a representative fixture", () => {
    const files = [
      makeStatusFile("src/components/Button.tsx", 1),
      makeStatusFile("src/components/Input.tsx", 0),
      makeStatusFile("src/components/forms/Select.tsx", 1),
      makeStatusFile("src/components/forms/Checkbox.tsx", 1),
      makeStatusFile("src/utils/helpers.ts", 1),
      makeStatusFile("src/utils/format.ts", 0),
      makeStatusFile("lib/core/engine.ts", 1),
      makeStatusFile("lib/core/runtime.ts", 1),
      makeStatusFile("lib/plugins/auth.ts", 0),
      makeStatusFile("docs/readme.md", 1),
      makeStatusFile("root-file.ts", 1),
    ];

    const result = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(files)
    );
    const actual = result!.directoryStagingMap;
    const expected = referenceDirStagingMap(files, result!.stagedPathsSet);

    const allDirs = new Set([...Object.keys(actual), ...Object.keys(expected)]);
    for (const dir of allDirs) {
      expect(actual[dir], `mismatch for "${dir}"`).toBe(expected[dir]);
    }
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  });
});
