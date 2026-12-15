// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";

import type { RenderProcessGoneDetails, WebContents } from "electron";

// A renderer that dies again this soon after a reload would crash-loop, so it stays down.
export const MIN_CRASH_RELOAD_INTERVAL_MS = 30_000;

export function reloadOnRendererCrash(
  webContents: WebContents,
  label: string,
  now: () => number = Date.now
) {
  let lastReloadAt: number | undefined;
  webContents.on(
    "render-process-gone",
    (_event, { reason, exitCode }: RenderProcessGoneDetails) => {
      if (reason === "clean-exit" || webContents.isDestroyed()) return;
      const at = now();
      if (
        lastReloadAt !== undefined &&
        at - lastReloadAt < MIN_CRASH_RELOAD_INTERVAL_MS
      ) {
        log.error(
          `${label} renderer gone again (${reason}, exit code ${exitCode}); not reloading.`
        );
        return;
      }
      log.error(
        `${label} renderer gone (${reason}, exit code ${exitCode}); reloading.`
      );
      lastReloadAt = at;
      webContents.reload();
    }
  );
}
