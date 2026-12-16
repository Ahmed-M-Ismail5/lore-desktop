// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { dialog, type BrowserWindow } from "electron";

import { displayPath } from "../utils/displayPath";

// Unlike confirmRepositoryDelete's uncommittedChangesWarning, this never goes
// to the Trash, so there is nothing to recover the changes from afterward.
function uncommittedChangesWarning(count: number | null): string {
  if (count === null) {
    return "Lore Desktop could not check this instance for uncommitted changes.";
  }
  if (count === 0) return "There are no uncommitted changes.";
  const noun = count === 1 ? "change" : "changes";
  return `It has ${count} uncommitted ${noun}, which this also permanently deletes.`;
}

// In main, so a renderer or plugin cannot delete by calling the IPC directly.
// Nothing goes to the Trash, so Cancel is the default.
export async function confirmInstanceDelete(
  parent: BrowserWindow,
  repositoryPath: string,
  uncommittedChanges: number | null
): Promise<boolean> {
  const { response } = await dialog.showMessageBox(parent, {
    type: "warning",
    buttons: ["Delete", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    title: "Delete Repository Instance",
    message: `Permanently delete ${displayPath(repositoryPath)}?`,
    detail: `This does not go to the Trash and cannot be undone. ${uncommittedChangesWarning(uncommittedChanges)}`,
  });
  return response === 0;
}
