// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export type HandleKind = "store" | "tree";

export type HandleLifetime = { ended: boolean };

export type HandleRequirement = { kind: HandleKind; handleId: unknown };

function keyOf(kind: HandleKind, handleId: number): string {
  return `${kind}:${handleId}`;
}

function handleIdIn(container: unknown, field: string): unknown {
  const wrapper = (container as Record<string, unknown> | undefined)?.[field];
  return (wrapper as { handleId?: unknown } | undefined)?.handleId;
}

// The handle a command acts on, or undefined when the command takes none.
// A missing or malformed id is still returned so the caller refuses it.
export function requiredHandle(
  loreLibCall: string,
  loreLibArgs: unknown
): HandleRequirement | undefined {
  switch (loreLibCall) {
    case "storageClose":
    case "storageGet":
      return { kind: "store", handleId: handleIdIn(loreLibArgs, "handle") };
    case "revisionTreeLoad":
    case "revisionGraphBranchList":
    case "revisionGraphBranchResolve":
      return { kind: "store", handleId: handleIdIn(loreLibArgs, "store") };
    case "revisionTreeListChildren":
    case "revisionTreeClose":
    case "revisionTreeNodeInfo":
    case "revisionTreeResolvePath":
      return { kind: "tree", handleId: handleIdIn(loreLibArgs, "handle") };
    default:
      return undefined;
  }
}

