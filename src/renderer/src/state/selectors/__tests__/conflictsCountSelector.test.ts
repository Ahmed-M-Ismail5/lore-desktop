// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";
import { describe, expect, it } from "vitest";

import submitFlowReducer, {
  setAllBlockConflictResolutions,
  setBlockConflictResolution,
  setConflictResolution,
} from "../../slices/submitFlowSlice";
import { lastLoadedRepositoryConflictsCountSelector } from "../lastLoadedRepositoryConflictsCountSelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "../lastLoadedRepositoryStatusFileIndexesSelector";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { RootState } from "@renderer/state/store";

const REPO_PATH = "/repos/conflicts-count";
const REPO_KEY = hashRepositoryPath(REPO_PATH);
const REPO_ID = "repo-conflicts";

const conflictFile = (path: string): LoreRepositoryStatusFileEventData =>
  ({
    path,
    size: 100,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 1,
    flagConflictUnresolved: 1,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as LoreRepositoryStatusFileEventData;

const statusFiles = [conflictFile("a.txt"), conflictFile("b.txt")];

const buildState = (submitFlow: ReturnType<typeof submitFlowReducer>) =>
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
    submitFlow,
  }) as unknown as RootState;

describe("lastLoadedRepositoryConflictsCountSelector", () => {
  it("does not count block choices alone as resolution", () => {
    let flow = submitFlowReducer(undefined, { type: "init" });
    flow = submitFlowReducer(
      flow,
      setAllBlockConflictResolutions({
        repositoryId: REPO_ID,
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    expect(
      lastLoadedRepositoryConflictsCountSelector(buildState(flow))
    ).toEqual({ unresolved: 2, total: 2 });
  });

  it("decrements once a file-level resolution is recorded", () => {
    let flow = submitFlowReducer(undefined, { type: "init" });
    flow = submitFlowReducer(
      flow,
      setConflictResolution({
        repositoryId: REPO_ID,
        filePath: "a.txt",
        resolution: ConflictResolutionSide.MANUAL,
      })
    );
    expect(
      lastLoadedRepositoryConflictsCountSelector(buildState(flow))
    ).toEqual({ unresolved: 1, total: 2 });
  });

  it("keeps the status index stable across partial block choices", () => {
    let flow = submitFlowReducer(undefined, { type: "init" });
    const before = selectLastLoadedRepositoryStatusFileIndexes(
      buildState(flow)
    );
    flow = submitFlowReducer(
      flow,
      setBlockConflictResolution({
        repositoryId: REPO_ID,
        filePath: "a.txt",
        blockIndex: 0,
        choice: BlockResolutionChoice.ACCEPT_BOTH,
        totalBlocks: 2,
      })
    );
    expect(selectLastLoadedRepositoryStatusFileIndexes(buildState(flow))).toBe(
      before
    );
  });
});
