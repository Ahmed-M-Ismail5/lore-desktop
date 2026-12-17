// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acceptPendingWrite,
  drainConflictFileWrites,
  endConflictWriteSession,
  enqueueFileWrite,
  getConflictWriteSession,
  getFileWriteRevision,
  hasUnsavedWrite,
  invalidateFileWrites,
  markWriteUnsaved,
  resumeConflictFileWrites,
  retryFailedWrite,
} from "./conflictFileWriteQueue";

const deferred = () => {
  let resolve!: (size: number) => void;
  const promise = new Promise<number>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("conflictFileWriteQueue", () => {
  afterEach(() => {
    resumeConflictFileWrites("repo");
    resumeConflictFileWrites("other");
  });

  it("cancels a queued save and waits for the in-flight one when draining", async () => {
    const first = deferred();
    const writes: string[] = [];
    const a = enqueueFileWrite("repo", "a.txt", () => {
      writes.push("first");
      return first.promise;
    });
    const b = enqueueFileWrite("repo", "a.txt", () => {
      writes.push("second");
      return Promise.resolve(2);
    });

    let drained = false;
    const drain = drainConflictFileWrites("repo").then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    first.resolve(1);
    await drain;

    expect(await a).toMatchObject({ size: 1, isLatest: false });
    expect(await b).toBeNull();
    expect(writes).toEqual(["first"]);
  });

  it("accepts new saves after a drain", async () => {
    await drainConflictFileWrites("repo");
    resumeConflictFileWrites("repo");
    const saved = await enqueueFileWrite("repo", "b.txt", () =>
      Promise.resolve(3)
    );
    expect(saved).toMatchObject({ size: 3, isLatest: true });
  });

  it("only drains the given repository", async () => {
    const first = deferred();
    enqueueFileWrite("other", "c.txt", () => first.promise);
    const queued = enqueueFileWrite("other", "c.txt", () => Promise.resolve(2));
    await drainConflictFileWrites("repo");
    first.resolve(1);
    expect(await queued).toMatchObject({ size: 2, isLatest: true });
  });

  it("stops reporting pending saves as latest once the file is invalidated", async () => {
    const write = deferred();
    const pending = enqueueFileWrite("repo", "c.txt", () => write.promise);
    invalidateFileWrites("repo", "c.txt");
    write.resolve(1);
    expect(await pending).toMatchObject({ size: 1, isLatest: false });
  });

  it("orders a later save after one already in flight", async () => {
    const first = deferred();
    const order: string[] = [];
    void enqueueFileWrite("repo", "d.txt", () => {
      order.push("first");
      return first.promise;
    });
    const second = enqueueFileWrite("repo", "d.txt", () => {
      order.push("second");
      return Promise.resolve(2);
    });
    await Promise.resolve();
    expect(order).toEqual(["first"]);
    first.resolve(1);
    expect(await second).toMatchObject({ size: 2, isLatest: true });
  });

  it("rejects saves enqueued after a drain until resumed", async () => {
    await drainConflictFileWrites("repo-s");
    const write = vi.fn(() => Promise.resolve(1));
    expect(await enqueueFileWrite("repo-s", "e.txt", write)).toBeNull();
    expect(write).not.toHaveBeenCalled();
    resumeConflictFileWrites("repo-s");
    expect(await enqueueFileWrite("repo-s", "e.txt", write)).toMatchObject({
      size: 1,
      isLatest: true,
    });
  });

  it("keeps rejecting saves from an ended session after resuming", async () => {
    const session = getConflictWriteSession("repo-e");
    endConflictWriteSession("repo-e");
    const write = vi.fn(() => Promise.resolve(1));
    expect(
      await enqueueFileWrite("repo-e", "f.txt", write, session)
    ).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(hasUnsavedWrite("repo-e", "f.txt")).toBe(false);
    expect(
      await enqueueFileWrite(
        "repo-e",
        "f.txt",
        write,
        getConflictWriteSession("repo-e")
      )
    ).toMatchObject({ size: 1, isLatest: true });
  });

  it("replays the save requested last even if an older one is cancelled later", async () => {
    const a = deferred();
    const pa = enqueueFileWrite("repo-r", "f.txt", () => a.promise);
    const retryB = vi.fn();
    const pb = enqueueFileWrite(
      "repo-r",
      "f.txt",
      async () => 1,
      undefined,
      retryB
    );
    const drain = drainConflictFileWrites("repo-r");
    const retryC = vi.fn();
    await enqueueFileWrite("repo-r", "f.txt", async () => 1, undefined, retryC);
    a.resolve(1);
    await drain;
    await pa;
    expect(await pb).toBeNull();
    resumeConflictFileWrites("repo-r");
    expect(retryB).not.toHaveBeenCalled();
    expect(retryC).toHaveBeenCalledTimes(1);
  });

  it("drops rejected saves when the session ends", async () => {
    await drainConflictFileWrites("repo-s");
    const retry = vi.fn();
    await enqueueFileWrite("repo-s", "f.txt", async () => 1, undefined, retry);
    endConflictWriteSession("repo-s");
    resumeConflictFileWrites("repo-s");
    expect(retry).not.toHaveBeenCalled();
  });

  it("marks an in-flight save as not latest once invalidated", async () => {
    const w = deferred();
    const p = enqueueFileWrite("repo-i", "f.txt", () => w.promise);
    invalidateFileWrites("repo-i", "f.txt");
    w.resolve(3);
    expect(await p).toMatchObject({ size: 3, isLatest: false });
  });

  it("does not replay a retry invalidated before resume", async () => {
    await drainConflictFileWrites("repo-v");
    const retry = vi.fn();
    await enqueueFileWrite("repo-v", "f.txt", async () => 1, undefined, retry);
    invalidateFileWrites("repo-v", "f.txt");
    resumeConflictFileWrites("repo-v");
    expect(retry).not.toHaveBeenCalled();
  });

  it("replays a retry after Unresolve but without finalizing", async () => {
    await drainConflictFileWrites("repo-u");
    const retry = vi.fn();
    await enqueueFileWrite("repo-u", "f.txt", async () => 1, undefined, retry);
    invalidateFileWrites("repo-u", "f.txt", { contentUnchanged: true });
    resumeConflictFileWrites("repo-u");
    expect(retry).toHaveBeenCalledWith(false);
  });

  it("advances the revision on each invalidation", () => {
    const before = getFileWriteRevision("repo-r", "f.txt");
    invalidateFileWrites("repo-r", "f.txt");
    expect(getFileWriteRevision("repo-r", "f.txt")).toBe(before + 1);
  });

  it("reports a write as unsaved until the latest save succeeds", async () => {
    const d = deferred();
    const p = enqueueFileWrite("repo-u", "f.txt", () => d.promise);
    expect(hasUnsavedWrite("repo-u", "f.txt")).toBe(true);
    d.resolve(1);
    await p;
    expect(hasUnsavedWrite("repo-u", "f.txt")).toBe(false);
  });

  it("clears the unsaved flag when Unresolve invalidated only finalization", async () => {
    const d = deferred();
    const p = enqueueFileWrite("repo-c", "f.txt", () => d.promise);
    invalidateFileWrites("repo-c", "f.txt", { contentUnchanged: true });
    d.resolve(1);
    expect(await p).toMatchObject({ size: 1, isLatest: false });
    expect(hasUnsavedWrite("repo-c", "f.txt")).toBe(false);
  });

  it("reports the current content as written when Unresolve revoked finalization", async () => {
    const d = deferred();
    const p = enqueueFileWrite("repo-w", "f.txt", () => d.promise);
    invalidateFileWrites("repo-w", "f.txt", { contentUnchanged: true });
    d.resolve(1);
    expect(await p).toEqual({
      size: 1,
      isLatest: false,
      wroteCurrentContent: true,
      acceptedWhilePending: false,
    });
  });

  it("finalizes a save invalidated by Unresolve when Accept All came before it finished", async () => {
    const d = deferred();
    const p = enqueueFileWrite("repo-a", "f.txt", () => d.promise);
    invalidateFileWrites("repo-a", "f.txt", { contentUnchanged: true });
    acceptPendingWrite("repo-a", "f.txt");
    d.resolve(1);
    expect(await p).toMatchObject({
      isLatest: false,
      acceptedWhilePending: true,
    });
  });

  it("drops the acceptance when a later invalidation supersedes it", async () => {
    const d = deferred();
    const p = enqueueFileWrite("repo-a2", "f.txt", () => d.promise);
    acceptPendingWrite("repo-a2", "f.txt");
    invalidateFileWrites("repo-a2", "f.txt", { contentUnchanged: true });
    d.resolve(1);
    expect(await p).toMatchObject({ acceptedWhilePending: false });
  });

  it("keeps a write unsaved when the save fails", async () => {
    await enqueueFileWrite("repo-f", "f.txt", () =>
      Promise.reject(new Error("fail"))
    ).catch(() => undefined);
    expect(hasUnsavedWrite("repo-f", "f.txt")).toBe(true);
  });

  it("clears the unsaved flag when Unresolve only revoked finalization", async () => {
    const w = deferred();
    markWriteUnsaved("repo-n", "f.txt");
    const p = enqueueFileWrite("repo-n", "f.txt", () => w.promise);
    invalidateFileWrites("repo-n", "f.txt", { contentUnchanged: true });
    w.resolve(3);
    expect(await p).toMatchObject({ size: 3, isLatest: false });
    expect(hasUnsavedWrite("repo-n", "f.txt")).toBe(false);
  });

  it("retries a failed latest save, but not while one is pending", async () => {
    const retry = vi.fn();
    const failing = enqueueFileWrite(
      "repo",
      "r.txt",
      () => Promise.reject(new Error("disk")),
      undefined,
      retry
    );
    await expect(failing).rejects.toThrow("disk");
    const pending = deferred();
    expect(retryFailedWrite("repo", "r.txt")).toBe(true);
    expect(retry).toHaveBeenCalledWith(true, true);
    expect(retryFailedWrite("repo", "r.txt")).toBe(false);
    const inflight = enqueueFileWrite("repo", "p.txt", () => pending.promise);
    expect(retryFailedWrite("repo", "p.txt")).toBe(false);
    pending.resolve(1);
    await inflight;
  });
});
