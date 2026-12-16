// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";

import type { PluginSource } from "../../shared/plugins/pluginRecord";

export const PLUGIN_LOAD_FAILED_MESSAGE =
  "This plugin failed to load. Its files may be missing or corrupted. Try turning it off and on again.";

export const PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE = `${PLUGIN_LOAD_FAILED_MESSAGE.slice(0, -1)}, or reinstall it.`;

// Raw require errors carry filesystem paths and require stacks, so the
// record gets a fixed message (linked dev plugins keep the first line so
// authors see their own error) and the full detail goes to the main log.
export function userSafeLoadError(
  pluginId: string,
  source: PluginSource,
  raw: { message: string; stack?: string },
  context: string
): string {
  // The loader casts caught values to Error, so a thrown string has no .message.
  const message =
    typeof raw?.message === "string" ? raw.message : String(raw ?? "");
  log.error(
    `[${pluginId}] ${context}: ${message}${raw?.stack ? `\n${raw.stack}` : ""}`
  );
  if (source === "dev") {
    // An empty string would clear the runtime's failed-load marker.
    const firstLine = message.split("\n")[0];
    return firstLine.trim() ? firstLine : PLUGIN_LOAD_FAILED_MESSAGE;
  }
  return source === "user"
    ? PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE
    : PLUGIN_LOAD_FAILED_MESSAGE;
}
