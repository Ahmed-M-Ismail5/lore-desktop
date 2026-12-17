// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  __resetRepositoryWritesForTests,
  getRepositoryWriteEpoch,
  beginRepositoryWrite,
  hasPendingRepositoryWrite,
  REPOSITORY_WRITE_INACTIVITY_MS,
  isRepositoryWriteCall,
  onRepositoryWritesIdle,
  whenRepositoryWritesIdle,
} from "./repositoryWrites";

afterEach(() => {
  __resetRepositoryWritesForTests();
  vi.useRealTimers();
});

describe("repositoryWrites", () => {
  it("changes the epoch when a write begins and ends", () => {
    const before = getRepositoryWriteEpoch();
    const write = beginRepositoryWrite({ untimed: true });
    const during = getRepositoryWriteEpoch();
    write.end();
    expect(during).not.toBe(before);
    expect(getRepositoryWriteEpoch()).not.toBe(during);
  });

  it("classifies writes, not reads or prototype names", () => {
    expect(isRepositoryWriteCall("revisionCommit")).toBe(true);
    expect(isRepositoryWriteCall("branchCreate")).toBe(true);
    expect(isRepositoryWriteCall("revisionHistory")).toBe(false);
    expect(isRepositoryWriteCall("toString")).toBe(false);
  });

  // The watcher sends these for every batch of outside edits; counting them
  // would park walks for as long as an editor or build writes.
  it("does not count watcher-driven dirty marking or status checks", () => {
    expect(isRepositoryWriteCall("fileDirty")).toBe(false);
    expect(isRepositoryWriteCall("repositoryStatus")).toBe(false);
  });

  it("is pending until every write has ended, and ending twice is harmless", () => {
    const first = beginRepositoryWrite();
    const second = beginRepositoryWrite();
    first.end();
    first.end();
    expect(hasPendingRepositoryWrite()).toBe(true);
    second.end();
    expect(hasPendingRepositoryWrite()).toBe(false);
  });

  it("notifies an idle listener once, when the last write ends", () => {
    const listener = vi.fn();
    const write = beginRepositoryWrite();
    onRepositoryWritesIdle(listener);
    expect(listener).not.toHaveBeenCalled();
    write.end();
    beginRepositoryWrite().end();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops waiting when the signal aborts", async () => {
    beginRepositoryWrite();
    const controller = new AbortController();
    const waited = whenRepositoryWritesIdle(controller.signal);
    controller.abort();
    await expect(waited).resolves.toBeUndefined();
  });

  it("releases a write that never settles after the inactivity deadline", async () => {
    vi.useFakeTimers();
    beginRepositoryWrite();
    const idle = vi.fn();
    void whenRepositoryWritesIdle().then(idle);

    await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS - 1);
    expect(hasPendingRepositoryWrite()).toBe(true);
    expect(idle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(hasPendingRepositoryWrite()).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
  });

  it("keeps an active write pending while it reports activity", async () => {
    vi.useFakeTimers();
    const write = beginRepositoryWrite();

    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS / 2);
      write.touch();
    }
    expect(hasPendingRepositoryWrite()).toBe(true);

    await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS);
    expect(hasPendingRepositoryWrite()).toBe(false);
  });

  it("does not count a released write twice when it settles later", async () => {
    vi.useFakeTimers();
    const stuck = beginRepositoryWrite();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS);
    const next = beginRepositoryWrite();
    stuck.end();
    expect(hasPendingRepositoryWrite()).toBe(true);
    next.end();
    expect(hasPendingRepositoryWrite()).toBe(false);
  });

  it("keeps an untimed write held past the inactivity window", async () => {
    vi.useFakeTimers();
    const write = beginRepositoryWrite({ untimed: true });
    await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS * 3);
    expect(hasPendingRepositoryWrite()).toBe(true);
    write.end();
    expect(hasPendingRepositoryWrite()).toBe(false);
  });
});
