// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { resolve, sep as PATH_SEP } from "path";

import { MAX_PENDING_PATHS, REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FsChangeSet } from "@shared/fs";
import type * as fs from "fs";

const watchListener = vi.hoisted(() => ({
  current: null as null | ((event: string, fileName: string | null) => void),
  onError: null as null | ((err: Error) => void),
  starts: 0,
  throwingStarts: 0,
}));
const lstat = vi.hoisted(() => vi.fn());

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    watch: (
      _path: string,
      _options: unknown,
      listener: (event: string, fileName: string | null) => void
    ) => {
      watchListener.starts += 1;
      if (watchListener.throwingStarts > 0) {
        watchListener.throwingStarts -= 1;
        throw new Error("EMFILE");
      }
      watchListener.current = listener;
      return {
        on: (_name: string, handler: (err: Error) => void) => {
          watchListener.onError = handler;
        },
        close: vi.fn(),
      };
    },
    promises: { ...actual.promises, lstat },
  };
});
vi.mock("electron-log", () => ({
  default: { debug: vi.fn(), error: vi.fn() },
}));

const {
  FLUSH_MAX_WAIT_MS,
  MAX_WATCH_RESTARTS,
  WATCH_RESTART_DELAY_MS,
  commonAncestor,
  watchRepo,
} = await import("../watchRepo");

const REPO = resolve("/repo");
const join = (...segments: string[]) => [REPO, ...segments].join(PATH_SEP);
const emit = (relative: string) => watchListener.current?.("change", relative);
const fileStat = {
  isDirectory: () => false,
  isFile: () => true,
  isSymbolicLink: () => false,
  mtimeMs: 1,
  size: 1,
  birthtimeMs: 1,
  ctimeMs: 1,
};

const originalPlatform = process.platform;

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.useFakeTimers();
  watchListener.starts = 0;
  watchListener.throwingStarts = 0;
  lstat.mockReset().mockResolvedValue(fileStat);
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", { value: originalPlatform });
});

describe("commonAncestor", () => {
  it("compares whole path segments", () => {
    expect(commonAncestor(join("a", "b"), join("a", "bc"))).toBe(join("a"));
    expect(commonAncestor(join("a", "b"), join("a", "b"))).toBe(join("a", "b"));
  });
});

describe("watchRepo bursts", () => {
  it("reports an oversized burst as one folder instead of its paths", async () => {
    const onChanges = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [".lore"], onChanges, undefined, onOverflow);

    for (let i = 0; i <= MAX_PENDING_PATHS; i++) {
      emit(["Content", `d${i % 7}`, `f${i}.uasset`].join(PATH_SEP));
    }
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(onOverflow).toHaveBeenCalledWith(join("Content"), false);
    expect(onChanges).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
    handle.close();
  });

  it("rescans the whole repository on an event without a file name", async () => {
    const onChanges = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], onChanges, undefined, onOverflow);

    emit(["Content", "a.uasset"].join(PATH_SEP));
    watchListener.current?.("change", null);
    emit(["Content", "b.uasset"].join(PATH_SEP));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(REPO, false);
    expect(onChanges).not.toHaveBeenCalled();
    handle.close();
  });

  it("rescans the repository and watches again after a watcher error", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], vi.fn(), undefined, onOverflow);

    watchListener.onError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(
      WATCH_RESTART_DELAY_MS + REPOSITORY_WATCH_DEBOUNCE_MS
    );

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(REPO, false);
    expect(watchListener.starts).toBe(2);
    handle.close();
  });

  it("retries a restart that throws", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], vi.fn(), undefined, onOverflow);

    watchListener.throwingStarts = 1;
    watchListener.onError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(2 * WATCH_RESTART_DELAY_MS);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(watchListener.starts).toBe(3);
    expect(onOverflow).toHaveBeenCalledWith(REPO, false);
    handle.close();
  });

  it("stops restarting a watcher that keeps failing", async () => {
    const handle = watchRepo(REPO, [], vi.fn(), undefined, vi.fn());

    for (let i = 0; i <= MAX_WATCH_RESTARTS + 1; i++) {
      watchListener.onError?.(new Error("EPERM"));
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
    }

    expect(watchListener.starts).toBe(1 + MAX_WATCH_RESTARTS);
    handle.close();
  });

  it("stops restarting when every restart throws", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], vi.fn(), undefined, onOverflow);

    watchListener.throwingStarts = Infinity;
    watchListener.onError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(
      (MAX_WATCH_RESTARTS + 2) * WATCH_RESTART_DELAY_MS +
        REPOSITORY_WATCH_DEBOUNCE_MS
    );

    expect(watchListener.starts).toBe(1 + MAX_WATCH_RESTARTS);
    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(REPO, false);
    handle.close();
  });

  it("restarts once for repeated errors from the same watcher", async () => {
    const handle = watchRepo(REPO, [], vi.fn(), undefined, vi.fn());
    const firstOnError = watchListener.onError;

    firstOnError?.(new Error("EPERM"));
    firstOnError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
    firstOnError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);

    expect(watchListener.starts).toBe(2);
    handle.close();
  });

  it("doesn't restart the watcher after close", async () => {
    const handle = watchRepo(REPO, [], vi.fn(), undefined, vi.fn());

    watchListener.onError?.(new Error("EPERM"));
    handle.close();
    await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);

    expect(watchListener.starts).toBe(1);
  });

  it("ignores a watcher error that arrives after close", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], vi.fn(), undefined, onOverflow);

    handle.close();
    watchListener.onError?.(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(
      WATCH_RESTART_DELAY_MS + REPOSITORY_WATCH_DEBOUNCE_MS
    );

    expect(onOverflow).not.toHaveBeenCalled();
    expect(watchListener.starts).toBe(1);
  });

  it("widens the folder to cover paths that arrive after the overflow", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(REPO, [], vi.fn(), undefined, onOverflow);

    for (let i = 0; i <= MAX_PENDING_PATHS; i++) {
      emit(["Content", `f${i}`].join(PATH_SEP));
    }
    emit(["Docs", "readme.md"].join(PATH_SEP));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(onOverflow).toHaveBeenCalledWith(REPO, false);
    handle.close();
  });

  it("flushes steady churn by the maximum wait", async () => {
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [], onChanges, undefined, vi.fn());

    const step = REPOSITORY_WATCH_DEBOUNCE_MS / 2;
    for (let elapsed = 0; elapsed < FLUSH_MAX_WAIT_MS + step; elapsed += step) {
      emit(`f${elapsed}.txt`);
      await vi.advanceTimersByTimeAsync(step);
    }

    expect(onChanges).toHaveBeenCalled();
    handle.close();
  });

  it("drops events under an excluded folder at any depth", async () => {
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [], onChanges, undefined, vi.fn());
    handle.setExcludedPaths(["node_modules"]);

    emit(["node_modules", "pkg", "deep", "index.js"].join(PATH_SEP));
    emit(["node_modules_backup", "x.js"].join(PATH_SEP));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    const changes = onChanges.mock.calls[0]?.[0] as FsChangeSet;
    const reported = [...changes.added, ...changes.modified];
    expect(reported).toEqual([join("node_modules_backup", "x.js")]);
    handle.close();
  });
});
