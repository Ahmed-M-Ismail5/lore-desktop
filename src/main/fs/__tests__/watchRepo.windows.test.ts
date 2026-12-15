// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isAbsolute, join, relative, resolve, sep } from "path";

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as fs from "fs";

type Listener = (event: string, fileName: string | null) => void;
interface FakeWatcher {
  path: string;
  recursive: boolean;
  listener: Listener;
  close: ReturnType<typeof vi.fn>;
  fail: (err: Error) => void;
}

const state = vi.hoisted(() => ({
  watchers: [] as FakeWatcher[],
  entries: [] as { name: string; isDirectory: () => boolean }[],
  missing: new Set<string>(),
}));
const lstat = vi.hoisted(() => vi.fn());

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    readdirSync: () => state.entries,
    watch: (
      path: string,
      options: { recursive: boolean },
      listener: Listener
    ) => {
      if (state.missing.has(path)) throw new Error(`ENOENT: ${path}`);
      const errorHandlers: ((err: Error) => void)[] = [];
      const watcher = {
        path,
        recursive: options.recursive,
        listener,
        close: vi.fn(),
        fail: (err: Error) => errorHandlers.forEach((handler) => handler(err)),
      };
      state.watchers.push(watcher);
      return {
        on: (event: string, handler: (err: Error) => void) => {
          if (event === "error") errorHandlers.push(handler);
        },
        close: watcher.close,
      };
    },
    promises: { ...actual.promises, lstat },
  };
});
vi.mock("electron-log", () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const { MAX_MUTABLE_WATCH_ATTEMPTS, WATCH_RESTART_DELAY_MS, watchRepo } =
  await import("../watchRepo");

const REPO = resolve("/repo");
const dir = (name: string) => ({ name, isDirectory: () => true });
const file = (name: string) => ({ name, isDirectory: () => false });
const at = (path: string) => state.watchers.find((w) => w.path === path);
const openAt = (path: string) =>
  state.watchers.filter(
    (w) => w.path === path && w.close.mock.calls.length === 0
  );
const MUTABLE = join(REPO, ".lore", "mutable");
const folderStat = {
  isDirectory: () => true,
  isFile: () => false,
  isSymbolicLink: () => false,
  mtimeMs: 0,
  size: 0,
};
const originalPlatform = process.platform;

// Delivers a write to every open watcher that would see it: a recursive one on
// any ancestor, a shallow one only on the parent folder, as ReadDirectoryChangesW
// does without bWatchSubtree.
const writeAt = (event: string, repoRelative: string) => {
  const full = join(REPO, repoRelative);
  for (const w of state.watchers) {
    if (w.close.mock.calls.length > 0) continue;
    const name = relative(w.path, full);
    if (!name || name.startsWith("..") || isAbsolute(name)) continue;
    if (!w.recursive && name.includes(sep)) continue;
    w.listener(event, name);
  }
};

// The .lore writes the Lore CLI (0.12) makes for an outside commit: objects and
// branch state go below .lore/immutable and .lore/mutable/index/<xx>/, and every
// mutable write replaces .lore/mutable/epoch through epoch.new.
const nestedIndexWrites = () => {
  writeAt("rename", join(".lore", "immutable", "objects", "ab", "cdef"));
  writeAt("rename", join(".lore", "mutable", "index", "3f", "a1b2"));
  writeAt("change", join(".lore", "mutable", "index", "3f", "a1b2"));
};
const epochReplace = () => {
  writeAt("rename", join(".lore", "mutable", "epoch.new"));
  writeAt("change", join(".lore", "mutable", "epoch.new"));
  writeAt("rename", join(".lore", "mutable", "epoch"));
};

describe("watchRepo on Windows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.watchers = [];
    state.entries = [dir(".lore"), dir("Content"), dir("Docs"), file("a.txt")];
    state.missing = new Set();
    lstat.mockReset();
    Object.defineProperty(process, "platform", { value: "win32" });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    vi.useRealTimers();
  });

  it("watches top-level folders recursively, never .lore", () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    expect(at(REPO)).toMatchObject({ recursive: false });
    expect(at(join(REPO, "Content"))).toMatchObject({ recursive: true });
    expect(at(join(REPO, "Docs"))).toMatchObject({ recursive: true });
    expect(at(join(REPO, "a.txt"))).toBeUndefined();
    const lore = state.watchers.filter((w) => w.path.includes(".lore"));
    expect(lore.map((w) => w.path)).toEqual([join(REPO, ".lore", "mutable")]);
    expect(lore.every((w) => !w.recursive)).toBe(true);
    handle.close();
  });

  it("attaches a recursive watcher to a new top-level folder and drops a removed one", async () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    lstat.mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 0,
    });
    at(REPO)!.listener("rename", "Plugins");
    await vi.advanceTimersByTimeAsync(0);
    expect(at(join(REPO, "Plugins"))).toMatchObject({ recursive: true });

    lstat.mockRejectedValue(new Error("ENOENT"));
    const docs = at(join(REPO, "Docs"))!;
    at(REPO)!.listener("rename", "Docs");
    await vi.advanceTimersByTimeAsync(0);
    expect(docs.close).toHaveBeenCalled();
    handle.close();
  });

  it("reports names from a top-level watcher relative to the repository", async () => {
    const onChanges = vi.fn();
    lstat.mockResolvedValue({
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 1,
    });
    const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());

    at(join(REPO, "Content"))!.listener("change", join("Maps", "a.umap"));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onChanges).toHaveBeenCalledTimes(1);
    const { added, modified } = onChanges.mock.calls[0][0];
    expect([...added, ...modified]).toEqual([
      join(REPO, "Content", "Maps", "a.umap"),
    ]);
    handle.close();
  });

  it("signals a metadata change for .lore/mutable writes", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

    at(join(REPO, ".lore", "mutable"))!.listener("change", "index");
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("does not see nested index writes, but detects the epoch an outside commit replaces", async () => {
    const onMeta = vi.fn();
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [".lore"], onChanges, onMeta, vi.fn());

    nestedIndexWrites();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).not.toHaveBeenCalled();

    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).toHaveBeenCalledTimes(1);
    expect(onMeta.mock.calls[0][1]).toMatchObject({ kinds: ["other"] });
    expect(onChanges).not.toHaveBeenCalled();
    handle.close();
  });

  // A switch rewrites no index entry the shallow watchers could see.
  it("detects an outside branch switch from its epoch replacement alone", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  describe("a deleted and recreated metadata folder", () => {
    const deleteMetadata = async () => {
      lstat.mockRejectedValue(new Error("ENOENT"));
      state.missing.add(MUTABLE);
      at(REPO)!.listener("rename", ".lore");
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    };
    const recreateMetadata = async () => {
      lstat.mockResolvedValue(folderStat);
      at(REPO)!.listener("rename", ".lore");
      await vi.advanceTimersByTimeAsync(0);
    };

    it("reports an epoch replaced after the metadata and mutable folders come back", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());
      const original = at(MUTABLE)!;

      await deleteMetadata();
      expect(original.close).toHaveBeenCalled();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      expect(openAt(MUTABLE)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();

      epochReplace();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

      expect(onMeta).toHaveBeenCalledTimes(1);
      expect(onMeta.mock.calls[0][1]).toMatchObject({ kinds: ["other"] });
      handle.close();
    });

    it("watches a mutable folder that is already there at once", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

      await deleteMetadata();
      state.missing.delete(MUTABLE);
      await recreateMetadata();
      expect(openAt(MUTABLE)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();

      epochReplace();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      expect(onMeta).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("replaces a stale mutable watcher when the folder reappears", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const original = at(MUTABLE)!;

      await recreateMetadata();

      expect(original.close).toHaveBeenCalled();
      expect(openAt(MUTABLE)).toHaveLength(1);
      expect(openAt(MUTABLE)[0]).not.toBe(original);
      handle.close();
    });

    it("reports a meta change when a late mutable watcher attaches", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

      expect(onMeta).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("stops retrying when the mutable folder never appears", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(
        WATCH_RESTART_DELAY_MS * (MAX_MUTABLE_WATCH_ATTEMPTS + 1)
      );
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS * 5);

      expect(openAt(MUTABLE)).toHaveLength(0);
      handle.close();
    });

    it("stops retrying once closed", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      handle.close();
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS * 2);

      expect(openAt(MUTABLE)).toHaveLength(0);
    });
  });

  it("re-watches the mutable folder after its watcher errors, leaving the others running", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());
    const original = at(MUTABLE)!;
    const content = at(join(REPO, "Content"))!;

    original.fail(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    onMeta.mockClear();

    expect(original.close).toHaveBeenCalled();
    expect(content.close).not.toHaveBeenCalled();
    expect(openAt(MUTABLE)).toHaveLength(1);
    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("rescans only the overflowed top-level folder when idle", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      vi.fn(),
      onOverflow,
      () => false
    );

    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(
      join(REPO, "Content"),
      true
    );
    handle.close();
  });

  it("treats an overflow during Desktop's own Lore writes as a metadata change", async () => {
    const onMeta = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => true
    );

    at(REPO)!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).not.toHaveBeenCalled();
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("rescans a tree folder that overflows during Desktop's own Lore writes", async () => {
    const onOverflow = vi.fn();
    const onMeta = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => true
    );

    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(
      join(REPO, "Content"),
      true
    );
    expect(onMeta).not.toHaveBeenCalled();
    handle.close();
  });

  it("treats a dropped-events overflow of a metadata watcher as a metadata change", async () => {
    const onMeta = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => false
    );

    at(join(REPO, ".lore", "mutable"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).not.toHaveBeenCalled();
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("widens a narrow overflow to cover paths already pending elsewhere", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      vi.fn(),
      onOverflow,
      () => false
    );

    at(join(REPO, "Docs"))!.listener("change", join("Guides", "a.md"));
    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(REPO, false);
    handle.close();
  });

  it("does not attach a watcher for an entry that appears after close", async () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
    lstat.mockResolvedValue({ isDirectory: () => true });

    at(REPO)!.listener("rename", "Late");
    handle.close();
    await vi.advanceTimersByTimeAsync(0);

    expect(at(join(REPO, "Late"))).toBeUndefined();
  });

  it("keeps the event type from a top-level watcher, so only a folder that appeared is added", async () => {
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
    const now = Date.now();
    lstat.mockImplementation(async (path: string) => ({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      mtimeMs: now,
      size: 0,
      birthtimeMs: path.endsWith("Existing") ? 1 : now,
      ctimeMs: now,
    }));

    writeAt("change", join("Content", "Existing"));
    writeAt("rename", join("Content", "Appeared"));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(onChanges).toHaveBeenCalledTimes(1);
    expect(onChanges.mock.calls[0][0]).toEqual({
      added: [join(REPO, "Content", "Appeared")],
      modified: [],
      deleted: [],
    });
    handle.close();
  });

  it("keeps one recursive repository watcher off Windows", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    expect(state.watchers).toHaveLength(1);
    expect(state.watchers[0]).toMatchObject({ path: REPO, recursive: true });
    handle.close();
  });

  it("closes every watcher", () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
    handle.close();
    expect(state.watchers.every((w) => w.close.mock.calls.length > 0)).toBe(
      true
    );
  });
});
