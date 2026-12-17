// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { decodeWithBom } from "@renderer/utils/decodeWithBom";
import { parseConflictMarkers } from "@renderer/utils/parseConflictMarkers";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";

import {
  acceptPendingWrite,
  retryFailedWrite,
  enqueueFileWrite,
  hasEditorDiverged,
  invalidateFileWrites,
  supersedeFileWrites,
  isEditorDirty,
  setEditorDirty,
  hasUnsavedWrite,
} from "./conflictFileWriteQueue";
import { conflictFileSaveFailedAlert } from "../conflictFileSaveFailedAlert";
import { fileTreeSelectedPathSelector } from "../selectors/fileTreeSelectedPathSelector";
import {
  MINE_SUFFIX,
  THEIRS_SUFFIX,
} from "../selectors/lastLoadedRepositoryFileTreeSelector";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { manuallyEditedBlocksSelector } from "../selectors/manuallyEditedBlocksSelector";
import { selectedFileConflictMergedResultSelector } from "../selectors/selectedFileConflictMergedResultSelector";
import {
  clearConflictEditedContent,
  setAllBlockConflictResolutions,
  setAllBlockConflictResolutionsForFiles,
  setBlockConflictResolution,
  setConflictResolution,
  setConflictResolutions,
  setConflictResultFileSize,
} from "../slices/submitFlowSlice";

import type { AppDispatch, RootState } from "../store";

// Set while the side handlers sync block state, so that sync does not
// invalidate the side write's own retry; they invalidate older saves first.
let syncingSide = false;

function syncBlocks(dispatch: () => void) {
  syncingSide = true;
  try {
    dispatch();
  } finally {
    syncingSide = false;
  }
}

const blockChoiceFor = (resolution: ConflictResolutionSide) =>
  resolution === ConflictResolutionSide.OURS
    ? BlockResolutionChoice.ACCEPT_CURRENT
    : BlockResolutionChoice.ACCEPT_INCOMING;

// Writes the chosen side of one text conflict to disk. Returns the file's
// conflict block count when its block-level state should follow, else null.
function writeResolvedSide(
  storeApi: MiddlewareAPI<AppDispatch, RootState>,
  repositoryId: string,
  filePath: string,
  resolution: ConflictResolutionSide
): number | null {
  // MANUAL is resolved at block level — its content is already on disk.
  if (
    resolution === ConflictResolutionSide.INDETERMINATE ||
    resolution === ConflictResolutionSide.MANUAL
  ) {
    return null;
  }

  const state = storeApi.getState();
  const repository = lastLoadedRepositorySelector(state);
  if (!repository) return null;

  const hashId = repository.statusRevision.revisionLocal;
  const filesBucket = state.filesTree.files[hashId];
  if (!filesBucket) return null;

  // Binary conflicts resolve from lore's mine/theirs revisions at commit;
  // writing the working file via the text path here would corrupt the binary.
  if (filesBucket[`/${filePath}`]?.file.isBinary) return null;

  const suffix =
    resolution === ConflictResolutionSide.OURS ? MINE_SUFFIX : THEIRS_SUFFIX;
  const contentFile = filesBucket[`/${filePath}${suffix}`];
  // A side over the preview limit loads as binary with empty content;
  // writing it would empty the working file. Commit resolves it from
  // lore's revision instead.
  if (!contentFile || contentFile.file.isBinary) return null;

  const content = decodeWithBom(contentFile.file.content);

  // On success, record the written byte size so the result file
  // size can be read from state without re-encoding.
  const { repositoryPath } = repository;
  // The saved draft snapshot would otherwise win over the chosen side on reload.
  storeApi.dispatch(clearConflictEditedContent({ repositoryId, filePath }));
  // Replays the captured content and path so a repository switch before
  // resume is rejected by the main-process guard.
  const submit = (): void => {
    enqueueFileWrite(
      repositoryId,
      filePath,
      () => window.api.saveRepositoryFile(filePath, content, repositoryPath),
      undefined,
      submit
    )
      .then((saved) => {
        if (!saved) return;
        // The superseded draft can no longer clear its own flag; a newer
        // edit would have made this write non-current.
        if (saved.wroteCurrentContent) {
          setEditorDirty(repositoryId, filePath, false);
        }
        storeApi.dispatch(
          setConflictResultFileSize({
            repositoryId,
            filePath,
            size: saved.size,
          })
        );
      })
      .catch(() => {
        storeApi.dispatch(conflictFileSaveFailedAlert(filePath));
      });
  };
  submit();

  // Prefer conflictOriginalContents (the content before any edits) for
  // accurate block counting, falling back to the current file in filesTree.
  const originalContent =
    state.submitFlow.conflictOriginalContents?.[repositoryId]?.[filePath];
  const mainFile = filesBucket[`/${filePath}`];
  const mainContent =
    originalContent ?? (mainFile ? decodeWithBom(mainFile.file.content) : null);
  if (!mainContent) return null;

  const totalBlocks = parseConflictMarkers(mainContent).length;
  return totalBlocks > 0 ? totalBlocks : null;
}

