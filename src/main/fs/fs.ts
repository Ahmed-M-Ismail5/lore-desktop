// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync } from "fs";
import { copyFile, stat, unlink } from "fs/promises";
import path from "path";

import { REPOSITORY_METADATA_FOLDER_NAMES } from "@shared/fs";
import { ipcEvent } from "@shared/ipcEvents";
import { app, BrowserWindow, shell } from "electron";
import log from "electron-log";

import { writeIgnorePattern } from "./addToIgnore";
import {
  createConflictBackupDir,
  forgetConflictBackupDir,
  getConflictBackupDir,
} from "./conflictBackupDir";
import { downloadAsset } from "./downloadAsset";
import { clampListingDepth } from "./listingDepth";
import { metaChangeSignal, replayMissedMetaChanges } from "./metaChangeSignal";
import { openWithChosenApp } from "./openWithChosenApp";
import { createActiveViewRulesHandler } from "./readActiveViewRules";
import { readDirPage } from "./readDirTree";
import { readFileForRenderer } from "./readFileForRenderer";
import { saveRepositoryFile } from "./saveRepositoryFile";
import {
  createTmpFilesDir,
  getTmpFilesDir,
  removeTmpFilesDir,
} from "./tmpFilesDir";
import {
  isOwnLoreActivity,
  replayIgnoredMetaChangesOnFocus,
  trackRepositoryEpoch,
} from "../lore/ownLoreActivity";
import { shutdownUassetPreviewWorker } from "./uasset/uassetPreview";
import { watchRepo, type WatchRepoHandle } from "./watchRepo";
import { broadCastEventToViews } from "../utils/broadcastEventToViews";
import { resolveRepositoryContentPath } from "../utils/repositoryMetadataPath";
import {
  clearRealpathRootCache,
  resolveInsideDirectory,
} from "../utils/resolveInsideDirectory";

import type { FsListingOptions } from "@shared/fs";
import type { WebContents } from "electron";

let watcherHandle: WatchRepoHandle | null = null;
let stopReplayingMetaChanges: (() => void) | null = null;
const replayOnFocus = () => replayIgnoredMetaChangesOnFocus();
let currentIpcMain: Electron.IpcMain | null = null;

function requireTmpFilesDir(): string {
  const tmpFilesDir = getTmpFilesDir();
  if (!tmpFilesDir) {
    throw new Error("Temporary files directory is not initialized");
  }
  return tmpFilesDir;
}

function requireConflictBackupDir(): string {
  const conflictBackupDir = getConflictBackupDir();
  if (!conflictBackupDir) {
    throw new Error("Conflict backup directory is not available");
  }
  return conflictBackupDir;
}

let deferredWatcherStart: (() => void) | null = null;
let pendingExcludedPaths: string[] | null = null;
let watcherStartGeneration = 0;

export function startDeferredWatcher(): void {
  const start = deferredWatcherStart;
  deferredWatcherStart = null;
  if (!start) return;
  const generation = ++watcherStartGeneration;
  // After the move callback settles, so its reply and deadline timer are not
  // stuck behind the synchronous epoch and directory reads.
  attemptWatcherStart(start, generation, 0);
}

const WATCHER_START_MAX_RETRIES = 3;
const WATCHER_START_RETRY_DELAY_MS = 2000;

// fs.watch can throw after validation (path vanished, OS watcher limit); an
// uncaught throw here would reach Electron's main-process handler.
function attemptWatcherStart(
  start: () => void,
  generation: number,
  attempt: number
): void {
  const run = () => {
    if (generation !== watcherStartGeneration) return;
    try {
      start();
    } catch (e) {
      if (attempt >= WATCHER_START_MAX_RETRIES) {
        log.error("[FS] Repository watcher failed to start, giving up:", e);
        return;
      }
      log.warn("[FS] Repository watcher failed to start, retrying:", e);
      attemptWatcherStart(start, generation, attempt + 1);
    }
  };
  if (attempt === 0) setImmediate(run);
  else setTimeout(run, WATCHER_START_RETRY_DELAY_MS);
}

