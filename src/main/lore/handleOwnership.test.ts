// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createHandleOwnership, requiredHandle } from "./handleOwnership";

describe("requiredHandle", () => {
  it.each([
    ["storageClose", "handle", "store"],
    ["storageGet", "handle", "store"],
    ["revisionTreeLoad", "store", "store"],
    ["revisionGraphBranchList", "store", "store"],
    ["revisionGraphBranchResolve", "store", "store"],
    ["revisionTreeListChildren", "handle", "tree"],
    ["revisionTreeClose", "handle", "tree"],
    ["revisionTreeNodeInfo", "handle", "tree"],
    ["revisionTreeResolvePath", "handle", "tree"],
  ])("%s reads %s as a %s handle", (call, field, kind) => {
    expect(requiredHandle(call, { [field]: { handleId: 7 } })).toEqual({
      kind,
      handleId: 7,
    });
  });

  it("returns an unusable id for malformed args so the caller refuses", () => {
    expect(requiredHandle("storageClose", undefined)).toEqual({
      kind: "store",
      handleId: undefined,
    });
  });

  it("names no handle for other commands, including storageOpen", () => {
    expect(requiredHandle("storageOpen", { handle: { handleId: 1 } })).toBe(
      undefined
    );
    expect(requiredHandle("branchList", {})).toBe(undefined);
  });
});

