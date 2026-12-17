// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  beginUnloadHandoff,
  cancelDeferredUnload,
  unloadWhenWritesSettle,
} from "../deferredRepositoryUnload";
import {
  __resetRepositoryWritesForTests,
  beginRepositoryWrite,
} from "../repositoryWrites";

function harness(initialBusy: boolean) {
  let busy = initialBusy;
  let listener: (() => void) | undefined;
  const unload = vi.fn();
  const start = () =>
    unloadWhenWritesSettle({
      isWriteInFlight: () => busy,
      subscribe: (l) => {
        listener = l;
        return () => {
          listener = undefined;
        };
      },
      unload,
    });
  return {
    unload,
    start,
    settle: () => {
      busy = false;
      listener?.();
    },
  };
}

describe("unloadWhenWritesSettle", () => {
  beforeEach(() => {
    __resetRepositoryWritesForTests();
  });

  it("unloads at once when nothing is in flight", () => {
    const h = harness(false);
    h.start();
    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("waits for a thunk-level write to settle", () => {
    const h = harness(true);
    h.start();
    expect(h.unload).not.toHaveBeenCalled();

    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("waits for an in-flight invoke write", () => {
    const h = harness(false);
    const write = beginRepositoryWrite();
    h.start();
    expect(h.unload).not.toHaveBeenCalled();

    write.end();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("unloads once even if both signals fire", () => {
    const h = harness(true);
    const write = beginRepositoryWrite();
    h.start();

    write.end();
    expect(h.unload).not.toHaveBeenCalled();
    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("does not unload a repository that mounted again while waiting", () => {
    const h = harness(true);
    h.start();

    cancelDeferredUnload();
    h.settle();

    expect(h.unload).not.toHaveBeenCalled();
  });

  it("re-arms a cancelled unload when the handoff fails", () => {
    const h = harness(true);
    h.start();

    beginUnloadHandoff().restore();
    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("re-arms after two overlapping handoffs both fail", () => {
    const h = harness(true);
    h.start();

    const b = beginUnloadHandoff();
    const c = beginUnloadHandoff();
    b.restore();
    c.restore();
    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("does not re-arm once a handoff succeeded", () => {
    const h = harness(true);
    h.start();

    const b = beginUnloadHandoff();
    const c = beginUnloadHandoff();
    b.commit();
    c.restore();
    h.settle();

    expect(h.unload).not.toHaveBeenCalled();
  });

  it("does not restore an unload a mount cancelled", () => {
    const h = harness(true);
    h.start();

    const b = beginUnloadHandoff();
    cancelDeferredUnload();
    b.restore();
    h.settle();

    expect(h.unload).not.toHaveBeenCalled();
  });
});

describe("beginUnloadHandoff rollback", () => {
  beforeEach(() => {
    __resetRepositoryWritesForTests();
    cancelDeferredUnload();
  });

  it("keeps the unload waiting for the write after a late activation is undone", () => {
    const h = harness(true);
    h.start();
    const handoff = beginUnloadHandoff();

    expect(handoff.rollback()).toBe(true);
    expect(h.unload).not.toHaveBeenCalled();

    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("keeps an unload queued after the handoff began", () => {
    const h = harness(true);
    const handoff = beginUnloadHandoff();
    h.start();

    expect(handoff.rollback()).toBe(true);
    expect(h.unload).not.toHaveBeenCalled();

    h.settle();

    expect(h.unload).toHaveBeenCalledTimes(1);
  });

  it("reports nothing parked when the unload already ran", () => {
    expect(beginUnloadHandoff().rollback()).toBe(false);
  });
});

describe("beginUnloadHandoff scoping", () => {
  beforeEach(() => {
    __resetRepositoryWritesForTests();
    cancelDeferredUnload();
  });

  it("drops an unload queued mid-handoff once the activation commits", () => {
    const h = harness(true);
    const handoff = beginUnloadHandoff();
    h.start();
    handoff.commit();

    h.settle();

    expect(h.unload).not.toHaveBeenCalled();
  });

  it("holds activation until the parked write settles", async () => {
    const h = harness(true);
    h.start();
    const handoff = beginUnloadHandoff();
    let ready = false;
    let waited: boolean | undefined;
    void handoff.writesSettled().then((w) => {
      ready = true;
      waited = w;
    });
    await Promise.resolve();
    expect(ready).toBe(false);

    h.settle();
    await Promise.resolve();

    expect(ready).toBe(true);
    expect(waited).toBe(true);
  });

  it("reports no wait when no unload is parked", async () => {
    const handoff = beginUnloadHandoff();
    expect(await handoff.writesSettled()).toBe(false);
  });

  it("waits for a write counter when no unload is parked", async () => {
    const write = beginRepositoryWrite({ untimed: true });
    const handoff = beginUnloadHandoff();
    let ready = false;
    void handoff.writesSettled(() => false).then(() => (ready = true));
    await Promise.resolve();
    expect(ready).toBe(false);
    write.end();
    await Promise.resolve();
    await Promise.resolve();
    expect(ready).toBe(true);
    handoff.commit();
  });
});
