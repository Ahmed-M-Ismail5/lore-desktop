// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRevisionByHashIndex } from "../revisionByHashIndex";
import {
  createBranchInfoHandler,
  createPersonalIdsGate,
} from "../shortCircuits";
import { REVISION_INFO_TAG } from "../upstreamTags";
import {
  CURRENT_USER_WAIT_MS,
  createProbeLimiter,
  createRevisionInfoHandler,
  createUserInfoHandler,
} from "../userRevisionInfo";

import type { LoreEventSink } from "../shortCircuits";
import type { UpstreamEvent } from "../upstreamEvents";
import type { Revision } from "@lore-vcs/desktop-plugins-sdk";

const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

interface Captured {
  commandId: string;
  event: UpstreamEvent;
}

const makeSink = (): { emit: LoreEventSink; captured: Captured[] } => {
  const captured: Captured[] = [];
  const emit: LoreEventSink = (commandId, event) =>
    captured.push({ commandId, event });
  return { emit, captured };
};

const tagNames = (captured: Captured[]): string[] =>
  captured.map((c) => c.event.tagName);

type UsersResult = Readonly<Record<string, { readonly name: string } | null>>;

describe("createUserInfoHandler", () => {
  it("emits an authUserInfo event per resolved user then complete", async () => {
    const { emit, captured } = makeSink();
    const call = vi.fn(
      async (_key: string, _args: unknown): Promise<UsersResult> => ({
        u1: { name: "Alice" },
        u2: { name: "Bob" },
      })
    );
    const log = { info: vi.fn() };
    const { handler } = createUserInfoHandler({
      commands: { call } as never,
      data: {} as never,
      emit,
      log,
    });

    handler("c1", { Ids: ["u1", "u2"] });
    await tick();

    expect(call).toHaveBeenCalledWith("repository.users", {
      userIds: ["u1", "u2"],
    });
    expect(tagNames(captured)).toEqual([
      "authUserInfo",
      "authUserInfo",
      "complete",
    ]);
    expect(captured[0].event.tag).toBe(8);
    expect(captured[0].event.data).toEqual({ id: "u1", name: "Alice" });
    expect(captured[1].event.data).toEqual({ id: "u2", name: "Bob" });
    expect(log.info).not.toHaveBeenCalled();
  });

  it("skips unresolvable (null) users and still emits complete", async () => {
    const { emit, captured } = makeSink();
    const call = vi.fn(
      async (_key: string, _args: unknown): Promise<UsersResult> => ({
        u1: { name: "Alice" },
        u2: null,
      })
    );
    const log = { info: vi.fn() };
    const { handler } = createUserInfoHandler({
      commands: { call } as never,
      data: {} as never,
      emit,
      log,
    });

    handler("c1", { Ids: ["u1", "u2"] });
    await tick();

    expect(tagNames(captured)).toEqual(["authUserInfo", "complete"]);
    expect(captured[0].event.data).toEqual({ id: "u1", name: "Alice" });
  });
});

