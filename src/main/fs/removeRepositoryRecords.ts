// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { app } from "electron";
import log from "electron-log";

import { removeConflictBackups } from "./conflictBackupDir";
import {
  forgetKnownRepositoriesByNormalizedPath,
  forgetKnownRepositoriesByPath,
} from "./repositoryRegistry";
import { removeRecentProject } from "../database/database";

function bestEffort(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    log.error(`Failed to ${what}:`, error);
  }
}

// For a path the repository has left. Best-effort, like deleteRepository.ts:
// the files already changed. Backups are deleted only when the repository was
// deleted; after an unverified move they stay for recovery.
export function removeRepositoryRecords(
  repositoryPath: string,
  { removeBackups, sourceKey }: { removeBackups: boolean; sourceKey?: string }
): Promise<void> {
  bestEffort("drop the registry rows of a repository that is gone", () =>
    sourceKey === undefined
      ? forgetKnownRepositoriesByPath(repositoryPath)
      : forgetKnownRepositoriesByNormalizedPath(sourceKey)
  );
  bestEffort(
    "drop the recent-projects entry of a repository that is gone",
    () => removeRecentProject(repositoryPath)
  );
  if (!removeBackups) return Promise.resolve();
  return (
    sourceKey === undefined
      ? removeConflictBackups(app.getPath("userData"), repositoryPath)
      : removeConflictBackups(app.getPath("userData"), sourceKey, true)
  ).catch((error: unknown) => {
    log.error(
      "Failed to drop the conflict backups of a repository that is gone:",
      error
    );
  });
}
