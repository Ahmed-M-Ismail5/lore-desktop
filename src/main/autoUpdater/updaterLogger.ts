// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { Logger } from "electron-updater";

// electron-updater logs this at error level, then downloads the full file.
// The update still succeeds, so it is a warning for us.
const DIFFERENTIAL_FALLBACK_PREFIX =
  "Cannot download differentially, fallback to full download";

export function createUpdaterLogger(log: Logger): Logger {
  return {
    info: (message) => log.info(message),
    warn: (message) => log.warn(message),
    debug: (message) => log.debug?.(message),
    error: (message) => {
      if (
        typeof message === "string" &&
        message.startsWith(DIFFERENTIAL_FALLBACK_PREFIX)
      ) {
        log.warn(message);
        return;
      }
      log.error(message);
    },
  };
}