// The id-less call is the visualizer's current-user probe. The host key is
// replay-1: data.on fires with the current value (here synchronously, the
// harsher case) and again on every change.
describe("createUserInfoHandler current-user probe", () => {
  const ALICE = { id: "user-alice", name: "Alice" };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  const setup = (initial: unknown) => {
    let current = initial;
    const subscribers = new Set<(value: unknown) => void>();
    const disposeSub = vi.fn();
    const get = vi.fn(async () => current);
    const on = vi.fn((_key: string, cb: (value: unknown) => void) => {
      subscribers.add(cb);
      cb(current);
      return {
        dispose: () => {
          subscribers.delete(cb);
          disposeSub();
        },
      };
    });
    const publish = (value: unknown): void => {
      current = value;
      for (const cb of [...subscribers]) cb(value);
    };
    const { emit, captured } = makeSink();
    const call = vi.fn(async () => ({}));
    const log = { info: vi.fn() };
    const result = createUserInfoHandler({
      commands: { call } as never,
      data: { get, on } as never,
      emit,
      log,
    });
    return {
      ...result,
      captured,
      call,
      get,
      on,
      log,
      publish,
      disposeSub,
      subscribers,
    };
  };

  it("answers at once with the user known at probe time, without subscribing", async () => {
    const h = setup(ALICE);

    h.handler("c3", undefined);
    await flush();

    expect(h.get).toHaveBeenCalledWith("repository.currentUser");
    expect(h.on).not.toHaveBeenCalled();
    expect(h.call).not.toHaveBeenCalled();
    expect(tagNames(h.captured)).toEqual(["authUserInfo", "complete"]);
    expect(h.captured.every((c) => c.commandId === "c3")).toBe(true);
    expect(h.captured[0].event.data).toEqual(ALICE);
  });

  it("stays open while the user is unknown and answers when the host learns it", async () => {
    const h = setup(null);

    h.handler("c3", undefined);
    await flush();
    expect(h.on).toHaveBeenCalledWith(
      "repository.currentUser",
      expect.any(Function)
    );
    expect(h.captured).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    h.publish(ALICE);
    await flush();

    expect(tagNames(h.captured)).toEqual(["authUserInfo", "complete"]);
    expect(h.captured[0].event.data).toEqual(ALICE);
    expect(h.disposeSub).toHaveBeenCalledTimes(1);
    expect(h.subscribers.size).toBe(0);

    // The bound no longer applies once answered.
    await vi.advanceTimersByTimeAsync(CURRENT_USER_WAIT_MS);
    expect(tagNames(h.captured)).toEqual(["authUserInfo", "complete"]);
  });

  it("ignores a malformed user and keeps waiting", async () => {
    const h = setup(null);

    h.handler("c3", undefined);
    await flush();
    h.publish({ id: 42, name: "Alice" });
    await flush();

    expect(h.captured).toEqual([]);
  });

  it("emits only complete, logs and unsubscribes when no user arrives within the bound", async () => {
    const h = setup(null);

    h.handler("c3", undefined);
    await flush();
    await vi.advanceTimersByTimeAsync(CURRENT_USER_WAIT_MS - 1);
    expect(h.captured).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(tagNames(h.captured)).toEqual(["complete"]);
    expect(h.log.info).toHaveBeenCalledTimes(1);
    expect(h.disposeSub).toHaveBeenCalledTimes(1);
  });

  it("emits nothing and unsubscribes when disposed while waiting", async () => {
    const h = setup(null);

    h.handler("c3", undefined);
    await flush();
    h.dispose();
    h.publish(ALICE);
    await vi.advanceTimersByTimeAsync(CURRENT_USER_WAIT_MS);

    expect(h.captured).toEqual([]);
    expect(h.disposeSub).toHaveBeenCalledTimes(1);
    expect(h.subscribers.size).toBe(0);
  });

  it("emits only complete when the key can be neither read nor subscribed", async () => {
    const h = setup(null);
    h.get.mockRejectedValue(new Error("denied"));
    h.on.mockImplementation(() => {
      throw new Error("denied");
    });

    h.handler("c3", undefined);
    await flush();

    expect(tagNames(h.captured)).toEqual(["complete"]);
  });
});

const noStream = vi.fn(
  (
    _key: string,
    _args: unknown,
    handlers: { complete(): void }
  ): { cancel(): void } => {
    handlers.complete();
    return { cancel: vi.fn() };
  }
);

