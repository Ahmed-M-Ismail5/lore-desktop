// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Pre-apply check #2: a dry-run
// revisionSync counting adds/removes/bytes for the footer summary.
//
// Verified (ref 25250): REVISION_SYNC_FILE already carries `action`
// (ADD/DELETE) and `size` per affected path, dryRun writes nothing to disk,
// and the same call surfaces Lore's own refusal as a thrown error.

import { LoreEventTag, LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { runProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { createCountReporter } from "@renderer/utils/syncProgress";
import { ulid } from "ulid";

import type { LoreRevisionSyncArgs } from "@lore-vcs/sdk/types/args";
import type { LoreRevisionSyncFileEventData } from "@lore-vcs/sdk/types/events";

export interface RepositoryViewDryRunSummary {
  addFileCount: number;
  addByteCount: number;
  removeFileCount: number;
}

export interface RepositoryViewDryRunRequest {
  repositoryPath: string;
  revision: string;
  // Rule lines for the candidate view; empty means Everything.
  viewRules: string[];
  offline?: boolean;
  // Throttled count of changed files found so far, for the dialog's footer.
  onChangesFound?: (count: number) => void;
}

export const loreRepositoryViewDryRun = createAsyncThunk<
  RepositoryViewDryRunSummary,
  RepositoryViewDryRunRequest
>(
  "lore/repositoryViewDryRun",
  async (
    { repositoryPath, revision, viewRules, offline, onChangesFound },
    { signal }
  ) => {
    const summary: RepositoryViewDryRunSummary = {
      addFileCount: 0,
      addByteCount: 0,
      removeFileCount: 0,
    };

    let found = 0;
    const foundReporter = onChangesFound
      ? createCountReporter(
          (delta) => {
            found += delta;
            onChangesFound(found);
          },
          undefined,
          { trailing: true }
        )
      : undefined;

    // The dialog owns this call: it shows the progress and cancels it on
    // close or when a newer check replaces it, so the dock must not. Main runs
    // revisionSync in-process, so the cancel only drops the result.
    const commandId = ulid();
    // Cancelled on abort too: a count published after the dialog moved on
    // would overwrite the newer check's footer.
    const cancelTrailingCount = () => foundReporter?.cancel();
    signal.addEventListener("abort", cancelTrailingCount, { once: true });
    try {
      await runProgressRowCommand({ commandId, ownsRow: true, signal }, () =>
        awaitLoreInvoke<LoreRevisionSyncArgs>({
          resolveOnComplete: true,
          signal,
          args: {
            commandId,
            loreLibCall: "revisionSync",
            repositoryPath,
            loreLibArgs: { revision },
            loreGlobalArgs: { dryRun: true, ...(offline ? { offline } : {}) },
            // Always forwarded, even empty — main treats omitted viewRules as
            // "don't touch the view" vs. [] as "explicitly clear it" (lore.ts).
            // Previewing Everything needs the second, not the first.
            viewRules,
          },
          onEvent: (event) => {
            if (event.tag !== LoreEventTag.REVISION_SYNC_FILE) return;
            const data = event.data as LoreRevisionSyncFileEventData;
            // flagFile excludes directory entries the sync also reports —
            // those have no byte cost and would double-count against the
            // files the dialog is actually telling the user about.
            if (!data.flagFile) return;
            if (data.action === LoreFileAction.ADD) {
              summary.addFileCount += 1;
              summary.addByteCount += data.size;
              foundReporter?.add(1);
            } else if (data.action === LoreFileAction.DELETE) {
              summary.removeFileCount += 1;
              foundReporter?.add(1);
            }
          },
          errorFallback: "Failed to preview the view change",
        })
      );
      foundReporter?.flush();
    } finally {
      foundReporter?.cancel();
      signal.removeEventListener("abort", cancelTrailingCount);
    }

    return summary;
  }
);
