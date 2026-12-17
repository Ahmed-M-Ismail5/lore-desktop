// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { NOT_A_REPOSITORY_ERROR } from "@shared/loreErrors";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createInstanceLifecycleCallbacks,
  SourceSwitchedError,
  type InstanceLifecycleDeps,
} from "../instanceLifecycle";

const PID = 4242;

let calls: string[];
let deps: InstanceLifecycleDeps;

function record(name: string) {
  return vi.fn((..._args: unknown[]) => {
    calls.push(name);
  });
}

beforeEach(() => {
  calls = [];
  deps = {
    pid: PID,
    normalizeRepositoryPath: vi.fn(async (p: string) => `canon:${p}`),
    setRepositoryPathAndInitFS: vi.fn().mockResolvedValue(true),
    setIsValidRepositoryPath: record("setValid"),
    unloadRepository: record("unload"),
    registerOpenInstance: record("register"),
    unregisterOpenInstance: record("unregister"),
    prepareMovedRepository: vi.fn(async (..._args: unknown[]) => {
      calls.push("prepare");
      return () => {
        calls.push("commit");
      };
    }),
    removeRepositoryRecords: record("remove"),
    rebuildMenuWithRecentProjects: record("menu"),
    startDeferredWatcher: record("watch"),
  };
});

describe("onInstanceMoved", () => {
  it("loads the canonical target and migrates records when the source is loaded", async () => {
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await onInstanceMoved("/src", "/dst", () => true, undefined, "canon:/src");

    expect(deps.setRepositoryPathAndInitFS).toHaveBeenCalledWith(
      "canon:/dst",
      undefined,
      true,
      expect.any(Function)
    );
    expect(deps.registerOpenInstance).toHaveBeenCalledWith(PID, "canon:/dst");
    expect(deps.prepareMovedRepository).toHaveBeenCalledWith(
      "/src",
      "canon:/dst",
      undefined,
      "canon:/src"
    );
    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(calls).toEqual([
      "prepare",
      "setValid",
      "commit",
      "register",
      "watch",
      "menu",
    ]);
  });

  it("validates the target but does not activate it when the source is no longer loaded", async () => {
    vi.mocked(deps.setRepositoryPathAndInitFS).mockRejectedValue(
      new SourceSwitchedError()
    );
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await onInstanceMoved("/src", "/dst", () => false, undefined, "canon:/src");

    expect(deps.setRepositoryPathAndInitFS).toHaveBeenCalled();
    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
    expect(deps.unregisterOpenInstance).not.toHaveBeenCalled();
    expect(calls).toEqual(["prepare", "commit", "menu"]);
    expect(deps.prepareMovedRepository).toHaveBeenCalledWith(
      "/src",
      "canon:/dst",
      undefined,
      "canon:/src"
    );
  });

  it("unloads and drops the source records when the destination is not a repository", async () => {
    vi.mocked(deps.setRepositoryPathAndInitFS).mockResolvedValue(false);
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => true, undefined, "canon:/src")
    ).rejects.toThrow(`${NOT_A_REPOSITORY_ERROR}: canon:/dst`);

    expect(calls).toEqual([
      "prepare",
      "setValid",
      "unload",
      "unregister",
      "remove",
      "menu",
    ]);
    expect(deps.unregisterOpenInstance).toHaveBeenCalledWith(PID);
    expect(deps.removeRepositoryRecords).toHaveBeenCalledWith("/src", {
      removeBackups: false,
      sourceKey: "canon:/src",
    });
    expect(deps.removeRepositoryRecords).toHaveBeenCalledOnce();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
    expect(deps.startDeferredWatcher).not.toHaveBeenCalled();
  });

  it("does not register a failing destination or touch a repository opened meanwhile", async () => {
    let loaded = true;
    vi.mocked(deps.setRepositoryPathAndInitFS).mockImplementation(async () => {
      loaded = false;
      return false;
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => loaded, undefined, "canon:/src")
    ).rejects.toThrow(`${NOT_A_REPOSITORY_ERROR}: canon:/dst`);

    expect(deps.setIsValidRepositoryPath).not.toHaveBeenCalled();
    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
    expect(calls).not.toContain("commit");
    expect(deps.removeRepositoryRecords).toHaveBeenCalledWith("/src", {
      removeBackups: false,
      sourceKey: "canon:/src",
    });
  });

  it("leaves rollback to activation and still cleans records when init throws after the path changed", async () => {
    let loaded = true;
    const failure = new Error("ENOSPC");
    vi.mocked(deps.setRepositoryPathAndInitFS).mockImplementation(async () => {
      loaded = false;
      throw failure;
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => loaded, undefined, "canon:/src")
    ).rejects.toBe(failure);

    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
    expect(deps.removeRepositoryRecords).toHaveBeenCalledWith("/src", {
      removeBackups: false,
      sourceKey: "canon:/src",
    });
  });

  it("unloads, cleans up and rethrows when the destination check throws", async () => {
    const failure = new Error("inconclusive");
    vi.mocked(deps.setRepositoryPathAndInitFS).mockRejectedValue(failure);
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => true, undefined, "canon:/src")
    ).rejects.toBe(failure);

    expect(calls).toEqual([
      "prepare",
      "unload",
      "unregister",
      "remove",
      "menu",
    ]);
    expect(deps.setIsValidRepositoryPath).not.toHaveBeenCalled();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
  });
});

