// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

import { MAX_FORCE_LOAD_BYTES, TEXT_PREVIEW_MAX_BYTES } from "@shared/fs";
import { ipcEvent } from "@shared/ipcEvents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { initFsIPC, shutdownFsIPC } from "../fs";

const { userData } = vi.hoisted(() => ({ userData: { path: "" } }));

vi.mock("electron", () => ({
  app: { getPath: () => userData.path, on: vi.fn(), off: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
  BrowserWindow: { fromWebContents: () => null },
}));
vi.mock("../downloadAsset", () => ({ downloadAsset: vi.fn() }));
vi.mock("../watchRepo", () => ({
  watchRepo: () => ({ close: vi.fn(), setExcludedPaths: vi.fn() }),
}));
vi.mock("../uasset/uassetPreview", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  shutdownUassetPreviewWorker: vi.fn(),
}));
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const repo = mkdtempSync(path.join(os.tmpdir(), "fs-force-load-"));
userData.path = mkdtempSync(path.join(os.tmpdir(), "fs-force-load-userdata-"));

const overLimitPath = "over-limit.txt";
writeFileSync(
  path.join(repo, overLimitPath),
  Buffer.alloc(TEXT_PREVIEW_MAX_BYTES + 1, "a")
);

const overCapPath = "over-cap.bin";
writeFileSync(path.join(repo, overCapPath), "head");
truncateSync(path.join(repo, overCapPath), MAX_FORCE_LOAD_BYTES + 1);

const handlers: Record<string, Handler> = {};
const ipcMain = {
  handle: (channel: string, handler: Handler) => {
    handlers[channel] = handler;
  },
  removeHandler: (channel: string) => {
    delete handlers[channel];
  },
};

beforeAll(() => {
  initFsIPC(ipcMain as unknown as Electron.IpcMain, repo, () => []);
});
afterAll(() => {
  shutdownFsIPC();
  rmSync(repo, { recursive: true, force: true });
  rmSync(userData.path, { recursive: true, force: true });
});

const call = (...args: unknown[]) =>
  handlers[ipcEvent.LOAD_REPOSITORY_FILE]({}, ...args);

// Each case scans and reads a file past the 32 MiB preview limit, which exceeds
// the default 5s timeout on a loaded CI runner.
const LARGE_FILE_TEST_TIMEOUT_MS = 30_000;

describe(
  "LOAD_REPOSITORY_FILE force option",
  { timeout: LARGE_FILE_TEST_TIMEOUT_MS },
  () => {
    it("gates a file over the preview limit by default", async () => {
      const result = (await call(overLimitPath)) as {
        isTooLargeToPreview?: boolean;
        byteLength: number;
      };
      expect(result.isTooLargeToPreview).toBe(true);
      expect(result.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
    });

    it("{ force: true } bypasses the limit and returns full content", async () => {
      const result = (await call(overLimitPath, { force: true })) as {
        isTooLargeToPreview?: boolean;
        content: ArrayBuffer;
        byteLength: number;
      };
      expect(result.isTooLargeToPreview).toBeUndefined();
      expect(result.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
      expect(result.content.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
    });

    it("{ force: true } refuses a file over the force-load cap with a structured reason", async () => {
      const result = (await call(overCapPath, { force: true })) as {
        isTooLargeToPreview?: boolean;
        exceedsForceLoadLimit?: boolean;
        content: ArrayBuffer;
        byteLength: number;
      };
      expect(result.exceedsForceLoadLimit).toBe(true);
      expect(result.isTooLargeToPreview).toBe(true);
      expect(result.byteLength).toBe(MAX_FORCE_LOAD_BYTES + 1);
      expect(result.content.byteLength).toBe(0);
    });

    it("propagates a read error for a forced load instead of degrading to empty content", async () => {
      await expect(
        call("does-not-exist.txt", { force: true })
      ).rejects.toThrow();
    });

    it("degrades a non-forced read of a missing file to empty content", async () => {
      expect(await call("does-not-exist.txt")).toEqual({
        content: "",
        byteLength: 0,
        isBinary: false,
      });
    });
  }
);