describe("createRevisionInfoHandler", () => {
  beforeEach(() => {
    noStream.mockClear();
  });

  const REV = {
    revision: "h1",
    revisionNumber: 5,
    parent: ["p1", "0"],
    metadata: {},
  } as unknown as Revision;

  it("emits revisionInfo metadata + complete for a resolvable revision", async () => {
    const { emit, captured } = makeSink();
    const hashIndex = createRevisionByHashIndex();
    hashIndex.record("h1", "b1");
    const dataGet = vi.fn(
      async (_key: string, _args?: unknown): Promise<readonly Revision[]> => [
        REV,
      ]
    );
    const log = { info: vi.fn() };
    const handler = createRevisionInfoHandler({
      commands: { stream: noStream } as never,
      data: { get: dataGet } as never,
      hashIndex,
      emit,
      log,
    });

    handler("c1", { Revision: "h1" });
    await tick();

    expect(dataGet).toHaveBeenCalledWith("repository.revisions", {
      branchId: "b1",
    });
    expect(tagNames(captured)).toEqual(["revisionInfo", "complete"]);
    // Sourced from the SDK enum so the assertion can't drift across SDK bumps.
    expect(captured[0].event.tag).toBe(REVISION_INFO_TAG);
    expect(captured[0].event.data).toEqual({
      revision: "h1",
      revisionNumber: 5,
      parent: ["p1", "0"],
    });
    expect(log.info).not.toHaveBeenCalled();
  });

  it("emits only complete and logs when the hash is unknown to the host too", async () => {
    const { emit, captured } = makeSink();
    const hashIndex = createRevisionByHashIndex();
    const dataGet = vi.fn(
      async (_key: string, _args?: unknown): Promise<readonly Revision[]> => [
        REV,
      ]
    );
    const log = { info: vi.fn() };
    const handler = createRevisionInfoHandler({
      commands: { stream: noStream } as never,
      data: { get: dataGet } as never,
      hashIndex,
      emit,
      log,
    });

    handler("c2", { Revision: "hX" });
    await tick();

    expect(dataGet).not.toHaveBeenCalled();
    expect(noStream).toHaveBeenCalledTimes(1);
    expect(tagNames(captured)).toEqual(["complete"]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it("emits only complete and logs for an id-less call (no Revision)", async () => {
    const { emit, captured } = makeSink();
    const hashIndex = createRevisionByHashIndex();
    hashIndex.record("h1", "b1");
    const dataGet = vi.fn(
      async (_key: string, _args?: unknown): Promise<readonly Revision[]> => [
        REV,
      ]
    );
    const log = { info: vi.fn() };
    const handler = createRevisionInfoHandler({
      commands: { stream: noStream } as never,
      data: { get: dataGet } as never,
      hashIndex,
      emit,
      log,
    });

    handler("c3", undefined);
    await tick();

    expect(dataGet).not.toHaveBeenCalled();
    expect(noStream).not.toHaveBeenCalled();
    expect(tagNames(captured)).toEqual(["complete"]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it("emits only complete when the resolved branch no longer holds the revision", async () => {
    const { emit, captured } = makeSink();
    const hashIndex = createRevisionByHashIndex();
    hashIndex.record("h1", "b1");
    const dataGet = vi.fn(
      async (_key: string, _args?: unknown): Promise<readonly Revision[]> => []
    );
    const log = { info: vi.fn() };
    const handler = createRevisionInfoHandler({
      commands: { stream: noStream } as never,
      data: { get: dataGet } as never,
      hashIndex,
      emit,
      log,
    });

    handler("c4", { Revision: "h1" });
    await tick();

    expect(dataGet).toHaveBeenCalledWith("repository.revisions", {
      branchId: "b1",
    });
    expect(noStream).toHaveBeenCalledTimes(1);
    expect(tagNames(captured)).toEqual(["complete"]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  describe("uncached revisions", () => {
    const DELETED = {
      revision: "hd",
      revisionNumber: 9,
      parent: ["pd", "0"],
      metadata: { branch: "deleted-branch" },
    } as unknown as Revision;

    const setup = (items: readonly Revision[]) => {
      const { emit, captured } = makeSink();
      const hashIndex = createRevisionByHashIndex();
      const cancel = vi.fn();
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          h: { next(r: Revision): void; complete(): void }
        ) => {
          for (const r of items) h.next(r);
          h.complete();
          return { cancel };
        }
      );
      const dataGet = vi.fn(async () => [] as readonly Revision[]);
      const log = { info: vi.fn() };
      const handler = createRevisionInfoHandler({
        commands: { stream } as never,
        data: { get: dataGet } as never,
        hashIndex,
        emit,
        log,
      });
      return { handler, captured, stream, cancel, hashIndex, log };
    };

    it("falls through to Lore and returns the branch metadata", async () => {
      const h = setup([DELETED]);

      h.handler("c5", { Revision: "hd" });
      await tick();

      expect(h.stream).toHaveBeenCalledWith(
        "repository.revisionHistory",
        { revision: "hd", length: 1 },
        expect.any(Object)
      );
      expect(tagNames(h.captured)).toEqual([
        "revisionInfo",
        "metadata",
        "complete",
      ]);
      expect(h.captured[1].event.data).toEqual({
        key: "branch",
        value: { data: "deleted-branch" },
      });
      expect(h.hashIndex.lookup("hd")).toBeNull();
      expect(h.cancel).toHaveBeenCalled();
    });

    it("resolves a merge parent on a deleted branch via the probe reply", async () => {
      const h = setup([DELETED]);

      h.handler("c6", { Revision: "hd" });
      await tick();

      const branch = h.captured
        .map((c) => c.event.data as { key?: string; value?: { data: unknown } })
        .find((d) => d.key === "branch");
      expect(branch?.value?.data).toBe("deleted-branch");
    });

    it("still replies when the branch-list read rejects", async () => {
      const { emit, captured } = makeSink();
      const hashIndex = createRevisionByHashIndex();
      const handler = createRevisionInfoHandler({
        commands: {
          stream: vi.fn(
            (_n: string, _a: unknown, cb: { next(r: Revision): void }) => {
              cb.next(DELETED);
              return { cancel: vi.fn() };
            }
          ),
        } as never,
        data: {
          get: vi.fn(async (key: string) => {
            if (key === "repository.branches") throw new Error("boom");
            return [];
          }),
        } as never,
        hashIndex,
        probedBranches: Object.create(null),
        emit,
        log: { info: vi.fn() },
      });

      handler("c9", { Revision: "hd" });
      await tick();

      expect(tagNames(captured)).toContain("revisionInfo");
      expect(tagNames(captured).at(-1)).toBe("complete");
    });

    it("limits concurrent probes and drops queued work on clear", async () => {
      const limiter = createProbeLimiter(2);
      const resolvers: Array<(r: Revision | null) => void> = [];
      const task = vi.fn(
        () => new Promise<Revision | null>((r) => resolvers.push(r))
      );
      const results = [1, 2, 3].map(() => limiter.run(task));
      await tick();
      expect(task).toHaveBeenCalledTimes(2);

      limiter.clear();
      expect(await results[2]).toBeNull();
      resolvers[0](null);
      await tick();
      expect(task).toHaveBeenCalledTimes(2);
    });

    it("re-arms the personal ids gate after it opened", async () => {
      const gate = createPersonalIdsGate();
      gate.open();
      gate.rearm();
      let settled = false;
      void gate.ready.then(() => (settled = true));
      await tick();
      expect(settled).toBe(false);
      gate.open();
      await tick();
      expect(settled).toBe(true);
    });

    it("holds branch-info for a probed unclassified branch until personal ids load", async () => {
      const out: string[] = [];
      const knownCategories: Record<string, string> = Object.create(null);
      const gate = createPersonalIdsGate();
      const info = createBranchInfoHandler({
        data: { get: vi.fn(async () => []) } as never,
        knownCategories,
        probedBranches: { gone: true },
        personalIdsReady: gate.ready,
        emit: (_id, e) => out.push(e.tagName as string),
      });
      info("i1", { Branch: "gone" });
      await tick();
      expect(out).toEqual([]);

      knownCategories.gone = "personal";
      gate.open();
      await tick();
      expect(out).toEqual(["branchInfo", "complete"]);
    });

    it("wakes a pending branch-info lookup when the category becomes known", async () => {
      const out: string[] = [];
      const knownCategories: Record<string, string> = Object.create(null);
      const gate = createPersonalIdsGate();
      let wake: () => void = () => {};
      const info = createBranchInfoHandler({
        data: { get: vi.fn(async () => []) } as never,
        knownCategories,
        probedBranches: { gone: true },
        personalIdsReady: gate.ready,
        categoryKnown: () => ({
          promise: new Promise<void>((r) => (wake = r)),
          cancel: () => {},
        }),
        emit: (_id, e) => out.push(e.tagName as string),
      });
      info("i1", { Branch: "gone" });
      await tick();
      expect(out).toEqual([]);

      knownCategories.gone = "personal";
      wake();
      await tick();
      expect(out).toEqual(["branchInfo", "complete"]);
    });

    it("does not start a probe when the provider is disposed during the cache lookup", async () => {
      const { emit } = makeSink();
      const stream = vi.fn();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("hx", "b1");
      let disposed = false;
      const handler = createRevisionInfoHandler({
        commands: { stream } as never,
        data: {
          get: vi.fn(async () => {
            disposed = true;
            return [] as readonly Revision[];
          }),
        } as never,
        hashIndex,
        isDisposed: () => disposed,
        emit,
        log: { info: vi.fn() },
      });
      handler("c9", { Revision: "hx" });
      await tick();
      expect(stream).not.toHaveBeenCalled();
    });

    it("answers branch-info for an unlisted branch only for probed personal branches", async () => {
      const out: string[] = [];
      const info = createBranchInfoHandler({
        data: { get: vi.fn(async () => []) } as never,
        knownCategories: {
          gone: "personal",
          shared: "shared",
          forced: "shared",
        },
        probedBranches: { gone: true, shared: true },
        emit: (_id, e) =>
          out.push(
            `${e.tagName}:${(e.data as { id?: string }).id}:${(e.data as { category?: string }).category}`
          ),
      });
      info("i1", { Branch: "gone" });
      info("i2", { Branch: "shared" });
      info("i3", { Branch: "never-seen" });
      info("i4", { Branch: "forced" });
      await tick();

      expect(out).toEqual([
        "branchInfo:gone:personal",
        "complete:undefined:undefined",
        "complete:undefined:undefined",
        "complete:undefined:undefined",
        "complete:undefined:undefined",
      ]);
    });

    it("records the probed branch so only merge-parent lookups get a category-only reply", async () => {
      const probedBranches: Record<string, true> = Object.create(null);
      const { emit } = makeSink();
      createRevisionInfoHandler({
        commands: {
          stream: (
            _k: string,
            _a: unknown,
            h: { next(r: Revision): void; complete(): void }
          ) => {
            h.next(DELETED);
            h.complete();
            return { cancel: vi.fn() };
          },
        } as never,
        data: { get: vi.fn(async () => []) } as never,
        hashIndex: createRevisionByHashIndex(),
        probedBranches,
        emit,
        log: { info: vi.fn() },
      })("c12", { Revision: "hd" });
      await tick();

      expect(probedBranches["deleted-branch"]).toBe(true);
    });

    it("does not record a probed branch that is still listed", async () => {
      const probedBranches: Record<string, true> = Object.create(null);
      const { emit } = makeSink();
      createRevisionInfoHandler({
        commands: {
          stream: (
            _k: string,
            _a: unknown,
            h: { next(r: Revision): void; complete(): void }
          ) => {
            h.next(DELETED);
            h.complete();
            return { cancel: vi.fn() };
          },
        } as never,
        data: {
          get: vi.fn(async () => [{ id: "deleted-branch" }]),
        } as never,
        hashIndex: createRevisionByHashIndex(),
        probedBranches,
        emit,
        log: { info: vi.fn() },
      })("c13", { Revision: "hd" });
      await tick();

      expect(probedBranches["deleted-branch"]).toBeUndefined();
    });

    it("tracks the probe stream until it settles", async () => {
      const streams = new Set<{ cancel(): void }>();
      const cancel = vi.fn();
      const stream = vi.fn(() => ({ cancel }));
      const { emit } = makeSink();
      createRevisionInfoHandler({
        commands: { stream } as never,
        data: { get: vi.fn(async () => []) } as never,
        hashIndex: createRevisionByHashIndex(),
        streams,
        emit,
        log: { info: vi.fn() },
      })("c11", { Revision: "hd" });
      await tick();

      expect(streams.size).toBe(1);
    });

    it("ignores streamed ancestors that are not the requested hash", async () => {
      const h = setup([{ ...DELETED, revision: "other" } as Revision]);

      h.handler("c7", { Revision: "hd" });
      await tick();

      expect(tagNames(h.captured)).toEqual(["complete"]);
      expect(h.log.info).toHaveBeenCalledTimes(1);
    });

    it("emits only complete when the stream throws", async () => {
      const h = setup([]);
      h.stream.mockImplementation(() => {
        throw new Error("denied");
      });

      h.handler("c8", { Revision: "hd" });
      await tick();

      expect(tagNames(h.captured)).toEqual(["complete"]);
    });
  });

  it("current-revision call (no args) never touches Lore", async () => {
    const { emit, captured } = makeSink();
    const handler = createRevisionInfoHandler({
      commands: { stream: noStream } as never,
      data: { get: vi.fn() } as never,
      hashIndex: createRevisionByHashIndex(),
      emit,
      log: { info: vi.fn() },
    });

    handler("c9", {});
    await tick();

    expect(noStream).not.toHaveBeenCalled();
    expect(tagNames(captured)).toEqual(["complete"]);
  });
});
