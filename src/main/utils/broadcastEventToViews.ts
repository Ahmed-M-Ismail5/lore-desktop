// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ipcEvent } from "@shared/ipcEvents";
import type { WebContents } from "electron";

export const broadCastEventToViews =
  (viewsGetter: () => WebContents[]) =>
  <A extends unknown[]>(event: ipcEvent, ...args: A) => {
    const broadcastingViews = viewsGetter();
    for (let index = 0; index < broadcastingViews.length; index++) {
      const broadcastingView = broadcastingViews[index];
      if (!broadcastingView.isDestroyed()) {
        try {
          broadcastingView.send(event, ...args);
        } catch (err) {
          // During app quit, Electron may dispose the render frame before
          // the WebContents is destroyed. Swallow only that specific error.
          if (
            err instanceof Error &&
            err.message.includes("Render frame was disposed")
          ) {
            continue;
          }
          throw err;
        }
      }
    }
  };