// Handles are process-wide integers, so without this a renderer or plugin
// could close or read through a handle that main or another view opened.
export function createHandleOwnership(
  onRevoke?: (handles: { kind: HandleKind; handleId: number }[]) => void
) {
  const owners: Record<string, number> = Object.create(null);
  // Tree key -> id of the store it was loaded from.
  const backingStore: Record<string, number> = Object.create(null);
  const watched: Record<number, true> = Object.create(null);
  const lifetimes: Record<number, HandleLifetime> = Object.create(null);
  // A close already in flight finishes the handle; teardown must not repeat it.
  // Value is the owner that reserved the close.
  const closing: Record<string, number> = Object.create(null);
  // Torn down while its close was pending; main takes over if that close fails.
  const orphaned: Record<string, true> = Object.create(null);

  // Stores whose tree close is pending at teardown; closed once it ends.
  const deferred: Record<number, { kind: HandleKind; handleId: number }[]> =
    Object.create(null);

  // In-flight tree loads per owner; they use a store the SDK has not yet
  // returned a tree for, so the store must outlive them.
  const loads: Record<number, number> = Object.create(null);

  // In-flight commands per handle; teardown revokes ownership at once but
  // holds the native close until they settle.
  const uses: Record<string, number> = Object.create(null);
  const waiting: Record<
    string,
    { kind: HandleKind; handleId: number; ownerId: number }
  > = Object.create(null);
  const idleWaiters: Record<string, (() => void)[]> = Object.create(null);

  const treeClosePending = (ownerId: number) =>
    (loads[ownerId] ?? 0) > 0 ||
    Object.keys(waiting).some(
      (key) => waiting[key].ownerId === ownerId && key.startsWith("tree:")
    ) ||
    Object.keys(closing).some(
      (key) => closing[key] === ownerId && key.startsWith("tree:")
    );

  // Trees close now; stores wait while any tree work of the owner is pending.
  const flush = (
    ownerId: number,
    handles: { kind: HandleKind; handleId: number }[]
  ) => {
    if (handles.length === 0) return;
    // Teardown's own tree closes count as pending until the caller reports
    // them settled via unmarkClosing, so no store closes under them.
    for (const h of handles) {
      if (h.kind === "tree") closing[keyOf(h.kind, h.handleId)] = ownerId;
    }
    if (treeClosePending(ownerId)) {
      const stores = handles.filter((h) => h.kind === "store");
      if (stores.length > 0) {
        deferred[ownerId] = [...(deferred[ownerId] ?? []), ...stores];
      }
      const trees = handles.filter((h) => h.kind === "tree");
      if (trees.length > 0) onRevoke?.(trees);
      return;
    }
    onRevoke?.(handles);
  };

  const releaseAll = (ownerId: number) => {
    const lifetime = lifetimes[ownerId];
    if (lifetime) {
      lifetime.ended = true;
      delete lifetimes[ownerId];
    }
    const revoked: { kind: HandleKind; handleId: number }[] = [];
    for (const key of Object.keys(owners)) {
      if (owners[key] !== ownerId) continue;
      delete owners[key];
      delete backingStore[key];
      if (closing[key]) {
        orphaned[key] = true;
        continue;
      }
      const [kind, id] = key.split(":");
      revoked.push({ kind: kind as HandleKind, handleId: Number(id) });
    }
    delete watched[ownerId];
    // Trees go first: they depend on their store.
    revoked.sort(
      (a, b) => Number(b.kind === "tree") - Number(a.kind === "tree")
    );
    const ready: { kind: HandleKind; handleId: number }[] = [];
    for (const h of revoked) {
      const key = keyOf(h.kind, h.handleId);
      if ((uses[key] ?? 0) > 0) waiting[key] = { ...h, ownerId };
      else ready.push(h);
    }
    flush(ownerId, ready);
  };

  const watchTarget = (
    ownerId: number,
    target: {
      once?(event: "destroyed", listener: () => void): unknown;
      on?(
        event: "did-navigate" | "render-process-gone",
        listener: () => void
      ): unknown;
    }
  ): void => {
    if (watched[ownerId]) return;
    watched[ownerId] = true;
    target.once?.("destroyed", () => releaseAll(ownerId));
    // A crashed renderer may stay down, so neither navigation nor destruction
    // is guaranteed to follow.
    for (const event of ["did-navigate", "render-process-gone"] as const) {
      target.on?.(event, () => {
        releaseAll(ownerId);
        // Listeners stay registered, so allow only one set per owner.
        watched[ownerId] = true;
      });
    }
  };

  return {
    owns(ownerId: number, requirement: HandleRequirement): boolean {
      const { kind, handleId } = requirement;
      if (typeof handleId !== "number" || !Number.isFinite(handleId)) {
        return false;
      }
      return owners[keyOf(kind, handleId)] === ownerId;
    },
    // Starts tracking the caller's document before a command is dispatched.
    // The returned lifetime flips to ended on navigation or destruction, so a
    // late open event can be told apart from one the caller still awaits.
    begin(
      ownerId: number,
      target: Parameters<typeof watchTarget>[1]
    ): HandleLifetime {
      watchTarget(ownerId, target);
      return (lifetimes[ownerId] ??= { ended: false });
    },
    // False when the lifetime already ended; nothing is registered then.
    issue(
      ownerId: number,
      kind: HandleKind,
      handleId: number,
      lifetime: HandleLifetime,
      backingStoreId?: unknown
    ): boolean {
      if (lifetime.ended) return false;
      const key = keyOf(kind, handleId);
      owners[key] = ownerId;
      if (kind === "tree" && typeof backingStoreId === "number") {
        backingStore[key] = backingStoreId;
      }
      return true;
    },
    // True while an issued tree loaded from this store is still open or closing.
    hasDependentTree(storeId: number): boolean {
      return Object.keys(backingStore).some(
        (key) => backingStore[key] === storeId
      );
    },
    release(kind: HandleKind, handleId: number): void {
      const key = keyOf(kind, handleId);
      delete owners[key];
      delete backingStore[key];
      delete orphaned[key];
    },
    // Exclusive reservation: false when a close for this handle is pending.
    markClosing(ownerId: number, kind: HandleKind, handleId: number): boolean {
      const key = keyOf(kind, handleId);
      if (key in closing) return false;
      closing[key] = ownerId;
      return true;
    },
    // Only the reservation holder calls this, when its close ended; a
    // successful one already ran release().
    unmarkClosing(kind: HandleKind, handleId: number): void {
      const key = keyOf(kind, handleId);
      const ownerId = closing[key];
      delete closing[key];
      // A retried tree close keeps its reservation until the retry settles.
      if (orphaned[key] && kind === "tree" && ownerId !== undefined) {
        closing[key] = ownerId;
      }
      const batch: { kind: HandleKind; handleId: number }[] = [];
      if (orphaned[key]) {
        delete orphaned[key];
        if (
          kind === "store" &&
          ownerId !== undefined &&
          treeClosePending(ownerId)
        ) {
          deferred[ownerId] = [
            ...(deferred[ownerId] ?? []),
            { kind, handleId },
          ];
        } else if ((uses[key] ?? 0) > 0 && ownerId !== undefined) {
          waiting[key] = { kind, handleId, ownerId };
        } else {
          batch.push({ kind, handleId });
        }
      }
      if (ownerId !== undefined && !treeClosePending(ownerId)) {
        const stores = deferred[ownerId];
        delete deferred[ownerId];
        if (stores) batch.push(...stores);
      }
      if (batch.length > 0) onRevoke?.(batch);
    },
    hasPendingCleanup(): boolean {
      return (
        Object.keys(waiting).length > 0 || Object.keys(deferred).length > 0
      );
    },
    isClosing(kind: HandleKind, handleId: number): boolean {
      return keyOf(kind, handleId) in closing;
    },
    // Resolves once no command is using the handle; a close waits on this.
    whenIdle(kind: HandleKind, handleId: number): Promise<void> {
      const key = keyOf(kind, handleId);
      if ((uses[key] ?? 0) === 0) return Promise.resolve();
      return new Promise((resolve) => {
        (idleWaiters[key] ??= []).push(resolve);
      });
    },
    // Bracket any command that acts on an issued handle.
    beginUse(kind: HandleKind, handleId: number): void {
      const key = keyOf(kind, handleId);
      uses[key] = (uses[key] ?? 0) + 1;
    },
    endUse(kind: HandleKind, handleId: number): void {
      const key = keyOf(kind, handleId);
      uses[key] = (uses[key] ?? 1) - 1;
      if (uses[key] > 0) return;
      delete uses[key];
      const waiters = idleWaiters[key];
      delete idleWaiters[key];
      waiters?.forEach((resolve) => resolve());
      const entry = waiting[key];
      if (!entry) return;
      delete waiting[key];
      flush(entry.ownerId, [{ kind, handleId }]);
    },
    // Bracket a revisionTreeLoad; endLoad runs after any orphan tree close.
    beginLoad(ownerId: number): void {
      loads[ownerId] = (loads[ownerId] ?? 0) + 1;
    },
    endLoad(ownerId: number): void {
      loads[ownerId] = (loads[ownerId] ?? 1) - 1;
      if (loads[ownerId] > 0) return;
      delete loads[ownerId];
      if (treeClosePending(ownerId)) return;
      const stores = deferred[ownerId];
      delete deferred[ownerId];
      if (stores?.length) onRevoke?.(stores);
    },
    releaseAll,
    releaseEveryOwner(): void {
      const ids = new Set<number>(Object.values(owners));
      for (const id of Object.keys(lifetimes)) ids.add(Number(id));
      ids.forEach(releaseAll);
    },
  };
}

export type HandleOwnership = ReturnType<typeof createHandleOwnership>;
