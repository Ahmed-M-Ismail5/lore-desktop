// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { app } from "electron";
import log from "electron-log";

import { removeConflictBackups } from "./conflictBackupDir";
import { forgetKnownRepositoriesByPath } from "./repositoryRegistry";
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
  { removeBackups }: { removeBackups: boolean }
): void {
  bestEffort("drop the registry rows of a repository that is gone", () =>
    forgetKnownRepositoriesByPath(repositoryPath)
  );
  bestEffort(
    "drop the recent-projects entry of a repository that is gone",
    () => removeRecentProject(repositoryPath)
  );
  if (!removeBackups) return;
  bestEffort("drop the conflict backups of a repository that is gone", () =>
    removeConflictBackups(app.getPath("userData"), repositoryPath)
  );
}
