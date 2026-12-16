// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";

import { forgetKnownRepositoriesByPath } from "./repositoryRegistry";
import { removeRecentProject } from "../database/database";

function bestEffort(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    log.error(`Failed to ${what}:`, error);
  }
}

// For a path the repository has left (deleted, or moved to an unverified
// target). Best-effort, like deleteRepository.ts: the files already changed.
export function removeRepositoryRecords(repositoryPath: string): void {
  bestEffort("drop the registry rows of a repository that is gone", () =>
    forgetKnownRepositoriesByPath(repositoryPath)
  );
  bestEffort(
    "drop the recent-projects entry of a repository that is gone",
    () => removeRecentProject(repositoryPath)
  );
}
