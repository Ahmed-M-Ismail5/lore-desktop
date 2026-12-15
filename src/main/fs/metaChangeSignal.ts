// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import log from "electron-log";

import {
  isCausedByOwnLoreActivity,
  isSameLoreRepository,
  noteIgnoredMetaChange,
  onMissedMetaChange,
  reconcileRepositoryEpoch,
} from "../lore/ownLoreActivity";
import { hasRepositoryMarker } from "../utils/repositoryMarker";

// What to tell the renderer about a .lore change, or null to stay quiet.
export function metaChangeSignal(
  repositoryPath: string,
  firstEventAt: number
):
  | typeof ipcEvent.REPOSITORY_META_CHANGE
  | typeof ipcEvent.REPOSITORY_METADATA_MISSING
  | null {
  // Deleting .lore/.urc lands here too; without one every Lore call fails.
  if (!hasRepositoryMarker(repositoryPath)) {
    return ipcEvent.REPOSITORY_METADATA_MISSING;
  }
  const verdict = reconcileRepositoryEpoch(repositoryPath);
  if (verdict === "outside") return ipcEvent.REPOSITORY_META_CHANGE;
  if (verdict !== "unavailable") {
    log.info(`Repository meta change ignored: epoch ${verdict}`);
    return null;
  }
  // Desktop's own reads write .lore too; refreshing on them loops.
  if (isCausedByOwnLoreActivity(repositoryPath, firstEventAt)) {
    log.info("Repository meta change ignored: Desktop's own Lore activity");
    noteIgnoredMetaChange(repositoryPath);
    return null;
  }
  return ipcEvent.REPOSITORY_META_CHANGE;
}

// Replays one ignored change for the watched repository, after a long busy
// period or on window focus. Returns the unsubscribe.
export function replayMissedMetaChanges(
  repositoryPath: string,
  send: (signal: typeof ipcEvent.REPOSITORY_META_CHANGE) => void
): () => void {
  return onMissedMetaChange((busyRepositoryPath, reason) => {
    if (!isSameLoreRepository(busyRepositoryPath, repositoryPath)) return;
    if (!hasRepositoryMarker(repositoryPath)) return;
    log.info(
      reason === "outsideWrite"
        ? "Repository meta change: outside write seen as Desktop's own Lore activity settled"
        : "Repository meta change replayed after Desktop's own Lore activity"
    );
    send(ipcEvent.REPOSITORY_META_CHANGE);
  });
}
