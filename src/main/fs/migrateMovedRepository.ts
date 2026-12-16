// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import path from "path";

import log from "electron-log";

import {
  admitRepository,
  forgetKnownRepositoriesByPath,
} from "./repositoryRegistry";
import { addRecentProject, removeRecentProject } from "../database/database";

function bestEffort(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    log.error(`Moved the repository but failed to ${what}:`, error);
  }
}

// Best-effort, like deleteRepository.ts: the move already succeeded. Without
// it the target needs the admission dialog again and Open Recent loses it.
export function migrateMovedRepository(
  sourcePath: string,
  targetPath: string
): void {
  bestEffort("admit the move target", () =>
    admitRepository(targetPath, "confirmed")
  );
  bestEffort("drop the move source's registry rows", () =>
    forgetKnownRepositoriesByPath(sourcePath)
  );
  bestEffort("migrate the recent-projects entry", () => {
    removeRecentProject(sourcePath);
    addRecentProject(targetPath, path.basename(targetPath));
  });
}
