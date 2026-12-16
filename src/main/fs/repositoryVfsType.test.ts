// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  LoreEventTag,
  LoreRepositoryInstanceVfs,
} from "@lore-vcs/sdk/types/enums";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  __reopenVfsTypeReadsForTests,
  clearLoadedVfsTypeRead,
  loadedVfsType,
  readRepositoryVfsType,
  refreshLoadedVfsTypeRead,
  VFS_TYPE_READ_TIMEOUT_MS,
  closeVfsTypeReadsWithin,
} from "./repositoryVfsType";

const { repositoryInstanceList } = vi.hoisted(() => ({
  repositoryInstanceList: vi.fn(),
}));

vi.mock("@lore-vcs/sdk", () => ({ lore: { repositoryInstanceList } }));

function withEvents(events: Array<{ tag: number; data?: unknown }>) {
  repositoryInstanceList.mockReturnValue({
    asyncIter: async function* () {
      yield* events;
    },
  });
}

beforeEach(() => {
  __reopenVfsTypeReadsForTests();
});

describe("readRepositoryVfsType", () => {
  it("returns the matching instance's vfsType on a clean complete", async () => {
    withEvents([
      {
        tag: LoreEventTag.REPOSITORY_INSTANCE,
        data: { path: "/repos/game", vfsType: LoreRepositoryInstanceVfs.SWFS },
      },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);

    expect(await readRepositoryVfsType("/repos/game")).toBe(
      LoreRepositoryInstanceVfs.SWFS
    );
  });

  it("ignores another instance's entry", async () => {
    withEvents([
      {
        tag: LoreEventTag.REPOSITORY_INSTANCE,
        data: { path: "/repos/other", vfsType: LoreRepositoryInstanceVfs.FUSE },
      },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);

    expect(await readRepositoryVfsType("/repos/game")).toBe(
      LoreRepositoryInstanceVfs.UNKNOWN
    );
  });

  it("is UNKNOWN when the call completes with an error", async () => {
    withEvents([
      {
        tag: LoreEventTag.REPOSITORY_INSTANCE,
        data: { path: "/repos/game", vfsType: LoreRepositoryInstanceVfs.SWFS },
      },
      { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
    ]);

    expect(await readRepositoryVfsType("/repos/game")).toBe(
      LoreRepositoryInstanceVfs.UNKNOWN
    );
  });

  // Never propagates: nothing decides admission on the VFS type.
  it("is UNKNOWN when the SDK call throws", async () => {
    repositoryInstanceList.mockImplementation(() => {
      throw new Error("boom");
    });

    expect(await readRepositoryVfsType("/repos/game")).toBe(
      LoreRepositoryInstanceVfs.UNKNOWN
    );
  });

  it("matches case-insensitively on Windows only", async () => {
    const original = process.platform;
    const upper = "/repos/GAME";
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      withEvents([
        {
          tag: LoreEventTag.REPOSITORY_INSTANCE,
          data: { path: upper, vfsType: LoreRepositoryInstanceVfs.FUSE },
        },
        { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
      ]);
      expect(await readRepositoryVfsType("/repos/game")).toBe(
        LoreRepositoryInstanceVfs.FUSE
      );

      Object.defineProperty(process, "platform", { value: "linux" });
      withEvents([
        {
          tag: LoreEventTag.REPOSITORY_INSTANCE,
          data: { path: upper, vfsType: LoreRepositoryInstanceVfs.FUSE },
        },
        { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
      ]);
      expect(await readRepositoryVfsType("/repos/game")).toBe(
        LoreRepositoryInstanceVfs.UNKNOWN
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  // A stream that stays silent until the test ends it, like a wedged service.
  function withHangingStream(): () => void {
    let end: () => void = () => {};
    const ended = new Promise<IteratorResult<never>>((resolve) => {
      end = () => resolve({ done: true, value: undefined as never });
    });
    repositoryInstanceList.mockReturnValue({
      asyncIter: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => ended }),
      }),
    });
    return end;
  }

  it("is UNKNOWN when the SDK never completes", async () => {
    vi.useFakeTimers();
    const end = withHangingStream();
    try {
      const read = readRepositoryVfsType("/repos/game");
      await vi.advanceTimersByTimeAsync(VFS_TYPE_READ_TIMEOUT_MS);
      expect(await read).toBe(LoreRepositoryInstanceVfs.UNKNOWN);
    } finally {
      end();
      vi.useRealTimers();
    }
  });

  it("counts a timed-out instance list as running until the native call ends", async () => {
    vi.useFakeTimers();
    const end = withHangingStream();
    try {
      const read = readRepositoryVfsType("/repos/game");
      await vi.advanceTimersByTimeAsync(VFS_TYPE_READ_TIMEOUT_MS);
      await read;

      const whileHanging = closeVfsTypeReadsWithin(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await whileHanging).toBe(false);

      const afterEnd = closeVfsTypeReadsWithin(1_000);
      end();
      expect(await afterEnd).toBe(true);
    } finally {
      end();
      vi.useRealTimers();
    }
  });

  it("starts no new instance list while an earlier one is hung", async () => {
    vi.useFakeTimers();
    const end = withHangingStream();
    try {
      const first = readRepositoryVfsType("/repos/game");
      await vi.advanceTimersByTimeAsync(VFS_TYPE_READ_TIMEOUT_MS);
      await first;
      repositoryInstanceList.mockClear();

      expect(await readRepositoryVfsType("/repos/game")).toBe(
        LoreRepositoryInstanceVfs.UNKNOWN
      );
      expect(repositoryInstanceList).not.toHaveBeenCalled();

      end();
      await vi.advanceTimersByTimeAsync(0);
      withEvents([
        {
          tag: LoreEventTag.REPOSITORY_INSTANCE,
          data: {
            path: "/repos/game",
            vfsType: LoreRepositoryInstanceVfs.FUSE,
          },
        },
        { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
      ]);
      expect(await readRepositoryVfsType("/repos/game")).toBe(
        LoreRepositoryInstanceVfs.FUSE
      );
    } finally {
      end();
      vi.useRealTimers();
    }
  });

  it("starts no instance list once quit has started, and still waits for a running one", async () => {
    vi.useFakeTimers();
    const end = withHangingStream();
    try {
      void readRepositoryVfsType("/repos/game");
      await vi.advanceTimersByTimeAsync(0);
      const drained = closeVfsTypeReadsWithin(1_000);
      repositoryInstanceList.mockClear();

      expect(await readRepositoryVfsType("/repos/game")).toBe(
        LoreRepositoryInstanceVfs.UNKNOWN
      );
      expect(repositoryInstanceList).not.toHaveBeenCalled();

      end();
      expect(await drained).toBe(true);
    } finally {
      end();
      vi.useRealTimers();
    }
  });

  it("is idle when no instance list is running", async () => {
    withEvents([{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }]);
    await readRepositoryVfsType("/repos/game");

    expect(await closeVfsTypeReadsWithin(0)).toBe(true);
  });

  it("matches an instance listed under a symlinked spelling", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfs-type-"));
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, "junction");
    try {
      withEvents([
        {
          tag: LoreEventTag.REPOSITORY_INSTANCE,
          data: { path: link, vfsType: LoreRepositoryInstanceVfs.SWFS },
        },
        { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
      ]);
      expect(await readRepositoryVfsType(real)).toBe(
        LoreRepositoryInstanceVfs.SWFS
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loaded repository read", () => {
  const listing = (vfsType: LoreRepositoryInstanceVfs) => ({
    asyncIter: async function* () {
      yield {
        tag: LoreEventTag.REPOSITORY_INSTANCE,
        data: { path: "/repos/game", vfsType },
      };
      yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
    },
  });

  beforeEach(() => {
    clearLoadedVfsTypeRead();
    repositoryInstanceList.mockReset();
  });

  it("answers for the loaded repository", async () => {
    repositoryInstanceList.mockReturnValue(
      listing(LoreRepositoryInstanceVfs.SWFS)
    );
    refreshLoadedVfsTypeRead("/repos/game");

    expect(await loadedVfsType()).toEqual({
      repositoryPath: "/repos/game",
      vfsType: LoreRepositoryInstanceVfs.SWFS,
    });
  });

  it("reuses a running read of the same path", async () => {
    repositoryInstanceList.mockReturnValue(
      listing(LoreRepositoryInstanceVfs.SWFS)
    );
    refreshLoadedVfsTypeRead("/repos/game");
    refreshLoadedVfsTypeRead("/repos/game");
    await loadedVfsType();

    expect(repositoryInstanceList).toHaveBeenCalledTimes(1);
  });

  it("reuses a read that found the type", async () => {
    repositoryInstanceList.mockReturnValue(
      listing(LoreRepositoryInstanceVfs.SWFS)
    );
    refreshLoadedVfsTypeRead("/repos/game");
    await loadedVfsType();
    refreshLoadedVfsTypeRead("/repos/game");

    expect(repositoryInstanceList).toHaveBeenCalledTimes(1);
  });

  it("reads again after UNKNOWN", async () => {
    repositoryInstanceList.mockReturnValueOnce(
      listing(LoreRepositoryInstanceVfs.UNKNOWN)
    );
    repositoryInstanceList.mockReturnValueOnce(
      listing(LoreRepositoryInstanceVfs.FUSE)
    );
    refreshLoadedVfsTypeRead("/repos/game");
    await loadedVfsType();
    refreshLoadedVfsTypeRead("/repos/game");

    expect(await loadedVfsType()).toEqual({
      repositoryPath: "/repos/game",
      vfsType: LoreRepositoryInstanceVfs.FUSE,
    });
    expect(repositoryInstanceList).toHaveBeenCalledTimes(2);
  });

  it("gives no answer once another repository is loaded during the read", async () => {
    repositoryInstanceList.mockReturnValue(
      listing(LoreRepositoryInstanceVfs.SWFS)
    );
    refreshLoadedVfsTypeRead("/repos/game");
    const answer = loadedVfsType();
    refreshLoadedVfsTypeRead("/repos/other");

    expect(await answer).toEqual({
      repositoryPath: "",
      vfsType: LoreRepositoryInstanceVfs.UNKNOWN,
    });
  });

  it("gives no answer with nothing loaded", async () => {
    expect(await loadedVfsType()).toEqual({
      repositoryPath: "",
      vfsType: LoreRepositoryInstanceVfs.UNKNOWN,
    });
  });
});
