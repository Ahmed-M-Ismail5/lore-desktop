// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import path from "path";

import { app } from "electron";
import log from "electron-log";

import { migrateConflictBackups } from "./conflictBackupDir";
import {
  prepareAdmissionAsync,
  forgetKnownRepositoriesByNormalizedPath,
  forgetKnownRepositoriesByPath,
} from "./repositoryRegistry";
import {
  addRecentProject,
  migrateReduxStateScope,
  removeRecentProject,
} from "../database/database";

function bestEffort(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    log.error(`Moved the repository but failed to ${what}:`, error);
  }
}

// Best-effort, like deleteRepository.ts: the move already succeeded. Without
// it the target needs the admission dialog again and Open Recent loses it.
// Preparing does the cancellable filesystem reads and writes nothing; the
// caller commits only once the destination is validated, so a timeout never
// leaves an unverified target registered.
export async function prepareMovedRepository(
  sourcePath: string,
  targetPath: string,
  signal?: AbortSignal,
  sourceKey?: string
): Promise<() => Promise<void>> {
  let commitAdmission: (() => string | null) | null = null;
  try {
    commitAdmission = await prepareAdmissionAsync(
      targetPath,
      "confirmed",
      signal
    );
  } catch (error) {
    signal?.throwIfAborted();
    log.error(
      "Moved the repository but failed to admit the move target:",
      error
    );
  }
  signal?.throwIfAborted();
  return () => {
    if (commitAdmission) {
      bestEffort("admit the move target", commitAdmission);
    }
    bestEffort("drop the move source's registry rows", () =>
      sourceKey === undefined
        ? forgetKnownRepositoriesByPath(sourcePath)
        : forgetKnownRepositoriesByNormalizedPath(sourceKey)
    );
    bestEffort("migrate the recent-projects entry", () => {
      removeRecentProject(sourcePath);
      addRecentProject(targetPath, path.basename(targetPath));
    });
    bestEffort("migrate the saved per-repository state", () =>
      migrateReduxStateScope(sourcePath, targetPath)
    );
    return migrateBackups(sourcePath, targetPath, sourceKey);
  };
}

async function migrateBackups(
  sourcePath: string,
  targetPath: string,
  sourceKey?: string
): Promise<void> {
  try {
    await (sourceKey === undefined
      ? migrateConflictBackups(app.getPath("userData"), sourcePath, targetPath)
      : migrateConflictBackups(
          app.getPath("userData"),
          sourceKey,
          targetPath,
          true
        ));
  } catch (error) {
    log.error(
      "Moved the repository but failed to migrate the conflict backups:",
      error
    );
  }
}