// Block choices only count as a resolution once the merged content is on disk;
// MANUAL makes the commit thunk send the file to lore for resolution.
export function markResolvedIfAllBlocksChosen(
  storeApi: Pick<
    MiddlewareAPI<AppDispatch, RootState>,
    "dispatch" | "getState"
  >,
  repositoryId: string,
  filePath: string
) {
  const { submitFlow } = storeApi.getState();
  const blocks = submitFlow.blockConflictResolutions[repositoryId]?.[filePath];
  if (
    !blocks ||
    blocks.totalBlocks === 0 ||
    Object.keys(blocks.choices).length < blocks.totalBlocks
  ) {
    return;
  }
  // OURS/THEIRS are resolved by their own lore commands; keep them.
  const existing = submitFlow.conflictResolutions[repositoryId]?.[filePath];
  if (existing && existing !== ConflictResolutionSide.INDETERMINATE) return;
  storeApi.dispatch(
    setConflictResolution({
      repositoryId,
      filePath,
      resolution: ConflictResolutionSide.MANUAL,
    })
  );
}

interface ChoicesSnapshot {
  repositoryId: string;
  filePath: string;
  signature: string;
}

function snapshotBlockChoices(
  state: RootState,
  action: { type: string; payload: unknown }
): Record<string, ChoicesSnapshot> {
  const result: Record<string, ChoicesSnapshot> = Object.create(null);
  let repositoryId: string;
  let filePaths: string[];
  if (setAllBlockConflictResolutionsForFiles.match(action)) {
    repositoryId = action.payload.repositoryId;
    filePaths = action.payload.files.map((file) => file.filePath);
  } else if (
    setBlockConflictResolution.match(action) ||
    setAllBlockConflictResolutions.match(action)
  ) {
    repositoryId = action.payload.repositoryId;
    filePaths = [action.payload.filePath];
  } else {
    return result;
  }
  const bulk = !setBlockConflictResolution.match(action);
  for (const filePath of filePaths) {
    const entry =
      state.submitFlow.blockConflictResolutions[repositoryId]?.[filePath];
    // Monaco leaves manually edited blocks untouched, so their choices don't
    // change what a bulk action writes; mirror the reducer's no-op check.
    const edited = bulk
      ? state.submitFlow.manuallyEditedBlocks[repositoryId]?.[filePath]
      : undefined;
    // A missing pre-action entry equals empty choices; totalBlocks alone
    // doesn't change what Monaco writes.
    const effective = bulk
      ? Object.fromEntries(
          Object.entries(entry?.choices ?? {}).filter(
            ([i]) => !edited?.[Number(i)]
          )
        )
      : (entry ?? null);
    result[filePath] = {
      repositoryId,
      filePath,
      signature: JSON.stringify(effective),
    };
  }
  return result;
}

