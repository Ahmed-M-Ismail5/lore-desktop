// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import log from "electron-log";
import { autoUpdater } from "electron-updater";

import { createUpdaterLogger } from "./updaterLogger";

import type { UpdateStatus } from "@shared/autoUpdater";
import type { BrowserWindow } from "electron";

let mainWindow: BrowserWindow | null = null;
let pendingUpdateVersion: string | null = null;

export function initAutoUpdater(window: BrowserWindow): void {
  mainWindow = window;

  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoDownload = false;
  // Windows ships the full NSIS installer, never the web installer.
  autoUpdater.disableWebInstaller = true;
  autoUpdater.logger = createUpdaterLogger(log);

  autoUpdater.on("checking-for-update", () => {
    log.info("Checking for update...");
    sendUpdateStatus({ status: "checking" });
  });

  autoUpdater.on("update-available", (info) => {
    log.info("Update available:", info);
    sendUpdateStatus({
      status: "available",
      version: info.version,
      releaseDate: info.releaseDate,
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    log.info("Update not available:", info);
    sendUpdateStatus({ status: "not-available" });
  });

  autoUpdater.on("error", (error) => {
    log.error("Update error:", error);
    sendUpdateStatus({
      status: "error",
      error: error.message || String(error),
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    log.debug("Download progress:", progress.percent);
    sendUpdateStatus({
      status: "downloading",
      percent: Math.round(progress.percent),
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    log.info("Update downloaded:", info);
    pendingUpdateVersion = info.version;
    sendUpdateStatus({
      status: "ready",
      version: info.version,
    });
  });
}

function sendUpdateStatus(status: UpdateStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(ipcEvent.UPDATE_STATUS, status);
  }
}

export async function checkForUpdates(): Promise<void> {
  if (process.env.NODE_ENV === "development") {
    log.info("Skipping update check in development mode");
    return;
  }

  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    log.error("Failed to check for updates:", error);
    sendUpdateStatus({
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function downloadUpdate(): Promise<void> {
  try {
    await autoUpdater.downloadUpdate();
  } catch (error) {
    log.error("Failed to download update:", error);
    sendUpdateStatus({
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function installUpdate(): void {
  if (pendingUpdateVersion) {
    log.info("Installing update:", pendingUpdateVersion);
    autoUpdater.quitAndInstall(false, true);
  } else {
    log.warn("No pending update to install");
  }
}

export function getPendingUpdateVersion(): string | null {
  return pendingUpdateVersion;
}