export const shutdownFsIPC = (): Promise<void> => {
  watcherStartGeneration++;
  deferredWatcherStart = null;
  pendingExcludedPaths = null;
  watcherHandle?.close();
  watcherHandle = null;
  stopReplayingMetaChanges?.();
  stopReplayingMetaChanges = null;
  app.off("browser-window-focus", replayOnFocus);
  shutdownUassetPreviewWorker();

  // Drop cached root realpaths so a repo switch doesn't reuse a stale entry.
  clearRealpathRootCache();

  if (currentIpcMain) {
    currentIpcMain.removeHandler(ipcEvent.GET_REPOSITORY_FS);
    currentIpcMain.removeHandler(ipcEvent.LOAD_REPOSITORY_FILE);
    currentIpcMain.removeHandler(ipcEvent.SAVE_REPOSITORY_FILE);
    currentIpcMain.removeHandler(ipcEvent.DOWNLOAD_REPOSITORY_ASSET);
    currentIpcMain.removeHandler(ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER);
    currentIpcMain.removeHandler(ipcEvent.OPEN_REPOSITORY_ITEM);
    currentIpcMain.removeHandler(ipcEvent.OPEN_REPOSITORY_ITEM_WITH);
    currentIpcMain.removeHandler(ipcEvent.GET_TMP_FILES_PATH);
    currentIpcMain.removeHandler(ipcEvent.LOAD_TEMPORARY_FILE);
    currentIpcMain.removeHandler(ipcEvent.LOAD_CONFLICT_BACKUP);
    currentIpcMain.removeHandler(ipcEvent.COPY_REPO_FILE_TO_TEMP);
    currentIpcMain.removeHandler(ipcEvent.REMOVE_TEMP_FILE);
    currentIpcMain.removeHandler(ipcEvent.SET_REPOSITORY_EXCLUDED_PATHS);
    currentIpcMain.removeHandler(ipcEvent.ADD_REPOSITORY_TO_IGNORE);
    currentIpcMain.removeHandler(ipcEvent.GET_ACTIVE_VIEW_RULES);
  }

  const removal = removeTmpFilesDir();
  forgetConflictBackupDir();

  currentIpcMain = null;
  return removal;
};

