// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sliceTester } from "@renderer/utils/sliceTester";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";

import reducer, {
  initialState,
  clearCommitDraft,
  clearConflictEditedContent,
  clearFileConflictState,
  clearOptimisticStaging,
  setAllBlockConflictResolutions,
  setBlockConflictResolution,
  setCommitDraft,
  setConflictEditedContent,
  setConflictInitialized,
  setConflictResolution,
  setConflictResolutions,
  setAllBlockConflictResolutionsForFiles,
  setOptimisticStaging,
  setOptimisticStagingBulk,
} from "./submitFlowSlice";
import { loreBranchMerge } from "../actions/loreBranchMerge";
import { loreBranchMergeAbort } from "../actions/loreBranchMergeAbort";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreFileReset } from "../actions/loreFileReset";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";

import type { SliceRepository } from "./repositoriesSlice";

describe("submitFlowSlice", () => {
  const test = sliceTester(reducer);

  // Every external draft clear bumps the repo's epoch (the submit form's
  // reset signal) — expected states of clearing actions carry it.
  const clearedOnce = (repositoryId: string) => ({
    commitDraftClearedEpoch: { [repositoryId]: 1 },
  });

  it("setCommitDraft stores draft for repository", () => {
    test(
      initialState,
      setCommitDraft({
        repositoryId: "repo-1",
        summary: "my commit",
        description: "some details",
      }),
      {
        ...initialState,
        commitDraft: {
          "repo-1": { summary: "my commit", description: "some details" },
        },
      }
    );
  });

  it("loreRevisionCommit.fulfilled clears commitDraft for repository", () => {
    test(
      {
        ...initialState,
        commitDraft: {
          "repo-1": { summary: "pending", description: "" },
          "repo-2": { summary: "other", description: "" },
        },
      },
      loreRevisionCommit.fulfilled(undefined, "req-1", {
        repositoryId: "repo-1",
        repositoryPath: "/path/to/repo",
        message: "pending",
      }),
      {
        ...initialState,
        ...clearedOnce("repo-1"),
        commitDraft: {
          "repo-2": { summary: "other", description: "" },
        },
      }
    );
  });

  it("loreBranchSwitch.fulfilled clears commitDraft for repository", () => {
    test(
      {
        ...initialState,
        commitDraft: {
          "repo-1": { summary: "pending", description: "" },
        },
      },
      loreBranchSwitch.fulfilled(undefined, "req-1", {
        repositoryId: "repo-1",
        repositoryPath: "/path/to/repo",
        branch: "main",
      }),
      { ...initialState, ...clearedOnce("repo-1") }
    );
  });

  it("clearCommitDraft removes draft for repository only", () => {
    test(
      {
        ...initialState,
        commitDraft: {
          "repo-1": { summary: "pending", description: "" },
          "repo-2": { summary: "other", description: "" },
        },
      },
      clearCommitDraft({ repositoryId: "repo-1" }),
      {
        ...initialState,
        ...clearedOnce("repo-1"),
        commitDraft: {
          "repo-2": { summary: "other", description: "" },
        },
      }
    );
  });

  it("setConflictResolution sets resolution for file in repository", () => {
    test(
      initialState,
      setConflictResolution({
        repositoryId: "repo-1",
        filePath: "src/file1.ts",
        resolution: ConflictResolutionSide.OURS,
      }),
      {
        ...initialState,
        // Accepting a whole side bumps the revision so the result editor reloads.
        conflictContentRevision: 1,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
          },
        },
      }
    );
  });

  it("setConflictResolutions sets every file and bumps the revision once", () => {
    test(
      initialState,
      setConflictResolutions({
        repositoryId: "repo-1",
        filePaths: ["a.ts", "b.ts"],
        resolution: ConflictResolutionSide.THEIRS,
      }),
      {
        ...initialState,
        conflictContentRevision: 1,
        conflictResolutions: {
          "repo-1": {
            "a.ts": ConflictResolutionSide.THEIRS,
            "b.ts": ConflictResolutionSide.THEIRS,
          },
        },
      }
    );
  });

  it("setConflictResolutions does not bump the revision when unresolving", () => {
    const next = reducer(
      initialState,
      setConflictResolutions({
        repositoryId: "repo-1",
        filePaths: ["a.ts"],
        resolution: ConflictResolutionSide.INDETERMINATE,
      })
    );
    expect(next.conflictContentRevision).toBe(0);
  });

  it("setAllBlockConflictResolutionsForFiles sets every block of every file", () => {
    const next = reducer(
      initialState,
      setAllBlockConflictResolutionsForFiles({
        repositoryId: "repo-1",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        files: [
          { filePath: "a.ts", totalBlocks: 2 },
          { filePath: "b.ts", totalBlocks: 1 },
        ],
      })
    );
    expect(next.blockConflictResolutions["repo-1"]).toEqual({
      "a.ts": {
        totalBlocks: 2,
        choices: {
          0: BlockResolutionChoice.ACCEPT_CURRENT,
          1: BlockResolutionChoice.ACCEPT_CURRENT,
        },
      },
      "b.ts": {
        totalBlocks: 1,
        choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
      },
    });
  });

  it("loreRevisionCommit.fulfilled clears conflict resolutions for repository", () => {
    const stateWithResolutions = {
      ...initialState,
      conflictResolutions: {
        "repo-1": {
          "src/file1.ts": ConflictResolutionSide.OURS,
        },
        "repo-2": {
          "src/file2.ts": ConflictResolutionSide.THEIRS,
        },
      },
    };

    const action = loreRevisionCommit.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      message: "commit message",
    });

    test(stateWithResolutions, action, {
      ...initialState,
      ...clearedOnce("repo-1"),
      conflictResolutions: {
        "repo-2": {
          "src/file2.ts": ConflictResolutionSide.THEIRS,
        },
      },
    });
  });

  it("loreBranchSwitch.fulfilled clears conflict resolutions for repository", () => {
    const stateWithResolutions = {
      ...initialState,
      conflictResolutions: {
        "repo-1": {
          "src/file1.ts": ConflictResolutionSide.OURS,
        },
      },
    };

    const action = loreBranchSwitch.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      branch: "main",
    });

    test(stateWithResolutions, action, {
      ...initialState,
      ...clearedOnce("repo-1"),
    });
  });

  it("loreBranchMerge.pending clears conflict resolutions for repository", () => {
    const action = loreBranchMerge.pending("req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      branch: "main",
    });

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": { "src/file1.ts": ConflictResolutionSide.OURS },
          "repo-2": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
        blockConflictResolutions: {
          "repo-1": {
            "src/file1.ts": {
              totalBlocks: 1,
              choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
            },
          },
        },
        optimisticStaging: {
          "repo-1": { "src/file1.ts": true },
          "repo-2": { "src/file2.ts": false },
        },
      },
      action,
      {
        ...initialState,
        ...clearedOnce("repo-1"),
        conflictResolutions: {
          "repo-2": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
        optimisticStaging: {
          "repo-2": { "src/file2.ts": false },
        },
      }
    );
  });

  it("loreLoadRepository.fulfilled prunes resolutions for files no longer in conflict", () => {
    const stateWithResolutions = {
      ...initialState,
      conflictResolutions: {
        "repo-1": {
          "src/file1.ts": ConflictResolutionSide.OURS,
          "src/file2.ts": ConflictResolutionSide.THEIRS,
          "src/file3.ts": ConflictResolutionSide.OURS,
          "src/file4.ts": ConflictResolutionSide.THEIRS,
        },
      },
    };

    const payload = {
      id: "repo-1",
      repositoryPath: "/path/to/repo",
      statusRevision: { branch: "main" },
      statusFiles: [
        { path: "src/file1.ts", flagConflict: true },
        { path: "src/file2.ts", flagConflict: false },
        { path: "src/file3.ts", flagConflict: true },
      ],
    } as SliceRepository;

    test(
      stateWithResolutions,
      loreLoadRepository.fulfilled(payload, "req-1", {}),
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
            "src/file3.ts": ConflictResolutionSide.OURS,
          },
        },
      }
    );
  });

  it("loreLoadRepository.fulfilled keeps a current-deleted conflict's resolution (initialized, no backup)", () => {
    // A current-deleted delete/modify conflict has no conflictOriginalContents
    // backup, only the conflictInitialized flag. Its resolution must not be
    // pruned mid-resolution even when status no longer reports it as a conflict.
    const stateWithResolution = {
      ...initialState,
      conflictResolutions: {
        "repo-1": { "src/deleted.ts": ConflictResolutionSide.OURS },
      },
      conflictInitialized: {
        "repo-1": { "src/deleted.ts": true },
      },
    };

    const payload = {
      id: "repo-1",
      repositoryPath: "/path/to/repo",
      statusRevision: { branch: "main" },
      statusFiles: [{ path: "src/deleted.ts", flagConflict: false }],
    } as SliceRepository;

    test(
      stateWithResolution,
      loreLoadRepository.fulfilled(payload, "req-1", {}),
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": { "src/deleted.ts": ConflictResolutionSide.OURS },
        },
        conflictInitialized: {
          "repo-1": { "src/deleted.ts": true },
        },
      }
    );
  });

  it("setOptimisticStaging sets staging state for file", () => {
    test(
      initialState,
      setOptimisticStaging({
        repositoryId: "repo-1",
        filePath: "src/file1.ts",
        isStaged: true,
      }),
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file1.ts": true,
          },
        },
      }
    );
  });

  it("setOptimisticStagingBulk sets multiple files in one action", () => {
    test(
      initialState,
      setOptimisticStagingBulk({
        repositoryId: "repo-1",
        entries: {
          "src/file1.ts": true,
          "src/file2.ts": false,
          "src/file3.ts": true,
        },
      }),
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file1.ts": true,
            "src/file2.ts": false,
            "src/file3.ts": true,
          },
        },
      }
    );
  });

  it("setOptimisticStagingBulk with empty entries is a no-op", () => {
    const before = {
      ...initialState,
      optimisticStaging: {
        "repo-1": { "src/existing.ts": true },
      },
    };

    test(
      before,
      setOptimisticStagingBulk({
        repositoryId: "repo-2",
        entries: {},
      }),
      before
    );
  });

  it("setOptimisticStagingBulk merges with existing entries", () => {
    test(
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/existing.ts": true,
          },
        },
      },
      setOptimisticStagingBulk({
        repositoryId: "repo-1",
        entries: {
          "src/new.ts": false,
        },
      }),
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/existing.ts": true,
            "src/new.ts": false,
          },
        },
      }
    );
  });

  it("loreLoadRepository.fulfilled prunes staging that matches actual state", () => {
    const payload = {
      id: "repo-1",
      repositoryPath: "/path/to/repo",
      statusRevision: { branch: "main" },
      statusFiles: [
        { path: "src/file1.ts", flagStaged: true },
        { path: "src/file2.ts", flagStaged: true },
        { path: "src/file3.ts", flagStaged: false },
      ],
    } as SliceRepository;

    test(
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file1.ts": true,
            "src/file2.ts": false,
            "src/file3.ts": true,
          },
        },
      },
      loreLoadRepository.fulfilled(payload, "req-1", {}),
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file2.ts": false,
            "src/file3.ts": true,
          },
        },
      }
    );
  });

  // A scoped read reports only the paths it was asked about. Treating an absent
  // path as "clean" would clear the user's ticks for the rest of the tree.
  it("loreLoadRepository.fulfilled leaves out-of-scope staging alone on a scoped read", () => {
    const payload = {
      id: "repo-1",
      repositoryPath: "/path/to/repo",
      statusRevision: { branch: "main" },
      statusFiles: [{ path: "src/file1.ts", flagStaged: true }],
    } as SliceRepository;

    test(
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file1.ts": true,
            "src/file2.ts": true,
            "src/file3.ts": false,
          },
        },
      },
      loreLoadRepository.fulfilled(payload, "req-1", {
        statusArgs: { staged: true, checkDirty: true, paths: ["src/file1.ts"] },
      }),
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": {
            "src/file2.ts": true,
            "src/file3.ts": false,
          },
        },
      }
    );
  });

  it("loreLoadRepository.fulfilled keeps out-of-scope conflict resolutions on a scoped read", () => {
    const payload = {
      id: "repo-1",
      repositoryPath: "/path/to/repo",
      statusRevision: { branch: "main" },
      statusFiles: [],
    } as unknown as SliceRepository;

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/in-scope.ts": ConflictResolutionSide.OURS,
            "src/elsewhere.ts": ConflictResolutionSide.THEIRS,
          },
        },
      },
      loreLoadRepository.fulfilled(payload, "req-1", {
        statusArgs: {
          staged: true,
          checkDirty: true,
          paths: ["src/in-scope.ts"],
        },
      }),
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/elsewhere.ts": ConflictResolutionSide.THEIRS,
          },
        },
      }
    );
  });

  it("clearOptimisticStaging clears optimistic staging for repository only", () => {
    test(
      {
        ...initialState,
        optimisticStaging: {
          "repo-1": { "src/file1.ts": true },
          "repo-2": { "src/file2.ts": false },
        },
        conflictResolutions: {
          "repo-1": { "src/file1.ts": ConflictResolutionSide.OURS },
        },
      },
      clearOptimisticStaging({ repositoryId: "repo-1" }),
      {
        ...initialState,
        optimisticStaging: {
          "repo-2": { "src/file2.ts": false },
        },
        conflictResolutions: {
          "repo-1": { "src/file1.ts": ConflictResolutionSide.OURS },
        },
      }
    );
  });

  it("loreFileReset.fulfilled clears conflict state for reset files only", () => {
    const action = loreFileReset.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      paths: ["/path/to/repo/src/file1.ts"],
    });

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
            "src/file2.ts": ConflictResolutionSide.THEIRS,
          },
        },
        blockConflictResolutions: {
          "repo-1": {
            "src/file1.ts": {
              totalBlocks: 1,
              choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
            },
            "src/file2.ts": {
              totalBlocks: 1,
              choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
            },
          },
        },
        conflictOriginalContents: {
          "repo-1": {
            "src/file1.ts": "original content",
            "src/file2.ts": "other content",
          },
        },
        conflictEditedContents: {
          "repo-1": {
            "src/file1.ts": "edited content",
            "src/file2.ts": "other edited",
          },
        },
        optimisticStaging: {
          "repo-1": {
            "src/file1.ts": true,
            "src/file2.ts": false,
          },
        },
      },
      action,
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file2.ts": ConflictResolutionSide.THEIRS,
          },
        },
        blockConflictResolutions: {
          "repo-1": {
            "src/file2.ts": {
              totalBlocks: 1,
              choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
            },
          },
        },
        conflictOriginalContents: {
          "repo-1": {
            "src/file2.ts": "other content",
          },
        },
        conflictEditedContents: {
          "repo-1": {
            "src/file2.ts": "other edited",
          },
        },
        optimisticStaging: {
          "repo-1": {
            "src/file2.ts": false,
          },
        },
      }
    );
  });

  it("loreFileReset.fulfilled clears conflict state for Windows-style paths", () => {
    const action = loreFileReset.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "C:\\path\\to\\repo",
      paths: ["C:\\path\\to\\repo\\src\\file1.ts"],
    });

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
            "src/file2.ts": ConflictResolutionSide.THEIRS,
          },
        },
      },
      action,
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
      }
    );
  });

  // A sibling repo shares the prefix but not the path boundary, so chopping
  // repositoryPath.length characters off it would yield a bogus relative path
  // that silently clears an unrelated entry.
  it("loreFileReset.fulfilled leaves state alone for a path in a sibling repository", () => {
    const action = loreFileReset.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      paths: ["/path/to/repo-other/src/file1.ts"],
    });

    const seeded = {
      ...initialState,
      conflictResolutions: {
        "repo-1": { "src/file1.ts": ConflictResolutionSide.OURS },
      },
    };

    test(seeded, action, seeded);
  });

  it("loreFileReset.fulfilled tolerates a repositoryPath with a trailing slash", () => {
    const action = loreFileReset.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo/",
      paths: ["/path/to/repo/src/file1.ts"],
    });

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
            "src/file2.ts": ConflictResolutionSide.THEIRS,
          },
        },
      },
      action,
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
      }
    );
  });

  it("setConflictInitialized marks a file as initialised (delete/modify conflict)", () => {
    test(
      initialState,
      setConflictInitialized({
        repositoryId: "repo-1",
        filePath: "src/deleted.ts",
      }),
      {
        ...initialState,
        conflictInitialized: {
          "repo-1": { "src/deleted.ts": true },
        },
      }
    );
  });

  it("clearFileConflictState clears the conflictInitialized flag for the file", () => {
    test(
      {
        ...initialState,
        conflictInitialized: {
          "repo-1": { "src/deleted.ts": true, "src/other.ts": true },
        },
      },
      clearFileConflictState({
        repositoryId: "repo-1",
        filePath: "src/deleted.ts",
      }),
      {
        ...initialState,
        conflictInitialized: {
          "repo-1": { "src/other.ts": true },
        },
      }
    );
  });

  it("loreFileReset.fulfilled clears conflictInitialized for reset files only", () => {
    const action = loreFileReset.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
      paths: ["/path/to/repo/src/file1.ts"],
    });

    test(
      {
        ...initialState,
        conflictInitialized: {
          "repo-1": { "src/file1.ts": true, "src/file2.ts": true },
        },
      },
      action,
      {
        ...initialState,
        conflictInitialized: {
          "repo-1": { "src/file2.ts": true },
        },
      }
    );
  });

  it("loreBranchMergeAbort.fulfilled clears both conflict resolutions and optimistic staging", () => {
    const action = loreBranchMergeAbort.fulfilled(undefined, "req-1", {
      repositoryId: "repo-1",
      repositoryPath: "/path/to/repo",
    });

    test(
      {
        ...initialState,
        conflictResolutions: {
          "repo-1": { "src/file1.ts": ConflictResolutionSide.OURS },
          "repo-2": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
        optimisticStaging: {
          "repo-1": { "src/file1.ts": true },
          "repo-2": { "src/file2.ts": false },
        },
      },
      action,
      {
        ...initialState,
        ...clearedOnce("repo-1"),
        conflictResolutions: {
          "repo-2": { "src/file2.ts": ConflictResolutionSide.THEIRS },
        },
        optimisticStaging: {
          "repo-2": { "src/file2.ts": false },
        },
      }
    );
  });

  describe("block conflict resolutions", () => {
    it("setBlockConflictResolution sets choice for a specific block", () => {
      test(
        initialState,
        setBlockConflictResolution({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          blockIndex: 0,
          choice: BlockResolutionChoice.ACCEPT_CURRENT,
          totalBlocks: 2,
        }),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
          },
        }
      );
    });

    it("setBlockConflictResolution overwrites a previous choice", () => {
      const stateWithBlock = {
        ...initialState,
        blockConflictResolutions: {
          "repo-1": {
            "src/file1.ts": {
              totalBlocks: 2,
              choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
            },
          },
        },
      };

      test(
        stateWithBlock,
        setBlockConflictResolution({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          blockIndex: 0,
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: 2,
        }),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        }
      );
    });

    it("setBlockConflictResolution stores independent block choices", () => {
      const stateWithBlock = {
        ...initialState,
        blockConflictResolutions: {
          "repo-1": {
            "src/file1.ts": {
              totalBlocks: 2,
              choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
            },
          },
        },
      };

      test(
        stateWithBlock,
        setBlockConflictResolution({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          blockIndex: 1,
          choice: BlockResolutionChoice.IGNORE,
          totalBlocks: 2,
        }),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: {
                  0: BlockResolutionChoice.ACCEPT_CURRENT,
                  1: BlockResolutionChoice.IGNORE,
                },
              },
            },
          },
        }
      );
    });

    it("setBlockConflictResolution resets file-level resolution to indeterminate", () => {
      const stateWithResolution = {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.MANUAL,
          },
        },
      };

      test(
        stateWithResolution,
        setBlockConflictResolution({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          blockIndex: 0,
          choice: BlockResolutionChoice.ACCEPT_CURRENT,
          totalBlocks: 2,
        }),
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": {},
          },
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
          },
        }
      );
    });

    it("setBlockConflictResolution does not affect other files' resolutions", () => {
      const stateWithResolutions = {
        ...initialState,
        conflictResolutions: {
          "repo-1": {
            "src/file1.ts": ConflictResolutionSide.OURS,
            "src/file2.ts": ConflictResolutionSide.THEIRS,
          },
        },
      };

      test(
        stateWithResolutions,
        setBlockConflictResolution({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          blockIndex: 0,
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: 1,
        }),
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": {
              "src/file2.ts": ConflictResolutionSide.THEIRS,
            },
          },
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        }
      );
    });

    it("loreRevisionCommit.fulfilled clears block resolutions for repository", () => {
      const action = loreRevisionCommit.fulfilled(undefined, "req-1", {
        repositoryId: "repo-1",
        repositoryPath: "/path/to/repo",
        message: "commit",
      });

      test(
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
            "repo-2": {
              "src/file2.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        },
        action,
        {
          ...initialState,
          ...clearedOnce("repo-1"),
          blockConflictResolutions: {
            "repo-2": {
              "src/file2.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        }
      );
    });

    it("loreBranchMergeAbort.fulfilled clears block resolutions", () => {
      const action = loreBranchMergeAbort.fulfilled(undefined, "req-1", {
        repositoryId: "repo-1",
        repositoryPath: "/path/to/repo",
      });

      test(
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
          },
        },
        action,
        { ...initialState, ...clearedOnce("repo-1") }
      );
    });

    it("setAllBlockConflictResolutions sets all blocks to the same choice", () => {
      test(
        initialState,
        setAllBlockConflictResolutions({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          choice: BlockResolutionChoice.ACCEPT_CURRENT,
          totalBlocks: 3,
        }),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 3,
                choices: {
                  0: BlockResolutionChoice.ACCEPT_CURRENT,
                  1: BlockResolutionChoice.ACCEPT_CURRENT,
                  2: BlockResolutionChoice.ACCEPT_CURRENT,
                },
              },
            },
          },
        }
      );
    });

    it("setAllBlockConflictResolutions overwrites previous per-block choices", () => {
      test(
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: {
                  0: BlockResolutionChoice.ACCEPT_CURRENT,
                  1: BlockResolutionChoice.IGNORE,
                },
              },
            },
          },
        },
        setAllBlockConflictResolutions({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: 2,
        }),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 2,
                choices: {
                  0: BlockResolutionChoice.ACCEPT_INCOMING,
                  1: BlockResolutionChoice.ACCEPT_INCOMING,
                },
              },
            },
          },
        }
      );
    });

    it.each([
      [ConflictResolutionSide.MANUAL, ConflictResolutionSide.INDETERMINATE],
      [ConflictResolutionSide.OURS, ConflictResolutionSide.INDETERMINATE],
    ])(
      "editor Accept All turns an existing %s resolution into %s",
      (existing, expected) => {
        const blocks = (choice: BlockResolutionChoice) => ({
          "repo-1": {
            "f.ts": {
              totalBlocks: 1,
              choices: { 0: choice },
            },
          },
        });
        test(
          {
            ...initialState,
            conflictResolutions: { "repo-1": { "f.ts": existing } },
            blockConflictResolutions: blocks(
              BlockResolutionChoice.ACCEPT_CURRENT
            ),
          },
          setAllBlockConflictResolutions({
            repositoryId: "repo-1",
            filePath: "f.ts",
            choice: BlockResolutionChoice.ACCEPT_INCOMING,
            totalBlocks: 1,
            invalidateManualResolution: true,
          }),
          {
            ...initialState,
            conflictResolutions: { "repo-1": { "f.ts": expected } },
            blockConflictResolutions: blocks(
              BlockResolutionChoice.ACCEPT_INCOMING
            ),
          }
        );
      }
    );

    it("editor Accept All keeps MANUAL when only manually edited blocks change", () => {
      test(
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": { "f.ts": ConflictResolutionSide.MANUAL },
          },
          blockConflictResolutions: {
            "repo-1": {
              "f.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
          },
          manuallyEditedBlocks: { "repo-1": { "f.ts": { 0: true } } },
        },
        setAllBlockConflictResolutions({
          repositoryId: "repo-1",
          filePath: "f.ts",
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: 1,
          invalidateManualResolution: true,
        }),
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": { "f.ts": ConflictResolutionSide.MANUAL },
          },
          blockConflictResolutions: {
            "repo-1": {
              "f.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
          manuallyEditedBlocks: { "repo-1": { "f.ts": { 0: true } } },
        }
      );
    });

    it("Accept All without the invalidate flag keeps the existing resolution", () => {
      test(
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": { "f.ts": ConflictResolutionSide.MANUAL },
          },
        },
        setAllBlockConflictResolutions({
          repositoryId: "repo-1",
          filePath: "f.ts",
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: 1,
        }),
        {
          ...initialState,
          conflictResolutions: {
            "repo-1": { "f.ts": ConflictResolutionSide.MANUAL },
          },
          blockConflictResolutions: {
            "repo-1": {
              "f.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        }
      );
    });

    it("loreLoadRepository.fulfilled prunes block resolutions for files no longer in conflict", () => {
      const payload = {
        id: "repo-1",
        repositoryPath: "/path/to/repo",
        statusRevision: { branch: "main" },
        statusFiles: [
          { path: "src/file1.ts", flagConflict: true },
          { path: "src/file2.ts", flagConflict: false },
        ],
      } as SliceRepository;

      test(
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
              "src/file2.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_INCOMING },
              },
            },
          },
        },
        loreLoadRepository.fulfilled(payload, "req-1", {}),
        {
          ...initialState,
          blockConflictResolutions: {
            "repo-1": {
              "src/file1.ts": {
                totalBlocks: 1,
                choices: { 0: BlockResolutionChoice.ACCEPT_CURRENT },
              },
            },
          },
        }
      );
    });
  });

  describe("conflictEditedContents", () => {
    it("setConflictEditedContent stores content for file", () => {
      test(
        initialState,
        setConflictEditedContent({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          content: "edited content",
        }),
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": {
              "src/file1.ts": "edited content",
            },
          },
        }
      );
    });

    it("setConflictEditedContent overwrites existing content", () => {
      test(
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": {
              "src/file1.ts": "old content",
            },
          },
        },
        setConflictEditedContent({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
          content: "new content",
        }),
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": {
              "src/file1.ts": "new content",
            },
          },
        }
      );
    });

    it("clearConflictEditedContent removes entry for file", () => {
      test(
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": {
              "src/file1.ts": "edited content",
              "src/file2.ts": "other content",
            },
          },
        },
        clearConflictEditedContent({
          repositoryId: "repo-1",
          filePath: "src/file1.ts",
        }),
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": {
              "src/file2.ts": "other content",
            },
          },
        }
      );
    });

    it("loreRevisionCommit.fulfilled clears conflictEditedContents for repository", () => {
      test(
        {
          ...initialState,
          conflictEditedContents: {
            "repo-1": { "src/file1.ts": "edited" },
            "repo-2": { "src/file2.ts": "other" },
          },
        },
        loreRevisionCommit.fulfilled(undefined, "req-1", {
          repositoryId: "repo-1",
          repositoryPath: "/path/to/repo",
          message: "commit",
        }),
        {
          ...initialState,
          ...clearedOnce("repo-1"),
          conflictEditedContents: {
            "repo-2": { "src/file2.ts": "other" },
          },
        }
      );
    });
  });
});
