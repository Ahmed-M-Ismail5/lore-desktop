// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";

export const SHUTDOWN_CAP_MS = 20_000;

let isShuttingDown = false;
let isShutDown = false;

export const setupShutDown = (
  app: Electron.App,
  callback: () => void | Promise<void>,
  capMs: number = SHUTDOWN_CAP_MS
) => {
  const gracefulShutdown = async (event: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<"capped">((resolve) => {
      timer = setTimeout(() => resolve("capped"), capMs);
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve(callback()).then(() => "done" as const),
        capped,
      ]);
      if (outcome === "capped") {
        log.warn(
          `Graceful shutdown did not finish in ${capMs} ms, reason: ${event}`
        );
      } else {
        log.info(`Graceful shutdown, reason: ${event}`);
      }
    } catch (err) {
      log.error("Error during graceful shutdown:", err);
    } finally {
      clearTimeout(timer);
      isShutDown = true;
      app.quit();
    }
  };

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      void gracefulShutdown("window-all-closed");
    }
  });

  app.on("will-quit", (event) => {
    if (isShutDown) return;
    event.preventDefault();
    void gracefulShutdown("will-quit");
  });

  app.on("quit", (_event, exitCode) => {
    log.info(`Quitting, exit code: ${exitCode}`);
  });

  ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"].forEach((signal) => {
    try {
      process.on(signal, () => {
        void gracefulShutdown(signal);
      });
    } catch (_err) {
      // Some signals may not be available on all platforms
    }
  });
};
