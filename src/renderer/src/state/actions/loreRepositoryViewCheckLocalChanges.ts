// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Pre-apply check #1: scan every folder
// the new view would drop and warn about changes inside before Apply.
//
// Lore's own refusal (ref 25250) only catches a *modified tracked* file in a
// dropped folder; a *new untracked* file is silently orphaned on disk. This
// scan is the only guard for that second case.

import { LoreEventTag, LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { toRepositoryFullPath } from "@renderer/utils/toRepositoryRelativePaths";
import { ulid } from "ulid";

import { loreRepositoryExceedsScanGate } from "./loreRepositoryExceedsScanGate";
import { logScanStart } from "./loreRepositoryScan";

import type { RootState } from "../store";
import type { LoreRepositoryStatusArgs } from "@lore-vcs/sdk/types/args";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

export interface RepositoryViewLocalChange {
  path: string;
  action: LoreFileAction;
}

export interface RepositoryViewCheckLocalChangesResult {
  changes: RepositoryViewLocalChange[];
  // The whole repository was too large to scan, so changes is not a verdict.
  tooLargeToCheck: boolean;
}

export interface RepositoryViewCheckLocalChangesRequest {
  repositoryPath: string;
  repositoryId: string;
  // Repo-relative folder paths the new view would drop. Empty + scanEverything
  // means "scan the whole repository" (used when the new view starts from a
  // root `**` exclude, where "dropped folders" isn't a short, enumerable list).
  droppedFolders: string[];
  scanEverything?: boolean;
}

export const loreRepositoryViewCheckLocalChanges = createAsyncThunk<
  RepositoryViewCheckLocalChangesResult,
  RepositoryViewCheckLocalChangesRequest,
  { state: RootState }
>(
  "lore/repositoryViewCheckLocalChanges",
  async (
    { repositoryPath, repositoryId, droppedFolders, scanEverything },
    { dispatch, signal }
  ) => {
    if (droppedFolders.length === 0 && !scanEverything) {
      return { changes: [], tooLargeToCheck: false };
    }
    // The SDK expects absolute paths (loreRepositoryScan.ts,
    // filesTreeLoadFile.ts) — a relative string resolves against the
    // process's own cwd and fails with "invalid path". toRepositoryFullPath
    // also normalizes a Windows repositoryPath's backslashes.
    const paths = scanEverything
      ? undefined
      : droppedFolders.map((folder) =>
          toRepositoryFullPath(repositoryPath, folder)
        );
    // Gated on the same paths the scan walks: one dropped folder can hold
    // most of the repository.
    const tooLarge = await dispatch(
      loreRepositoryExceedsScanGate({ repositoryPath, repositoryId, paths })
    ).unwrap();
    if (tooLarge) return { changes: [], tooLargeToCheck: true };

    const changes: RepositoryViewLocalChange[] = [];

    const commandId = ulid();
    logScanStart(commandId, "view-apply-check");
    await awaitLoreInvoke<LoreRepositoryStatusArgs>({
      // The modal aborts a check that a newer rules change replaced.
      signal,
      resolveOnComplete: true,
      args: {
        commandId,
        loreLibCall: "repositoryStatus",
        repositoryPath,
        loreGlobalArgs: { local: true },
        loreLibArgs: paths ? { scan: true, paths } : { scan: true },
      },
      onEvent: (event) => {
        if (event.tag !== LoreEventTag.REPOSITORY_STATUS_FILE) return;
        const data = event.data as LoreRepositoryStatusFileEventData;
        const hasLocalChange =
          Boolean(data.flagDirty) || data.action !== LoreFileAction.KEEP;
        if (hasLocalChange) {
          changes.push({ path: String(data.path), action: data.action });
        }
      },
      errorFallback: "Failed to check for local changes in dropped folders",
    });

    return { changes, tooLargeToCheck: false };
  }
);
