// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice } from "@reduxjs/toolkit";
import { createIsInScope } from "@renderer/utils/createIsInScope";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import { toRepositoryRelativePath } from "@renderer/utils/toRepositoryRelativePaths";
import { ConflictResolutionSide } from "@shared/conflicts";

import { loreBranchMerge } from "../actions/loreBranchMerge";
import { loreBranchMergeAbort } from "../actions/loreBranchMergeAbort";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreFileReset } from "../actions/loreFileReset";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { repositoryStateRemoved } from "../actions/repositoryState";

import type { PayloadAction } from "@reduxjs/toolkit";
import type {
  BlockResolutionChoice,
  BlockResolutions,
} from "@shared/conflicts";

export interface IInitialStateType {
  commitDraft: {
    [repositoryId: string]:
      | { summary: string; description: string }
      | undefined;
  };
  conflictResolutions: {
    [repositoryId: string]:
      | {
          [filePath: string]: ConflictResolutionSide | undefined;
        }
      | undefined;
  };
  blockConflictResolutions: {
    [repositoryId: string]:
      | {
          [filePath: string]:
            | { totalBlocks: number; choices: BlockResolutions }
            | undefined;
        }
      | undefined;
  };
  conflictOriginalContents: {
    [repositoryId: string]:
      | {
          [filePath: string]: string | undefined;
        }
      | undefined;
  };
  // Marks files where initConflictFile finished with nothing to back up
  // (delete/modify conflicts have no markers). Lets the loading gate tell
  // "still initialising" from "initialised, nothing to back up".
  conflictInitialized: {
    [repositoryId: string]:
      | {
          [filePath: string]: true | undefined;
        }
      | undefined;
  };
  optimisticStaging: {
    [repositoryId: string]:
      | {
          [filePath: string]: boolean | undefined;
        }
      | undefined;
  };
  manuallyEditedBlocks: {
    [repositoryId: string]:
      | {
          [filePath: string]: Record<number, true> | undefined;
        }
      | undefined;
  };
  // Stores the latest content saved by Monaco during manual edits.
  // On remount, if an entry exists for a file, it takes precedence
  // over the selector-derived merged result (which only knows about
  // block resolutions, not free-form typing).
  conflictEditedContents: {
    [repositoryId: string]:
      | {
          [filePath: string]: string | undefined;
        }
      | undefined;
  };
  // Byte size of the last write to disk for each conflict result file.
  // Populated from the SAVE_REPOSITORY_FILE IPC response so the renderer
  // does not re-encode the merged content to compute size.
  conflictResultFileSizes: {
    [repositoryId: string]:
      | {
          [filePath: string]: number | undefined;
        }
      | undefined;
  };
  // Bumped every time `setConflictOriginalContent` fires so consumers
  // can detect a genuine external content reload vs. a resolution-only
  // selector recomputation.
  conflictContentRevision: number;
  // Bumped on every external draft clear (commit, branch switch, merge,
  // merge abort, cancel). The submit form watches it to discard pending
  // typing and reset its fields — the clear alone leaves the form populated
  // and the unmount flush would resurrect the just-cleared draft.
  commitDraftClearedEpoch: {
    [repositoryId: string]: number | undefined;
  };
}

export const initialState: IInitialStateType = {
  commitDraft: {},
  conflictResolutions: {},
  blockConflictResolutions: {},
  conflictOriginalContents: {},
  conflictInitialized: {},
  optimisticStaging: {},
  manuallyEditedBlocks: {},
  conflictEditedContents: {},
  conflictResultFileSizes: {},
  conflictContentRevision: 0,
  commitDraftClearedEpoch: {},
};

function clearRepositoryConflictState(
  state: IInitialStateType,
  repositoryId: string
) {
  // Signal the submit form (see commitDraftClearedEpoch) before the delete so
  // its pending typing can't outlive the draft it belongs to.
  state.commitDraftClearedEpoch[repositoryId] =
    (state.commitDraftClearedEpoch[repositoryId] ?? 0) + 1;
  delete state.commitDraft[repositoryId];
  delete state.conflictResolutions[repositoryId];
  delete state.blockConflictResolutions[repositoryId];
  delete state.conflictOriginalContents[repositoryId];
  delete state.conflictInitialized[repositoryId];
  delete state.optimisticStaging[repositoryId];
  delete state.manuallyEditedBlocks[repositoryId];
  delete state.conflictEditedContents[repositoryId];
  delete state.conflictResultFileSizes[repositoryId];
}

