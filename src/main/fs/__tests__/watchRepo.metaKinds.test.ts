// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sep as PATH_SEP, join } from "path";

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyMetaEntry, watchRepo } from "../watchRepo";

import type { MetaChangeKind } from "@shared/fs";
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

describe("meta kinds", () => {
  const ALL_KINDS: readonly MetaChangeKind[] = [
    "config",
    "identity",
    "lock",
    "other",
    "view",
  ];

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
    ["config.toml", "config"],
    ["lock", "lock"],
    ["repository.lock", "lock"],
    ["view", "view"],
    ["id", "identity"],
    ["instance", "identity"],
    ["something-else", "other"],
    ["", "other"],
  ] as const)("classifies %j as %s", (name, kind) => {
    expect(classifyMetaEntry(name)).toBe(kind);
  });

  it("classifies nested entries by their first segment", () => {
    expect(classifyMetaEntry("instance/abc")).toBe("identity");
    expect(classifyMetaEntry("view\\nested")).toBe("view");
    expect(classifyMetaEntry("store/repository.lock")).toBe("other");
    expect(classifyMetaEntry("config.toml.bak")).toBe("other");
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

    it("combines kinds within the debounce window into one sorted, de-duplicated flush", () => {
      const { onMetaChange, handle, emit } = start();

      emit(join(".lore", "view"));
      emit(join(".lore", "lock"));
      emit(join(".lore", "config.toml"));
      emit(join(".lore", "lock"));
      emit(join(".urc", "instance"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledTimes(1);
      expect(onMetaChange).toHaveBeenCalledWith(expect.any(Number), {
        kinds: ["config", "identity", "lock", "view"],
      });

      emit(join(".lore", "secret-entry"));
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledTimes(2);
      expect(onMetaChange).toHaveBeenLastCalledWith(expect.any(Number), {
        kinds: ["other"],
      });
      handle.close();
    });

    it("never puts a path or entry name in the payload", () => {
      const { onMetaChange, handle, emit } = start();

      emit(join(".lore", "secret-project-name", "deep.bin"));
      emit(join(".lore", "my-file.lock"));
      emit(".lore");
      vi.advanceTimersByTime(REPOSITORY_WATCH_DEBOUNCE_MS + 1);

      expect(onMetaChange).toHaveBeenCalledTimes(1);
      const strings = collectStrings(onMetaChange.mock.calls[0][1]).filter(
        (s) => s !== "kinds"
      );
      expect(strings).toEqual(["lock", "other"]);
      for (const s of strings) expect(ALL_KINDS).toContain(s);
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
