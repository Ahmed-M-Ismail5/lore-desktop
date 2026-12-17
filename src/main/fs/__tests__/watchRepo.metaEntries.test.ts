// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sep as PATH_SEP, join } from "path";

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isRepositoryStateEntry, watchRepo } from "../watchRepo";

import type * as FsModule from "fs";

const watchMock = vi.hoisted(() => ({
  listener: undefined as
    | ((event: string, fileName: string | null) => void)
    | undefined,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    watch: vi.fn(
      (
        _path: string,
        _options: unknown,
        listener: (event: string, fileName: string | null) => void
      ) => {
        watchMock.listener = listener;
        return { on: vi.fn(), close: vi.fn() };
      }
    ),
  };
});

describe("repository state entries", () => {
  const collectStrings = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(collectStrings);
    if (value && typeof value === "object") {
      return [
        ...Object.keys(value),
        ...Object.values(value).flatMap(collectStrings),
      ];
    }
    return [];
  };

  it.each([
    ["", true],
    ["mutable", true],
    [join("mutable", "epoch"), true],
    [join("mutable", "epoch.new"), true],
    ["mutable/lock", true],
    [join("mutable", "index", "3f", "a1b2"), false],
    [join("immutable", "index", "ab", "index_3.tmp"), false],
    ["immutable", false],
    ["config.toml", false],
    ["lock", false],
    ["view", false],
    ["instance", false],
  ] as const)("treats %j as a state entry: %s", (name, expected) => {
    expect(isRepositoryStateEntry(name)).toBe(expected);
  });

  describe("flush", () => {
    const repositoryPath = join(PATH_SEP, "repo-root");
    const originalPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "linux" });
      vi.useFakeTimers();
      watchMock.listener = undefined;
    });

    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(process, "platform", { value: originalPlatform });
    });

    const start = () => {
      const onMetaChange = vi.fn();
      const onChanges = vi.fn();
      const handle = watchRepo(
        repositoryPath,
        [".urc", ".lore"],
        onChanges,
        onMetaChange,
        vi.fn()
      );
      const emit = (fileName: string) =>
        watchMock.listener?.("change", fileName);
      return { onMetaChange, onChanges, handle, emit };
    };

    it("signals once for .lore/mutable writes in one debounce window", () => {
      const { onMetaChange, handle, emit } = start();

      emit(join(".lore", "mutable", "epoch.new"));
      emit(join(".lore", "mutable", "epoch.new"));
      emit(join(".lore", "mutable", "epoch"));
      emit(join(".urc", "mutable", "epoch"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledExactlyOnceWith(expect.any(Number), {
        kinds: ["other"],
      });
      handle.close();
    });

    it("drops pending path changes when closed", () => {
      const { onChanges, handle, emit } = start();

      emit("file.txt");
      expect(vi.getTimerCount()).toBe(1);
      handle.close();
      vi.advanceTimersByTime(30_000);

      expect(onChanges).not.toHaveBeenCalled();
    });

    it("ignores the immutable store and the rest of .lore", () => {
      const { onMetaChange, onChanges, handle, emit } = start();

      for (let i = 0; i < 52_130; i++) {
        emit(join(".lore", "immutable", "index", "ab", `index_${i}.tmp`));
      }
      emit(join(".lore", "mutable", "index", "3f", "a1b2"));
      emit(join(".lore", "config.toml"));
      emit(join(".lore", "lock"));
      emit(join(".lore", "view"));
      emit(join(".lore", "instance"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).not.toHaveBeenCalled();
      expect(onChanges).not.toHaveBeenCalled();
      handle.close();
    });

    it("signals when the metadata folder itself changes", () => {
      const { onMetaChange, handle, emit } = start();

      emit(".lore");
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("never puts a path or entry name in the payload", () => {
      const { onMetaChange, handle, emit } = start();

      emit(join(".lore", "mutable", "secret-project-name"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledTimes(1);
      const strings = collectStrings(onMetaChange.mock.calls[0][1]);
      expect(strings).toEqual(["kinds", "other"]);
      handle.close();
    });

    it("keeps dynamic excludes silent and out of the meta signal", () => {
      const { onMetaChange, onChanges, handle, emit } = start();
      handle.setExcludedPaths(["node_modules"]);

      emit(join("node_modules", "pkg", "index.js"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).not.toHaveBeenCalled();
      expect(onChanges).not.toHaveBeenCalled();
      handle.close();
    });
  });
});