describe("onInstanceMoved when the loaded repository changes mid-move", () => {
  it("does not activate the target if the source was unloaded during canonicalization", async () => {
    let loaded = true;
    vi.mocked(deps.normalizeRepositoryPath).mockImplementation(async (p) => {
      loaded = false;
      return `canon:${p}`;
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    vi.mocked(deps.setRepositoryPathAndInitFS).mockRejectedValue(
      new SourceSwitchedError()
    );

    await onInstanceMoved("/src", "/dst", () => loaded);

    expect(deps.setRepositoryPathAndInitFS).toHaveBeenCalled();
    expect(calls).toEqual(["prepare", "commit", "menu"]);
  });

  it("does not register an invalid target when the source switched during preparation", async () => {
    let loaded = true;
    vi.mocked(deps.prepareMovedRepository).mockImplementation(async () => {
      loaded = false;
      return () => {
        calls.push("commit");
      };
    });
    vi.mocked(deps.setRepositoryPathAndInitFS).mockResolvedValue(false);
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(onInstanceMoved("/src", "/dst", () => loaded)).rejects.toThrow(
      NOT_A_REPOSITORY_ERROR
    );

    expect(calls).not.toContain("commit");
    expect(deps.setIsValidRepositoryPath).not.toHaveBeenCalled();
    expect(deps.unloadRepository).not.toHaveBeenCalled();
  });

  it("does not unload a repository opened during a failing validation", async () => {
    let loaded = true;
    vi.mocked(deps.setRepositoryPathAndInitFS).mockImplementation(async () => {
      loaded = false;
      throw new Error("boom");
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(onInstanceMoved("/src", "/dst", () => loaded)).rejects.toThrow(
      "boom"
    );
    expect(calls).toEqual(["prepare", "remove", "menu"]);
  });
});

describe("onInstanceMoved when another repository opens during validation", () => {
  it("finishes setup when activation itself changes the loaded path", async () => {
    let loadedPath = "/src";
    vi.mocked(deps.setRepositoryPathAndInitFS).mockImplementation(
      async (newPath) => {
        loadedPath = newPath;
        return true;
      }
    );
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await onInstanceMoved(
      "/src",
      "/dst",
      () => loadedPath === "/src",
      undefined,
      "k"
    );

    expect(deps.setIsValidRepositoryPath).toHaveBeenCalledWith(true);
    expect(deps.registerOpenInstance).toHaveBeenCalledWith(PID, "canon:/dst");
    expect(deps.startDeferredWatcher).toHaveBeenCalledOnce();
  });

  it("still starts the watcher when open-instance registration throws", async () => {
    vi.mocked(deps.registerOpenInstance).mockImplementation(() => {
      throw new Error("SQLITE_BUSY");
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => true, undefined, "k")
    ).rejects.toThrow("SQLITE_BUSY");

    expect(deps.startDeferredWatcher).toHaveBeenCalledOnce();
  });

  it("only migrates records when a switch is detected before activation", async () => {
    vi.mocked(deps.setRepositoryPathAndInitFS).mockRejectedValue(
      new SourceSwitchedError()
    );
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await onInstanceMoved("/src", "/dst", () => true, undefined, "k");

    expect(deps.setIsValidRepositoryPath).not.toHaveBeenCalled();
    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(deps.registerOpenInstance).not.toHaveBeenCalled();
    expect(calls).toEqual(["prepare", "commit", "menu"]);
  });
});

describe("onInstanceMoved after the caller's deadline", () => {
  it("activates nothing when canonicalization finishes after the abort", async () => {
    let release!: (p: string) => void;
    vi.mocked(deps.normalizeRepositoryPath).mockReturnValue(
      new Promise<string>((resolve) => {
        release = resolve;
      })
    );
    const controller = new AbortController();
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    const pending = onInstanceMoved(
      "/src",
      "/dst",
      () => true,
      controller.signal
    );
    controller.abort();
    release("canon:/dst");

    await expect(pending).rejects.toThrow();
    expect(deps.setRepositoryPathAndInitFS).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("does not mark valid, register or migrate when the check finishes after the abort", async () => {
    let release!: (valid: boolean) => void;
    vi.mocked(deps.setRepositoryPathAndInitFS).mockReturnValue(
      new Promise<boolean>((resolve) => {
        release = resolve;
      })
    );
    const controller = new AbortController();
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    const pending = onInstanceMoved(
      "/src",
      "/dst",
      () => true,
      controller.signal
    );
    await vi.waitFor(() =>
      expect(deps.setRepositoryPathAndInitFS).toHaveBeenCalled()
    );
    controller.abort();
    release(true);

    await expect(pending).rejects.toThrow();
    expect(calls).toEqual(["prepare"]);
  });

  it("leaves state alone when the check rejects after the abort", async () => {
    const controller = new AbortController();
    vi.mocked(deps.setRepositoryPathAndInitFS).mockImplementation(async () => {
      controller.abort();
      throw new Error("late");
    });
    const { onInstanceMoved } = createInstanceLifecycleCallbacks(deps);

    await expect(
      onInstanceMoved("/src", "/dst", () => true, controller.signal)
    ).rejects.toThrow("late");
    expect(calls).toEqual(["prepare"]);
  });
});

describe("onInstanceDeleted", () => {
  it("unloads, unregisters and removes records when the source is loaded", () => {
    const { onInstanceDeleted } = createInstanceLifecycleCallbacks(deps);

    onInstanceDeleted("/gone", true, "canon:/gone");

    expect(calls).toEqual(["unload", "unregister", "remove", "menu"]);
    expect(deps.unregisterOpenInstance).toHaveBeenCalledWith(PID);
    expect(deps.removeRepositoryRecords).toHaveBeenCalledWith("/gone", {
      removeBackups: true,
      sourceKey: "canon:/gone",
    });
  });

  it("leaves the loaded repository alone but still removes records", () => {
    const { onInstanceDeleted } = createInstanceLifecycleCallbacks(deps);

    onInstanceDeleted("/gone", false, "canon:/gone");

    expect(deps.unloadRepository).not.toHaveBeenCalled();
    expect(deps.unregisterOpenInstance).not.toHaveBeenCalled();
    expect(calls).toEqual(["remove", "menu"]);
    expect(deps.removeRepositoryRecords).toHaveBeenCalledWith("/gone", {
      removeBackups: true,
      sourceKey: "canon:/gone",
    });
  });
});