const isSideResolution = (resolution: ConflictResolutionSide) =>
  resolution === ConflictResolutionSide.OURS ||
  resolution === ConflictResolutionSide.THEIRS;

export const conflictFileWriteMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  return (next) => (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    const choicesBefore = snapshotBlockChoices(storeApi.getState(), action);
    next(unknownAction);

    // Handle file-level resolution (OURS/THEIRS): write mine/theirs content to disk
    // and sync block-level state so the editor result panel updates.
    if (setConflictResolution.match(action)) {
      const { filePath, repositoryId, resolution } = action.payload;
      invalidateFileWrites(repositoryId, filePath, {
        contentUnchanged: resolution === ConflictResolutionSide.INDETERMINATE,
      });
      if (isSideResolution(resolution))
        supersedeFileWrites(repositoryId, filePath);
      const totalBlocks = writeResolvedSide(
        storeApi,
        repositoryId,
        filePath,
        resolution
      );
      if (totalBlocks) {
        syncBlocks(() =>
          storeApi.dispatch(
            setAllBlockConflictResolutions({
              repositoryId,
              filePath,
              choice: blockChoiceFor(resolution),
              totalBlocks,
            })
          )
        );
      }
      return;
    }

    // Same per-file disk writes; the block-level state lands in one dispatch.
    if (setConflictResolutions.match(action)) {
      const { filePaths, repositoryId, resolution } = action.payload;
      for (const filePath of filePaths) {
        invalidateFileWrites(repositoryId, filePath, {
          contentUnchanged: resolution === ConflictResolutionSide.INDETERMINATE,
        });
        if (isSideResolution(resolution))
          supersedeFileWrites(repositoryId, filePath);
      }
      const files: { filePath: string; totalBlocks: number }[] = [];
      for (const filePath of filePaths) {
        const totalBlocks = writeResolvedSide(
          storeApi,
          repositoryId,
          filePath,
          resolution
        );
        if (totalBlocks) files.push({ filePath, totalBlocks });
      }
      if (files.length > 0) {
        syncBlocks(() =>
          storeApi.dispatch(
            setAllBlockConflictResolutionsForFiles({
              repositoryId,
              choice: blockChoiceFor(resolution),
              files,
            })
          )
        );
      }
      return;
    }

    if (
      !setBlockConflictResolution.match(action) &&
      !setAllBlockConflictResolutions.match(action) &&
      !setAllBlockConflictResolutionsForFiles.match(action)
    ) {
      return;
    }

    const state = storeApi.getState();
    let filePath: string;

    // Older in-flight saves predate this choice and must not finalize it,
    // even when Monaco (not this middleware) writes the new content. Unchanged
    // choices schedule no replacement save, so the pending one must stay valid.
    const choicesAfter = snapshotBlockChoices(storeApi.getState(), action);
    for (const key of Object.keys(choicesAfter)) {
      if (syncingSide) break;
      if (choicesAfter[key].signature === choicesBefore[key]?.signature) {
        continue;
      }
      invalidateFileWrites(
        choicesAfter[key].repositoryId,
        choicesAfter[key].filePath
      );
    }

    // Guard: for bulk resolves, non-current files are already written to disk
    // by the file-level handlers above. Skip to avoid writing the current
    // file's merged content to a different file's path.
    if (setAllBlockConflictResolutionsForFiles.match(action)) {
      const selectedPath = fileTreeSelectedPathSelector(state);
      const selected = action.payload.files.find(
        (file) => `/${file.filePath}` === selectedPath
      );
      if (!selected) return;
      filePath = selected.filePath;
    } else {
      filePath = action.payload.filePath;
      if (setAllBlockConflictResolutions.match(action)) {
        const selectedPath = fileTreeSelectedPathSelector(state);
        if (selectedPath !== `/${filePath}`) return;
      }
    }

    const loadedForGuard =
      state.repositories.list[state.repositories.lastLoadedRepositoryHash];
    const guardRepoId = loadedForGuard?.id;

    const manualEdits = manuallyEditedBlocksSelector(state);
    const manualCount = Object.keys(manualEdits).length;
    const totalBlocks = guardRepoId
      ? state.submitFlow.blockConflictResolutions[guardRepoId]?.[filePath]
          ?.totalBlocks
      : undefined;

    // Every block is already edited and saved, so Accept All changes no text
    // and Monaco schedules no save; finalize against the saved result.
    // Also covers a mix of manual and already-chosen blocks: when the
    // non-manual choices are unchanged, no text changes either.
    const bulkTextUnchanged =
      !setBlockConflictResolution.match(action) &&
      (manualCount > 0 ||
        (guardRepoId !== undefined &&
          hasEditorDiverged(guardRepoId, filePath))) &&
      choicesBefore[filePath] !== undefined &&
      choicesBefore[filePath].signature === choicesAfter[filePath]?.signature;
    if (
      guardRepoId &&
      totalBlocks &&
      (manualCount >= totalBlocks || bulkTextUnchanged) &&
      !isEditorDirty(guardRepoId, filePath) &&
      !hasUnsavedWrite(guardRepoId, filePath)
    ) {
      markResolvedIfAllBlocksChosen(storeApi, guardRepoId, filePath);
      return;
    }
    if (
      guardRepoId &&
      totalBlocks &&
      (manualCount >= totalBlocks || bulkTextUnchanged) &&
      hasUnsavedWrite(guardRepoId, filePath)
    ) {
      // Typed text leaves the editor dirty until it reaches disk; the retained
      // write carries the current content, so retry it or record acceptance
      // for it. The queue's content-version check decides whether it finalizes.
      if (!retryFailedWrite(guardRepoId, filePath)) {
        acceptPendingWrite(guardRepoId, filePath);
      }
    }

    // Monaco owns writes and finalization once the user edited the result:
    // the selector cannot rebuild those edits, saved or not.
    if (guardRepoId && hasEditorDiverged(guardRepoId, filePath)) return;

    // Monaco handles all disk writes when any block was manually edited; the
    // selector content would omit those edits.
    if (manualCount > 0) return;

    const mergedResult = selectedFileConflictMergedResultSelector(state);

    if (mergedResult) {
      const loadedRepo =
        state.repositories.list[state.repositories.lastLoadedRepositoryHash];
      const repositoryId = loadedRepo?.id;

      // The middleware is writing selector-derived content to disk,
      // so any previously cached manual edits are now stale.
      if (repositoryId) {
        storeApi.dispatch(
          clearConflictEditedContent({ repositoryId, filePath })
        );
      }

      // On success, record the written byte size so the result file
      // size can be read from state without re-encoding.
      const repositoryPath = loadedRepo?.repositoryPath;
      const save = (mayFinalize = true) =>
        enqueueFileWrite(
          repositoryId ?? "",
          filePath,
          () =>
            window.api.saveRepositoryFile(
              filePath,
              mergedResult.diskContent,
              repositoryPath
            ),
          undefined,
          save
        )
          .then((saved) => {
            if (!saved) return;
            if (!repositoryId) return;
            const { size, isLatest, acceptedWhilePending } = saved;
            storeApi.dispatch(
              setConflictResultFileSize({ repositoryId, filePath, size })
            );
            // An older write holds partial content; only the latest save
            // reflects the current choices.
            if (
              ((isLatest && mayFinalize) || acceptedWhilePending) &&
              !isEditorDirty(repositoryId, filePath)
            ) {
              markResolvedIfAllBlocksChosen(storeApi, repositoryId, filePath);
            }
          })
          .catch(() => {
            storeApi.dispatch(conflictFileSaveFailedAlert(filePath));
          });
      void save();
    }
  };
};