const submitFlowSlice = createSlice({
  name: "submitFlow",
  initialState,
  reducers: {
    setCommitDraft: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        summary: string;
        description: string;
      }>
    ) => {
      const { repositoryId, summary, description } = action.payload;
      state.commitDraft[repositoryId] = { summary, description };
    },
    setConflictResolution: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        resolution: ConflictResolutionSide;
      }>
    ) => {
      const { repositoryId, filePath, resolution } = action.payload;

      const repoResolutions = (state.conflictResolutions[repositoryId] ??= {});
      repoResolutions[filePath] = resolution;

      // Bump the revision so the result editor reloads the accepted content
      // immediately (no blocks drive a targeted edit otherwise). Not for
      // INDETERMINATE/MANUAL — those come from edits and would wipe them.
      if (
        resolution === ConflictResolutionSide.OURS ||
        resolution === ConflictResolutionSide.THEIRS
      ) {
        state.conflictContentRevision += 1;
      }
    },
    // One state change for many files, so "resolve all" recomputes the status
    // indexes and the conflicts tree once instead of once per file.
    setConflictResolutions: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePaths: string[];
        resolution: ConflictResolutionSide;
      }>
    ) => {
      const { repositoryId, filePaths, resolution } = action.payload;
      if (filePaths.length === 0) return;

      const repoResolutions = (state.conflictResolutions[repositoryId] ??= {});
      for (const filePath of filePaths) {
        repoResolutions[filePath] = resolution;
      }
      // Same rule as setConflictResolution.
      if (
        resolution === ConflictResolutionSide.OURS ||
        resolution === ConflictResolutionSide.THEIRS
      ) {
        state.conflictContentRevision += 1;
      }
    },
    setConflictOriginalContent: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        content: string;
      }>
    ) => {
      const { repositoryId, filePath, content } = action.payload;
      const repoContents = (state.conflictOriginalContents[repositoryId] ??=
        {});
      repoContents[filePath] = content;
      state.conflictContentRevision += 1;
    },
    setConflictInitialized: (
      state,
      action: PayloadAction<{ repositoryId: string; filePath: string }>
    ) => {
      const { repositoryId, filePath } = action.payload;
      const repoInitialized = (state.conflictInitialized[repositoryId] ??= {});
      repoInitialized[filePath] = true;
    },
    setOptimisticStaging: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        isStaged: boolean;
      }>
    ) => {
      const { repositoryId, filePath, isStaged } = action.payload;

      // Null-proto like the bulk reducer: keys are user-controlled file paths,
      // and whichever action creates the bucket first decides its prototype.
      const repoStaging = (state.optimisticStaging[repositoryId] ??=
        Object.create(null));
      repoStaging[filePath] = isStaged;
    },
    setOptimisticStagingBulk: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        entries: Record<string, boolean>;
      }>
    ) => {
      const { repositoryId, entries } = action.payload;
      const pairs = Object.entries(entries);
      if (!pairs.length) return;
      const repoStaging = (state.optimisticStaging[repositoryId] ??=
        Object.create(null));
      for (const [filePath, value] of pairs) {
        repoStaging[filePath] = value;
      }
    },
    setBlockConflictResolution: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        blockIndex: number;
        choice: BlockResolutionChoice;
        totalBlocks: number;
      }>
    ) => {
      const { repositoryId, filePath, blockIndex, choice, totalBlocks } =
        action.payload;

      const repoBlockResolutions = (state.blockConflictResolutions[
        repositoryId
      ] ??= {});
      const fileResolution = (repoBlockResolutions[filePath] ??= {
        totalBlocks,
        choices: {},
      });

      fileResolution.choices[blockIndex] = choice;
      fileResolution.totalBlocks = totalBlocks;

      // Reset file-level resolution when block choices change after resolving
      const repoResolutions = state.conflictResolutions[repositoryId];
      if (repoResolutions?.[filePath]) {
        delete repoResolutions[filePath];
      }
    },
    setAllBlockConflictResolutions: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        choice: BlockResolutionChoice;
        totalBlocks: number;
        invalidateManualResolution?: boolean;
      }>
    ) => {
      const {
        repositoryId,
        filePath,
        choice,
        totalBlocks,
        invalidateManualResolution,
      } = action.payload;

      const repoBlockResolutions = (state.blockConflictResolutions[
        repositoryId
      ] ??= {});
      const previous = repoBlockResolutions[filePath];
      // Monaco rewrites only blocks that are not manually edited and whose
      // choice changed; if none, no save would restore the resolution.
      const editedBlocks = state.manuallyEditedBlocks[repositoryId]?.[filePath];
      const isNoOp =
        previous?.totalBlocks === totalBlocks &&
        Array.from({ length: totalBlocks }, (_, i) => i).every(
          (i) => editedBlocks?.[i] || previous.choices[i] === choice
        );
      const choices: Record<number, BlockResolutionChoice> = {};
      for (let i = 0; i < totalBlocks; i++) {
        choices[i] = choice;
      }
      repoBlockResolutions[filePath] = { totalBlocks, choices };

      // The replacement content is not saved yet; the middleware records
      // MANUAL again once it is. A whole-file side no longer matches the
      // saved result either, so commit must not resolve from it.
      const repoResolutions = state.conflictResolutions[repositoryId];
      if (
        invalidateManualResolution &&
        !isNoOp &&
        repoResolutions?.[filePath] &&
        repoResolutions[filePath] !== ConflictResolutionSide.INDETERMINATE
      ) {
        repoResolutions[filePath] = ConflictResolutionSide.INDETERMINATE;
      }
    },
    setAllBlockConflictResolutionsForFiles: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        choice: BlockResolutionChoice;
        files: { filePath: string; totalBlocks: number }[];
      }>
    ) => {
      const { repositoryId, choice, files } = action.payload;
      const repoBlockResolutions = (state.blockConflictResolutions[
        repositoryId
      ] ??= {});
      for (const { filePath, totalBlocks } of files) {
        const choices: Record<number, BlockResolutionChoice> = {};
        for (let i = 0; i < totalBlocks; i++) {
          choices[i] = choice;
        }
        repoBlockResolutions[filePath] = { totalBlocks, choices };
      }
    },
    setBlockManuallyEdited: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        blockIndex: number;
      }>
    ) => {
      const { repositoryId, filePath, blockIndex } = action.payload;
      const repoEdits = (state.manuallyEditedBlocks[repositoryId] ??= {});
      const fileEdits = (repoEdits[filePath] ??= {});
      fileEdits[blockIndex] = true;

      // Clear file-level resolution so "Mark as Resolved" re-enables
      const repoResolutions = state.conflictResolutions[repositoryId];
      if (repoResolutions?.[filePath]) {
        delete repoResolutions[filePath];
      }
    },
    clearBlockResolution: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        blockIndex: number;
      }>
    ) => {
      const { repositoryId, filePath, blockIndex } = action.payload;
      const repoBlock = state.blockConflictResolutions[repositoryId];
      if (repoBlock?.[filePath]) {
        delete repoBlock[filePath]!.choices[blockIndex];
      }
      const repoEdits = state.manuallyEditedBlocks[repositoryId];
      if (repoEdits?.[filePath]) {
        delete repoEdits[filePath]![blockIndex];
      }
      if (state.conflictResolutions[repositoryId]?.[filePath]) {
        delete state.conflictResolutions[repositoryId]![filePath];
      }
    },
    clearFileConflictState: (
      state,
      action: PayloadAction<{ repositoryId: string; filePath: string }>
    ) => {
      const { repositoryId, filePath } = action.payload;
      delete state.conflictResolutions[repositoryId]?.[filePath];
      delete state.blockConflictResolutions[repositoryId]?.[filePath];
      delete state.conflictOriginalContents[repositoryId]?.[filePath];
      delete state.conflictInitialized[repositoryId]?.[filePath];
      delete state.manuallyEditedBlocks[repositoryId]?.[filePath];
      delete state.conflictEditedContents[repositoryId]?.[filePath];
      delete state.conflictResultFileSizes[repositoryId]?.[filePath];
    },
    clearOptimisticStaging: (
      state,
      action: PayloadAction<{ repositoryId: string }>
    ) => {
      delete state.optimisticStaging[action.payload.repositoryId];
    },
    clearCommitDraft: (
      state,
      action: PayloadAction<{ repositoryId: string }>
    ) => {
      const { repositoryId } = action.payload;
      // Bump only when a draft existed: the form dispatches this on every
      // blank-fields event, and each bump re-renders its epoch subscriber.
      // Invariant for external callers: typing still pending in the form's
      // debounce has no draft entry yet, so a bare dispatch would NOT reset
      // the form — discard or flush the pending draft first.
      if (state.commitDraft[repositoryId] !== undefined) {
        state.commitDraftClearedEpoch[repositoryId] =
          (state.commitDraftClearedEpoch[repositoryId] ?? 0) + 1;
      }
      delete state.commitDraft[repositoryId];
    },
    setConflictEditedContent: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        content: string;
      }>
    ) => {
      const { repositoryId, filePath, content } = action.payload;
      (state.conflictEditedContents[repositoryId] ??= {})[filePath] = content;
    },
    clearConflictEditedContent: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
      }>
    ) => {
      delete state.conflictEditedContents[action.payload.repositoryId]?.[
        action.payload.filePath
      ];
    },
    setConflictResultFileSize: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        filePath: string;
        size: number;
      }>
    ) => {
      const { repositoryId, filePath, size } = action.payload;
      (state.conflictResultFileSizes[repositoryId] ??= {})[filePath] = size;
    },
  },
  extraReducers(builder) {
    builder.addCase(repositoryStateRemoved, (state, action) => {
      const { repositoryId } = action.payload;
      delete state.commitDraft[repositoryId];
      delete state.conflictResolutions[repositoryId];
      delete state.blockConflictResolutions[repositoryId];
      delete state.conflictOriginalContents[repositoryId];
      delete state.conflictInitialized[repositoryId];
      delete state.optimisticStaging[repositoryId];
      delete state.manuallyEditedBlocks[repositoryId];
      delete state.conflictEditedContents[repositoryId];
      delete state.conflictResultFileSizes[repositoryId];
      delete state.commitDraftClearedEpoch[repositoryId];
    });
    builder.addMatcher(loreRevisionCommit.fulfilled.match, (state, action) => {
      clearRepositoryConflictState(state, action.meta.arg.repositoryId);
    });

    builder.addMatcher(loreBranchSwitch.fulfilled.match, (state, action) => {
      clearRepositoryConflictState(state, action.meta.arg.repositoryId);
    });

    builder.addMatcher(loreBranchMerge.pending.match, (state, action) => {
      clearRepositoryConflictState(state, action.meta.arg.repositoryId);
    });

    builder.addMatcher(
      loreBranchMergeAbort.fulfilled.match,
      (state, action) => {
        clearRepositoryConflictState(state, action.meta.arg.repositoryId);
      }
    );

    builder.addMatcher(loreFileReset.fulfilled.match, (state, action) => {
      const { repositoryId, repositoryPath, paths } = action.meta.arg;
      const optimisticStaging = state.optimisticStaging[repositoryId];

      for (const fullPath of paths) {
        const relativePath = toRepositoryRelativePath(repositoryPath, fullPath);
        if (optimisticStaging) {
          delete optimisticStaging[relativePath];
        }
        delete state.conflictResolutions[repositoryId]?.[relativePath];
        delete state.blockConflictResolutions[repositoryId]?.[relativePath];
        delete state.conflictOriginalContents[repositoryId]?.[relativePath];
        delete state.conflictInitialized[repositoryId]?.[relativePath];
        delete state.manuallyEditedBlocks[repositoryId]?.[relativePath];
        delete state.conflictEditedContents[repositoryId]?.[relativePath];
        delete state.conflictResultFileSizes[repositoryId]?.[relativePath];
      }
    });

    builder.addMatcher(
      loreLoadRepository.fulfilled.match,
      (state, action: ReturnType<typeof loreLoadRepository.fulfilled>) => {
        const repositoryId = action.payload.id;
        const resolutions = state.conflictResolutions[repositoryId];
        const blockResolutions = state.blockConflictResolutions[repositoryId];
        const originalContents = state.conflictOriginalContents[repositoryId];
        const initialized = state.conflictInitialized[repositoryId];
        const manualEdits = state.manuallyEditedBlocks[repositoryId];
        const editedContents = state.conflictEditedContents[repositoryId];
        const resultFileSizes = state.conflictResultFileSizes[repositoryId];

        if (
          resolutions ||
          blockResolutions ||
          originalContents ||
          initialized ||
          manualEdits ||
          editedContents ||
          resultFileSizes
        ) {
          const conflictFilePaths = getStatusFilesSummary(
            action.payload.statusFiles
          ).conflictPaths;

          // A path-scoped read only reports the paths it was asked about, so an
          // absent entry means "not covered", not "no longer in conflict".
          // Pruning on it would drop resolutions for the rest of the tree.
          const scopePaths = action.meta.arg.statusArgs?.paths;
          const isCovered = scopePaths?.length
            ? createIsInScope(scopePaths)
            : () => true;

          // Files under active resolution shouldn't be pruned on flagConflict
          // (we overwrote the on-disk markers, so Lore may no longer report
          // them as conflicting). A markered conflict has a temp backup; a
          // current-deleted conflict has only the initialised flag.
          const hasOriginal = (filePath: string) =>
            originalContents?.[filePath] !== undefined ||
            initialized?.[filePath] !== undefined;

          if (resolutions) {
            for (const filePath in resolutions) {
              if (
                isCovered(filePath) &&
                !conflictFilePaths[filePath] &&
                !hasOriginal(filePath)
              ) {
                delete resolutions[filePath];
              }
            }
          }

          if (blockResolutions) {
            for (const filePath in blockResolutions) {
              if (
                isCovered(filePath) &&
                !conflictFilePaths[filePath] &&
                !hasOriginal(filePath)
              ) {
                delete blockResolutions[filePath];
              }
            }
          }

          if (manualEdits) {
            for (const filePath in manualEdits) {
              if (
                isCovered(filePath) &&
                !conflictFilePaths[filePath] &&
                !hasOriginal(filePath)
              ) {
                delete manualEdits[filePath];
              }
            }
          }

          if (editedContents) {
            for (const filePath in editedContents) {
              if (
                isCovered(filePath) &&
                !conflictFilePaths[filePath] &&
                !hasOriginal(filePath)
              ) {
                delete editedContents[filePath];
              }
            }
          }

          if (resultFileSizes) {
            for (const filePath in resultFileSizes) {
              if (
                isCovered(filePath) &&
                !conflictFilePaths[filePath] &&
                !hasOriginal(filePath)
              ) {
                delete resultFileSizes[filePath];
              }
            }
          }

          // conflictOriginalContents / conflictInitialized are only cleared on
          // commit/abort/switch — not by status refreshes.
        }

        const optimisticStaging = state.optimisticStaging[repositoryId];
        if (optimisticStaging) {
          const statusByPath = getStatusFilesSummary(
            action.payload.statusFiles
          ).byPath;
          // Same scoping caveat as above: an uncovered path is unknown, not
          // clean, so pruning it would clear the user's staging ticks.
          const scopedPaths = action.meta.arg.statusArgs?.paths;
          const coversPath = scopedPaths?.length
            ? createIsInScope(scopedPaths)
            : () => true;

          for (const filePath in optimisticStaging) {
            if (!coversPath(filePath)) continue;
            const actualStaged = statusByPath[filePath]?.flagStaged;
            const optimisticStaged = optimisticStaging[filePath];

            if (
              actualStaged === undefined ||
              actualStaged === optimisticStaged
            ) {
              delete optimisticStaging[filePath];
            }
          }
        }
      }
    );
  },
});

export const {
  setCommitDraft,
  clearCommitDraft,
  setConflictResolution,
  setConflictResolutions,
  setAllBlockConflictResolutionsForFiles,
  setConflictOriginalContent,
  setConflictInitialized,
  setConflictEditedContent,
  clearConflictEditedContent,
  setConflictResultFileSize,
  setBlockConflictResolution,
  setAllBlockConflictResolutions,
  setBlockManuallyEdited,
  clearBlockResolution,
  clearFileConflictState,
  setOptimisticStaging,
  setOptimisticStagingBulk,
  clearOptimisticStaging,
} = submitFlowSlice.actions;

export default submitFlowSlice.reducer;