export function initFsIPC(
  ipcMain: Electron.IpcMain,
  repositoryPath: string,
  getBroadcastingViews: () => WebContents[],
  isCanonicalPath = false
) {
  const broadcast = broadCastEventToViews(getBroadcastingViews);
  currentIpcMain = ipcMain;

  createTmpFilesDir(repositoryPath);
  // A refused backup folder must not block the load; only the conflict-backup
  // handlers fail.
  try {
    createConflictBackupDir(
      app.getPath("userData"),
      repositoryPath,
      isCanonicalPath
    );
  } catch (e) {
    log.error("[FS] Conflict backup directory unavailable:", e);
  }

  ipcMain.handle(
    ipcEvent.GET_REPOSITORY_FS,
    async (
      _event,
      level = 1,
      startPath: string,
      options?: FsListingOptions
    ) => {
      // Symlink-escape check on the read root. resolveInsideDirectory returns
      // the lexical path, so readDirTree's relativePath values stay consistent
      // with repositoryPath while the traversal can't be pointed outside it.
      const root = startPath
        ? await resolveRepositoryContentPath(repositoryPath, startPath, {
            allowMissing: true,
          })
        : repositoryPath;

      return readDirPage(
        root,
        clampListingDepth(level),
        repositoryPath,
        false,
        undefined,
        options
      );
    }
  );

  ipcMain.handle(
    ipcEvent.LOAD_REPOSITORY_FILE,
    async (_event, filePath: string, options?: { force?: boolean }) => {
      if (options?.force) {
        // The "Load preview" button's explicit load: a failure (e.g. EIO
        // offline on a virtual clone) must reach the renderer for Retry,
        // not collapse into the deleted-file guess below.
        const fullPath = await resolveRepositoryContentPath(
          repositoryPath,
          filePath,
          { allowMissing: true }
        );
        return await readFileForRenderer(fullPath, { forceLoad: true });
      }
      try {
        // Inside the try so an unreadable file (ELOOP/ENOTDIR/etc.) degrades to
        // empty content instead of rejecting the IPC promise.
        const fullPath = await resolveRepositoryContentPath(
          repositoryPath,
          filePath,
          {
            allowMissing: true,
          }
        );
        return await readFileForRenderer(fullPath, { previewLimit: true });
      } catch {
        // Expected for deleted files
        return { content: "", byteLength: 0, isBinary: false };
      }
    }
  );

  ipcMain.handle(
    ipcEvent.SAVE_REPOSITORY_FILE,
    async (
      _event,
      filePath: string,
      content: string,
      expectedRepositoryPath?: string
    ) => {
      // A deferred save queued before a repository switch must not land in
      // the newly loaded repository.
      if (
        expectedRepositoryPath !== undefined &&
        path.resolve(expectedRepositoryPath) !== path.resolve(repositoryPath)
      ) {
        throw new Error("Repository changed before the file was saved");
      }
      // The leaf is opened no-follow; a concurrent swap of an ancestor directory
      // could still escape, which O_NOFOLLOW on the leaf cannot close.
      return saveRepositoryFile(repositoryPath, filePath, content);
    }
  );

  ipcMain.handle(
    ipcEvent.DOWNLOAD_REPOSITORY_ASSET,
    async (_event, filePath: string) => {
      const fullPath = await resolveRepositoryContentPath(
        repositoryPath,
        filePath
      );
      await downloadAsset(fullPath, repositoryPath);
    }
  );

  // Reveals rather than opens (see openRepositoryFolder): showItemInFolder only
  // selects the entry, so an executable is shown, never launched.
  ipcMain.handle(
    ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER,
    async (_event, filePath: string) => {
      const fullPath = await resolveRepositoryContentPath(
        repositoryPath,
        filePath
      );
      shell.showItemInFolder(fullPath);
    }
  );

  // Launches with the OS default handler, executables included, matching a
  // double-click in Explorer/Finder; blocking executables was ruled out.
  ipcMain.handle(
    ipcEvent.OPEN_REPOSITORY_ITEM,
    async (_event, filePath: string) => {
      const fullPath = await resolveRepositoryContentPath(
        repositoryPath,
        filePath
      );
      const failure = await shell.openPath(fullPath);
      if (failure) throw new Error(failure);
    }
  );

  ipcMain.handle(
    ipcEvent.OPEN_REPOSITORY_ITEM_WITH,
    async (event, filePath: string) => {
      const fullPath = await resolveRepositoryContentPath(
        repositoryPath,
        filePath
      );
      if (!(await stat(fullPath)).isFile()) {
        throw new Error("Open with is only available for files");
      }
      await openWithChosenApp(
        fullPath,
        BrowserWindow.fromWebContents(event.sender)
      );
    }
  );

  ipcMain.handle(ipcEvent.GET_TMP_FILES_PATH, async (_event, filePath = "") => {
    const tmpFilesDir = requireTmpFilesDir();

    // lexicalOnly: returns a path string to the renderer; no syscall here, and
    // the temp file may not exist yet.
    return await resolveInsideDirectory(tmpFilesDir, filePath, {
      lexicalOnly: true,
    });
  });

  ipcMain.handle(
    ipcEvent.LOAD_TEMPORARY_FILE,
    async (_event, filePath: string) => {
      const tmpFilesDir = requireTmpFilesDir();

      try {
        // See LOAD_REPOSITORY_FILE: resolution is inside the try so an
        // unreadable temp file degrades to empty content rather than rejecting.
        const fullPath = await resolveInsideDirectory(tmpFilesDir, filePath, {
          allowMissing: true,
        });
        return await readFileForRenderer(fullPath);
      } catch {
        return { content: "", byteLength: 0, isBinary: false };
      }
    }
  );

  ipcMain.handle(
    ipcEvent.LOAD_CONFLICT_BACKUP,
    async (_event, filePath: string) => {
      try {
        const fullPath = await resolveInsideDirectory(
          requireConflictBackupDir(),
          filePath,
          { allowMissing: true }
        );
        return await readFileForRenderer(fullPath);
      } catch {
        return { content: "", byteLength: 0, isBinary: false };
      }
    }
  );

  // Writes conflict backups, which outlive the temp root (conflictBackupDir.ts).
  ipcMain.handle(
    ipcEvent.COPY_REPO_FILE_TO_TEMP,
    async (_event, filePath: string) => {
      const conflictBackupDir = requireConflictBackupDir();

      // Source is read (symlink-followed) from the repo; dest is written into
      // the backup dir. Both get the symlink-escape check.
      const sourcePath = await resolveRepositoryContentPath(
        repositoryPath,
        filePath
      );
      const destPath = await resolveInsideDirectory(
        conflictBackupDir,
        filePath,
        {
          allowMissing: true,
        }
      );

      mkdirSync(path.dirname(destPath), { recursive: true });
      await copyFile(sourcePath, destPath);
    }
  );

  ipcMain.handle(
    ipcEvent.REMOVE_TEMP_FILE,
    async (_event, filePath: string) => {
      const conflictBackupDir = requireConflictBackupDir();

      const fullPath = await resolveInsideDirectory(
        conflictBackupDir,
        filePath,
        {
          allowMissing: true,
        }
      );
      try {
        await unlink(fullPath);
      } catch {
        // Ignore errors if already deleted
      }
    }
  );

  const startWatching = () => {
    trackRepositoryEpoch(repositoryPath);
    // Metadata dirs: their changes still fire REPOSITORY_META_CHANGE. Ignore
    // paths are pushed later via SET_REPOSITORY_EXCLUDED_PATHS.
    const handle = watchRepo(
      repositoryPath,
      REPOSITORY_METADATA_FOLDER_NAMES,
      (changes) => {
        broadcast(ipcEvent.REPOSITORY_FS_CHANGE, changes);
      },
      (firstEventAt, change) => {
        const signal = metaChangeSignal(repositoryPath, firstEventAt);
        if (signal === ipcEvent.REPOSITORY_META_CHANGE) {
          broadcast(signal, change);
        } else if (signal) broadcast(signal, null);
      },
      (folder, unknownContents) => {
        broadcast(ipcEvent.REPOSITORY_FS_OVERFLOW, folder, unknownContents);
      },
      () => isOwnLoreActivity(repositoryPath)
    );
    // A throw below must not leave this watcher running unpublished: retries
    // would stack watchers that shutdown can no longer close.
    try {
      if (pendingExcludedPaths) handle.setExcludedPaths(pendingExcludedPaths);
      stopReplayingMetaChanges?.();
      stopReplayingMetaChanges = replayMissedMetaChanges(
        repositoryPath,
        (signal) => broadcast(signal, null)
      );
    } catch (e) {
      handle.close();
      throw e;
    }
    watcherHandle?.close();
    watcherHandle = handle;
  };
  // A moved repository's destination may be on a stalled share and watcher
  // startup is synchronous, so the move lifecycle starts it via
  // startDeferredWatcher once nothing deadline-bound remains.
  if (isCanonicalPath) {
    deferredWatcherStart = startWatching;
  } else {
    startWatching();
  }
  app.off("browser-window-focus", replayOnFocus);
  app.on("browser-window-focus", replayOnFocus);

  ipcMain.handle(
    ipcEvent.SET_REPOSITORY_EXCLUDED_PATHS,
    async (_event, paths: string[]) => {
      if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
        return;
      }
      // No resolveInsideDirectory: a watcher exclude filter, not FS access. A
      // malformed entry can only fail to exclude, never grant outside access.
      pendingExcludedPaths = paths;
      watcherHandle?.setExcludedPaths(paths);
    }
  );

  ipcMain.handle(
    ipcEvent.ADD_REPOSITORY_TO_IGNORE,
    async (_event, relativePath: string, isDirectory: boolean) => {
      // Reject traversal before writing. allowMissing: the item need not exist.
      await resolveRepositoryContentPath(repositoryPath, relativePath, {
        allowMissing: true,
      });

      await writeIgnorePattern(repositoryPath, relativePath, isDirectory);
    }
  );

  ipcMain.handle(
    ipcEvent.GET_ACTIVE_VIEW_RULES,
    createActiveViewRulesHandler(repositoryPath)
  );
}
