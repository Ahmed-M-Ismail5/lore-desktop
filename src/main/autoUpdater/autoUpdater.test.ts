// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";
import { describe, expect, it, vi } from "vitest";

import { initAutoUpdater } from "./autoUpdater";

import type { BrowserWindow } from "electron";
import type { Logger } from "electron-updater";

const { fakeAutoUpdater } = vi.hoisted(() => ({
  fakeAutoUpdater: {
    on: vi.fn(),
    disableWebInstaller: false,
    logger: null as unknown,
  },
}));

vi.mock("electron-updater", () => ({ autoUpdater: fakeAutoUpdater }));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("initAutoUpdater", () => {
  it("disables the web installer, which the app does not publish", () => {
    initAutoUpdater({} as BrowserWindow);

    expect(fakeAutoUpdater.disableWebInstaller).toBe(true);
  });

  it("logs the differential download fallback as a warning", () => {
    initAutoUpdater({} as BrowserWindow);
    const message =
      "Cannot download differentially, fallback to full download: size mismatch";

    (fakeAutoUpdater.logger as Logger).error(message);

    expect(log.warn).toHaveBeenCalledWith(message);
    expect(log.error).not.toHaveBeenCalled();
  });
});
