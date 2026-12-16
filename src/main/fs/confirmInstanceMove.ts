// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { dialog, type BrowserWindow } from "electron";

import { displayPath } from "../utils/displayPath";

// Only for a target no capability covers; a covered one moves without asking,
// as for clone/create.
export async function confirmInstanceMove(
  parent: BrowserWindow,
  repositoryPath: string,
  targetPath: string
): Promise<boolean> {
  const { response } = await dialog.showMessageBox(parent, {
    type: "warning",
    buttons: ["Move", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    title: "Move Repository Instance",
    message: `Move ${displayPath(repositoryPath)} to ${displayPath(targetPath)}?`,
    detail: "This moves the repository you currently have open.",
  });
  return response === 0;
}