describe("createHandleOwnership", () => {
  const live = (o: ReturnType<typeof createHandleOwnership>, id = 1) =>
    o.begin(id, { once: vi.fn(), on: vi.fn() });

  it("owns only what was issued to that owner and kind", () => {
    const o = createHandleOwnership();
    expect(o.issue(1, "store", 5, live(o))).toBe(true);
    expect(o.owns(1, { kind: "store", handleId: 5 })).toBe(true);
    expect(o.owns(2, { kind: "store", handleId: 5 })).toBe(false);
    expect(o.owns(1, { kind: "tree", handleId: 5 })).toBe(false);
    expect(o.owns(1, { kind: "store", handleId: "5" })).toBe(false);
    expect(o.owns(1, { kind: "store", handleId: NaN })).toBe(false);
  });

  it("reports a store as backing a tree until the tree is released", () => {
    const o = createHandleOwnership();
    const lifetime = live(o);
    o.issue(1, "store", 2, lifetime);
    o.issue(1, "tree", 3, lifetime, 2);
    expect(o.hasDependentTree(2)).toBe(true);
    expect(o.hasDependentTree(9)).toBe(false);
    o.release("tree", 3);
    expect(o.hasDependentTree(2)).toBe(false);
  });

  it("forgets a released handle", () => {
    const o = createHandleOwnership();
    o.issue(1, "tree", 3, live(o));
    o.release("tree", 3);
    expect(o.owns(1, { kind: "tree", handleId: 3 })).toBe(false);
  });

  it("drops an owner's handles when its webContents is destroyed", () => {
    const o = createHandleOwnership();
    const listeners: Record<string, () => void> = {};
    const target = {
      once: (e: string, l: () => void) => void (listeners[e] = l),
      on: vi.fn(),
    };
    const l1 = o.begin(1, target);
    o.issue(1, "store", 1, l1);
    o.issue(2, "store", 2, live(o, 2));
    listeners.destroyed();
    expect(o.owns(1, { kind: "store", handleId: 1 })).toBe(false);
    expect(o.owns(2, { kind: "store", handleId: 2 })).toBe(true);
    expect(l1.ended).toBe(true);
  });

  it("drops an owner's handles on navigation", () => {
    const o = createHandleOwnership();
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "tree", 9, lifetime);
    listeners["did-navigate"]();
    expect(o.owns(1, { kind: "tree", handleId: 9 })).toBe(false);
    expect(lifetime.ended).toBe(true);
  });

  it("refuses a late issue after navigation or destruction", () => {
    const o = createHandleOwnership();
    const listeners: Record<string, () => void> = {};
    const target = {
      once: (e: string, l: () => void) => void (listeners[e] = l),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const before = o.begin(1, target);
    listeners["did-navigate"]();
    expect(o.issue(1, "store", 4, before)).toBe(false);
    expect(o.owns(1, { kind: "store", handleId: 4 })).toBe(false);

    const after = o.begin(1, target);
    expect(after).not.toBe(before);
    expect(o.issue(1, "store", 5, after)).toBe(true);
    listeners.destroyed();
    expect(o.issue(1, "store", 6, after)).toBe(false);
  });

  it("hands issued handles to onRevoke on navigation, trees first", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.issue(1, "tree", 3, lifetime);
    o.issue(1, "store", 4, lifetime);
    o.markClosing(1, "store", 4);
    listeners["did-navigate"]();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenNthCalledWith(1, [
      { kind: "tree", handleId: 3 },
    ]);
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenCalledTimes(2);
    expect(onRevoke).toHaveBeenNthCalledWith(2, [
      { kind: "store", handleId: 2 },
    ]);
  });

  it("keeps a retried tree close pending past the load end", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.issue(1, "tree", 3, lifetime);
    o.markClosing(1, "tree", 3);
    o.beginLoad(1);
    listeners["did-navigate"]();
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenLastCalledWith([{ kind: "tree", handleId: 3 }]);
    onRevoke.mockClear();
    o.endLoad(1);
    expect(onRevoke).not.toHaveBeenCalled();
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });
  it("takes over a pending close that did not succeed", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 4, lifetime);
    o.markClosing(1, "store", 4);
    listeners["did-navigate"]();
    expect(onRevoke).not.toHaveBeenCalled();
    o.unmarkClosing("store", 4);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 4 }]);
  });

  it("leaves a pending close alone when it succeeds", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 4, lifetime);
    o.markClosing(1, "store", 4);
    listeners["did-navigate"]();
    o.release("store", 4);
    o.unmarkClosing("store", 4);
    expect(onRevoke).not.toHaveBeenCalled();
  });

  it("refuses a second reservation for the same handle", () => {
    const o = createHandleOwnership();
    expect(o.markClosing(1, "store", 4)).toBe(true);
    expect(o.markClosing(1, "store", 4)).toBe(false);
  });

  it("holds a store back until its pending tree close ends", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.issue(1, "tree", 3, lifetime);
    o.markClosing(1, "tree", 3);
    listeners["did-navigate"]();
    expect(onRevoke).not.toHaveBeenCalled();
    o.release("tree", 3);
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("retries a failed pending tree close before its store", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.issue(1, "tree", 3, lifetime);
    o.markClosing(1, "tree", 3);
    listeners["did-navigate"]();
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenLastCalledWith([{ kind: "tree", handleId: 3 }]);
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenCalledTimes(2);
    expect(onRevoke).toHaveBeenLastCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("defers an orphaned store close retry while a tree load is pending", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.markClosing(1, "store", 2);
    o.beginLoad(1);
    listeners["did-navigate"]();
    o.unmarkClosing("store", 2);
    expect(onRevoke).not.toHaveBeenCalled();
    o.endLoad(1);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("holds a store back while a tree load is in flight", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.beginLoad(1);
    listeners["did-navigate"]();
    expect(onRevoke).not.toHaveBeenCalled();
    o.endLoad(1);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("holds a store back until a teardown tree close settles, load ended", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.beginLoad(1);
    o.issue(1, "tree", 3, lifetime);
    listeners["did-navigate"]();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "tree", handleId: 3 }]);
    o.endLoad(1);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    o.unmarkClosing("tree", 3);
    expect(onRevoke).toHaveBeenLastCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("defers a handle's close until its in-flight read settles", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.beginUse("store", 2);
    listeners["did-navigate"]();
    expect(o.owns(1, { kind: "store", handleId: 2 })).toBe(false);
    expect(onRevoke).not.toHaveBeenCalled();
    o.endUse("store", 2);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });

  it("revokes on render-process-gone without a navigation", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: vi.fn(),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    listeners["render-process-gone"]();
    expect(lifetime.ended).toBe(true);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });
  it("holds a close until active reads settle", async () => {
    const o = createHandleOwnership();
    o.beginUse("store", 2);
    expect(o.markClosing(1, "store", 2)).toBe(true);
    expect(o.isClosing("store", 2)).toBe(true);
    let idle = false;
    void o.whenIdle("store", 2).then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    o.endUse("store", 2);
    await Promise.resolve();
    expect(idle).toBe(true);
  });
  it("defers the fallback close while a read is active", () => {
    const onRevoke = vi.fn();
    const o = createHandleOwnership(onRevoke);
    const listeners: Record<string, () => void> = {};
    const target = {
      once: () => undefined,
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };
    const lifetime = o.begin(1, target);
    o.issue(1, "store", 2, lifetime);
    o.markClosing(1, "store", 2);
    o.beginUse("store", 2);
    listeners["did-navigate"]();
    o.unmarkClosing("store", 2);
    expect(onRevoke).not.toHaveBeenCalled();
    o.endUse("store", 2);
    expect(onRevoke).toHaveBeenCalledWith([{ kind: "store", handleId: 2 }]);
  });
});
