// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createRevisionByHashIndex } from "../revisionByHashIndex";
import {
  createBranchInfoHandler,
  createBranchListHandler,
  createRevisionHistoryHandler,
  type BranchListHandlerDeps,
} from "../shortCircuits";

import type { UpstreamEvent } from "../upstreamEvents";
import type { Branch } from "@lore-vcs/desktop-plugins-sdk";

const B = (over: Partial<Branch>): Branch =>
  ({
    id: "b1",
    name: "b1",
    location: "local",
    latest: "rev-1",
    isCurrent: false,
    stack: [],
    ...over,
  }) as unknown as Branch;

const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("shortCircuits", () => {
  describe("createBranchListHandler", () => {
    it("emits begin/entry(×N)/end/complete, local branches then remote", async () => {
      const emitted: Array<{ commandId: string; event: UpstreamEvent }> = [];
      const dataGet = vi.fn(async () => [
        B({ id: "a", location: "local" }),
        B({ id: "b", location: "local" }),
        B({ id: "c", location: "remote" }),
      ]);
      const { handler } = createBranchListHandler({
        data: { get: dataGet } as never,
        emit: (commandId, event) => emitted.push({ commandId, event }),
      });

      handler("cmd-1", {});
      await tick();

      expect(emitted.map((e) => e.event.tagName)).toEqual([
        "branchListBegin",
        "branchListEntry",
        "branchListEntry",
        "branchListEnd",
        "branchListBegin",
        "branchListEntry",
        "branchListEnd",
        "complete",
      ]);
      expect(emitted.every((e) => e.commandId === "cmd-1")).toBe(true);
      // Local subset comes first, ids a then b.
      const entryIds = emitted
        .filter((e) => e.event.tagName === "branchListEntry")
        .map((e) => (e.event.data as { id: string }).id);
      expect(entryIds).toEqual(["a", "b", "c"]);
    });

    it.each([
      ["Local", { Local: true }, ["a"]],
      ["Remote", { Remote: true }, ["b"]],
    ])("emits only the %s list for that scope", async (_name, payload, ids) => {
      const emitted: Array<{ commandId: string; event: UpstreamEvent }> = [];
      const { handler } = createBranchListHandler({
        data: {
          get: vi.fn(async () => [
            B({ id: "a", location: "local" }),
            B({ id: "b", location: "remote" }),
          ]),
        } as never,
        emit: (commandId, event) => emitted.push({ commandId, event }),
      });

      handler("cmd-1", payload);
      await tick();

      expect(emitted.map((e) => e.event.tagName)).toEqual([
        "branchListBegin",
        "branchListEntry",
        "branchListEnd",
        "complete",
      ]);
      expect(
        emitted
          .filter((e) => e.event.tagName === "branchListEntry")
          .map((e) => (e.event.data as { id: string }).id)
      ).toEqual(ids);
    });

    it("waits for the first defined branch list, then emits it and unsubscribes", async () => {
      const emitted: Array<{ commandId: string; event: UpstreamEvent }> = [];
      const dataGet = vi.fn(async () => undefined);
      const dispose = vi.fn();
      let deliver: ((branches: Branch[] | undefined) => void) | null = null;
      const dataOn = vi.fn((key: string, cb: (v: unknown) => void) => {
        if (key !== "repository.branches") return { dispose: vi.fn() };
        deliver = cb as (branches: Branch[] | undefined) => void;
        return { dispose };
      });
      const { handler } = createBranchListHandler({
        data: { get: dataGet, on: dataOn } as never,
        emit: (commandId, event) => emitted.push({ commandId, event }),
      });

      handler("cmd-1", {});
      await tick();

      expect(emitted).toHaveLength(0);
      expect(dataOn).toHaveBeenCalledWith(
        "repository.branches",
        expect.any(Function)
      );

      // An interim undefined notification must not settle the wait.
      deliver?.(undefined);
      await tick();
      expect(emitted).toHaveLength(0);

      deliver?.([
        B({ id: "a", location: "local" }),
        B({ id: "b", location: "remote" }),
      ]);
      await tick();

      expect(emitted.map((e) => e.event.tagName)).toEqual([
        "branchListBegin",
        "branchListEntry",
        "branchListEnd",
        "branchListBegin",
        "branchListEntry",
        "branchListEnd",
        "complete",
      ]);
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    describe("cold cache with a current branch", () => {
      const coldDeps = () => {
        const emitted: Array<{ commandId: string; event: UpstreamEvent }> = [];
        const subs: Record<string, (v: unknown) => void> = {};
        const subDispose = vi.fn();
        const dataOn = vi.fn((key: string, cb: (v: unknown) => void) => {
          subs[key] = cb;
          return { dispose: subDispose };
        });
        const deps: BranchListHandlerDeps = {
          data: { get: vi.fn(async () => undefined), on: dataOn } as never,
          emit: (commandId, event) => emitted.push({ commandId, event }),
        };
        return { emitted, subs, subDispose, deps };
      };
      const tags = (emitted: Array<{ event: UpstreamEvent }>) =>
        emitted.map((e) => e.event.tagName);
      const entryIds = (emitted: Array<{ event: UpstreamEvent }>) =>
        emitted
          .filter((e) => e.event.tagName === "branchListEntry")
          .map((e) => (e.event.data as { id: string }).id);

      it("starts the local list with the current branch before the full list arrives", async () => {
        const { emitted, subs, deps } = coldDeps();
        const { handler } = createBranchListHandler(deps);

        handler("cmd-1", {});
        await tick();
        expect(emitted).toHaveLength(0);

        subs["repository.currentBranch"](
          B({ id: "cur", location: "local", isCurrent: true })
        );

        expect(tags(emitted)).toEqual(["branchListBegin", "branchListEntry"]);
        expect(entryIds(emitted)).toEqual(["cur"]);
      });

      it("continues the same local list without repeating the current branch", async () => {
        const { emitted, subs, subDispose, deps } = coldDeps();
        const { handler } = createBranchListHandler(deps);

        handler("cmd-1", {});
        await tick();
        subs["repository.currentBranch"](
          B({ id: "cur", location: "local", isCurrent: true })
        );
        subs["repository.branches"]([
          B({ id: "a", location: "local" }),
          B({ id: "cur", location: "local", isCurrent: true }),
          B({ id: "r", location: "remote" }),
        ]);
        await tick();

        expect(tags(emitted)).toEqual([
          "branchListBegin",
          "branchListEntry",
          "branchListEntry",
          "branchListEnd",
          "branchListBegin",
          "branchListEntry",
          "branchListEnd",
          "complete",
        ]);
        expect(entryIds(emitted)).toEqual(["cur", "a", "r"]);
        const localEnd = emitted.find(
          (e) => e.event.tagName === "branchListEnd"
        );
        expect((localEnd?.event.data as { count: number }).count).toBe(2);
        expect(subDispose).toHaveBeenCalledTimes(2);
      });

      it("counts an early branch the full list lacks in the local END", async () => {
        const { emitted, subs, deps } = coldDeps();
        const { handler } = createBranchListHandler(deps);

        handler("cmd-1", {});
        await tick();
        subs["repository.currentBranch"](B({ id: "gone", location: "local" }));
        subs["repository.branches"]([B({ id: "a", location: "local" })]);
        await tick();

        const localEnd = emitted.find(
          (e) => e.event.tagName === "branchListEnd"
        );
        expect((localEnd?.event.data as { count: number }).count).toBe(2);
      });

      it("ignores a null current branch and later current-branch changes", async () => {
        const { emitted, subs, deps } = coldDeps();
        const { handler } = createBranchListHandler(deps);

        handler("cmd-1", {});
        await tick();
        subs["repository.currentBranch"](null);
        expect(emitted).toHaveLength(0);

        subs["repository.currentBranch"](B({ id: "cur" }));
        subs["repository.currentBranch"](B({ id: "other" }));
        expect(entryIds(emitted)).toEqual(["cur"]);
      });

      it("does not start a local list for a remote-only request", async () => {
        const { emitted, subs, deps } = coldDeps();
        const { handler } = createBranchListHandler(deps);

        handler("cmd-1", { Remote: true });
        await tick();
        subs["repository.currentBranch"](B({ id: "cur" }));

        expect(emitted).toHaveLength(0);
      });

      it("removes the current-branch subscription on dispose", async () => {
        const { subDispose, deps } = coldDeps();
        const { handler, dispose } = createBranchListHandler(deps);

        handler("cmd-1", {});
        await tick();
        dispose();

        expect(subDispose).toHaveBeenCalledTimes(2);
      });
    });

    // A cold-cache wait can outlive the plugin: the host list may never
    // arrive, so nothing but dispose() ends it.
    describe("dispose", () => {
      const coldCacheDeps = (): {
        emitted: Array<{ commandId: string; event: UpstreamEvent }>;
        dataGet: ReturnType<typeof vi.fn>;
        dataOn: ReturnType<typeof vi.fn>;
        subDispose: ReturnType<typeof vi.fn>;
        deliverBranches: (branches: Branch[] | undefined) => void;
        deps: BranchListHandlerDeps;
      } => {
        const emitted: Array<{ commandId: string; event: UpstreamEvent }> = [];
        const dataGet = vi.fn(async () => undefined);
        const subDispose = vi.fn();
        let deliver: ((branches: Branch[] | undefined) => void) | null = null;
        const dataOn = vi.fn((key: string, cb: (v: unknown) => void) => {
          if (key !== "repository.branches") return { dispose: vi.fn() };
          deliver = cb as (branches: Branch[] | undefined) => void;
          return { dispose: subDispose };
        });
        return {
          emitted,
          dataGet,
          dataOn,
          subDispose,
          deliverBranches: (branches) => deliver?.(branches),
          deps: {
            data: { get: dataGet, on: dataOn } as never,
            emit: (commandId, event) => emitted.push({ commandId, event }),
          },
        };
      };

      it("removes a parked cold-cache subscription and emits nothing when the list arrives later", async () => {
        const { emitted, dataOn, subDispose, deliverBranches, deps } =
          coldCacheDeps();
        const { handler, dispose } = createBranchListHandler(deps);

        handler("cmd-cold", {});
        await tick();
        expect(dataOn).toHaveBeenCalledWith(
          "repository.branches",
          expect.any(Function)
        );

        dispose();

        expect(subDispose).toHaveBeenCalledTimes(1);
        // The host no longer calls a disposed subscription; the mock still
        // holds the callback, so this is the stray late notification.
        deliverBranches([B({ id: "a", location: "local" })]);
        await tick();

        expect(emitted).toHaveLength(0);
      });

      it("is idempotent", async () => {
        const { subDispose, deps } = coldCacheDeps();
        const { handler, dispose } = createBranchListHandler(deps);

        handler("cmd-cold-idem", {});
        await tick();
        dispose();
        dispose();

        expect(subDispose).toHaveBeenCalledTimes(1);
      });

      it("installs no subscription when dispose lands during the initial read", async () => {
        const { emitted, dataGet, dataOn, deps } = coldCacheDeps();
        let settleGet: ((branches: undefined) => void) | null = null;
        dataGet.mockImplementation(
          () =>
            new Promise<undefined>((resolve) => {
              settleGet = resolve;
            })
        );
        const { handler, dispose } = createBranchListHandler(deps);

        handler("cmd-cold-race", {});
        dispose();
        settleGet?.(undefined);
        await tick();

        expect(dataOn).not.toHaveBeenCalled();
        expect(emitted).toHaveLength(0);
      });

      it("emits nothing when dispose lands before a loaded list is projected", async () => {
        const { emitted, dataGet, deps } = coldCacheDeps();
        let settleGet: ((branches: readonly Branch[]) => void) | null = null;
        dataGet.mockImplementation(
          () =>
            new Promise<readonly Branch[]>((resolve) => {
              settleGet = resolve;
            })
        );
        const { handler, dispose } = createBranchListHandler(deps);

        handler("cmd-loaded-race", {});
        dispose();
        settleGet?.([B({ id: "a", location: "local" })]);
        await tick();

        expect(emitted).toHaveLength(0);
      });

      it("starts no work for a request issued after dispose", async () => {
        const { emitted, dataGet, dataOn, deps } = coldCacheDeps();
        const { handler, dispose } = createBranchListHandler(deps);

        dispose();
        handler("cmd-after", {});
        await tick();

        expect(dataGet).not.toHaveBeenCalled();
        expect(dataOn).not.toHaveBeenCalled();
        expect(emitted).toHaveLength(0);
      });
    });
  });

  describe("createBranchInfoHandler", () => {
    it("emits branchInfo + complete for the requested branch", async () => {
      const emitted: UpstreamEvent[] = [];
      const dataGet = vi.fn(async () => [
        B({ id: "a", name: "alpha" }),
        B({ id: "b", name: "beta" }),
      ]);
      const handler = createBranchInfoHandler({
        data: { get: dataGet } as never,
        emit: (_commandId, event) => emitted.push(event),
      });

      handler("cmd-2", { Branch: "b" });
      await tick();

      expect(emitted.map((e) => e.tagName)).toEqual(["branchInfo", "complete"]);
      expect((emitted[0].data as { id: string }).id).toBe("b");
    });

    it("emits complete only when the branch id is absent (no fetch)", async () => {
      const emitted: UpstreamEvent[] = [];
      const dataGet = vi.fn(async () => [B({ id: "a" })]);
      const handler = createBranchInfoHandler({
        data: { get: dataGet } as never,
        emit: (_commandId, event) => emitted.push(event),
      });

      handler("cmd-3", {});
      await tick();

      expect(emitted.map((e) => e.tagName)).toEqual(["complete"]);
      expect(dataGet).not.toHaveBeenCalled();
    });
  });

  describe("createRevisionHistoryHandler", () => {
    const makeStream = () =>
      vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          // Default: empty stream that completes immediately
          Promise.resolve().then(() => cbs?.complete?.());
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );

    it("routes a Branch-carrying request through commands.stream(repository.fetchRevisions)", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-4", { Branch: "a" });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({ branchIds: ["a"] });
    });

    it("resolves a Revision-only request through the hash index", () => {
      const stream = makeStream();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("rev-xyz", "branch-z");
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex,
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-5", { Revision: "rev-xyz" });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["branch-z"],
      });
    });

    it("forwards a date cursor only when a Revision cursor is present", () => {
      const stream = makeStream();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("rev-xyz", "branch-z");
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex,
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      // Branch + date, no Revision → initial-drain hint, date NOT forwarded.
      handler("cmd-6", { Branch: "a", date: 111 });
      expect(stream.mock.calls[0][1]).not.toHaveProperty("date");

      // Revision + date → strict cursor, date forwarded.
      handler("cmd-7", { Revision: "rev-xyz", date: 222 });
      expect(stream.mock.calls[1][1]).toMatchObject({ date: 222 });
    });

    describe("initial-drain date floor", () => {
      const rev = (
        revision: string,
        timestamp: number,
        parent = "",
        branch = "a"
      ) => ({
        revision,
        revisionNumber: 1,
        parent: [parent, ""],
        metadata: { timestamp, branch },
      });

      const run = async (
        payload: Record<string, unknown>,
        revisions: ReturnType<typeof rev>[]
      ) => {
        const stream = vi.fn(
          (
            _key: string,
            _args: unknown,
            cbs?: { next?: (v: unknown) => void; complete?: () => void }
          ) => {
            Promise.resolve().then(() => {
              cbs?.next?.({ branchId: "a", revisions });
              cbs?.complete?.();
            });
            return { cancel: vi.fn(), then: vi.fn() };
          }
        );
        const emit = vi.fn();
        const onEntry = vi.fn();
        const hashIndex = createRevisionByHashIndex();
        hashIndex.record("cursor", "a");
        const { handler } = createRevisionHistoryHandler({
          commands: { stream } as never,
          hashIndex,
          emit,
          log: { warn: vi.fn() },
          onEntry,
        });
        handler("cmd", payload);
        await tick();
        const events = emit.mock.calls.map((c: unknown[]) => c[1]) as Array<{
          tagName: string;
          data: { revision?: string };
        }>;
        return {
          emitted: events
            .filter((e) => e.tagName === "revisionHistoryEntry")
            .map((e) => e.data.revision),
          lastTag: events[events.length - 1]?.tagName,
          onEntry,
        };
      };

      it("drops revisions older than the date of a Branch walk", async () => {
        const { emitted, lastTag, onEntry } = await run(
          { Branch: "a", date: 200, Length: 100 },
          [rev("new", 300, "edge"), rev("edge", 200, "old"), rev("old", 100)]
        );
        expect(emitted).toEqual(["new", "edge"]);
        expect(lastTag).toBe("complete");
        expect(onEntry).toHaveBeenCalledWith("old", "a");
      });

      it("keeps only the head when every revision is older than the date", async () => {
        const { emitted } = await run({ Branch: "a", date: 500, Length: 100 }, [
          rev("tip", 300, "older"),
          rev("older", 100),
        ]);
        expect(emitted).toEqual(["tip"]);
      });

      it("keeps the head, not a newer-dated ancestor, when timestamps are out of order", async () => {
        const dropped = await run({ Branch: "a", date: 500, Length: 100 }, [
          rev("head", 300, "parent"),
          rev("parent", 400),
        ]);
        expect(dropped.emitted).toEqual(["head"]);

        const kept = await run({ Branch: "a", date: 500, Length: 100 }, [
          rev("head", 300, "parent"),
          rev("parent", 600),
        ]);
        expect(kept.emitted).toEqual(["head", "parent"]);
      });

      it("stops the chain at the first revision before the date, so no in-range revision is left unreachable", async () => {
        const { emitted } = await run({ Branch: "a", date: 500, Length: 100 }, [
          rev("head", 700, "parent"),
          rev("parent", 400, "grandparent"),
          rev("grandparent", 600),
        ]);
        expect(emitted).toEqual(["head"]);
      });

      it("drops an empty branch's inherited fork revision older than the date", async () => {
        const { emitted, lastTag } = await run(
          { Branch: "a", date: 500, Length: 100 },
          [rev("fork-on-main", 100, "", "main")]
        );
        expect(emitted).toEqual([]);
        expect(lastTag).toBe("complete");
      });

      it("leaves a Branch walk without a date unfiltered", async () => {
        const { emitted } = await run({ Branch: "a", Length: 100 }, [
          rev("new", 300),
          rev("old", 100),
        ]);
        expect(emitted).toEqual(["new", "old"]);
      });

      it("leaves a Revision cursor walk to the host's date filter", async () => {
        const { emitted } = await run({ Revision: "cursor", date: 200 }, [
          rev("new", 300),
          rev("old", 100),
        ]);
        expect(emitted).toEqual(["new", "old"]);
      });
    });

    it("forwards the Revision cursor as revision, absent on initial drain", () => {
      const stream = makeStream();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("rev-xyz", "branch-z");
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex,
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      // Initial drain (Branch, no Revision) → no walk anchor.
      handler("cmd-drain", { Branch: "a", Length: 500 });
      expect(stream.mock.calls[0][1]).not.toHaveProperty("revision");

      // Progressive load: the cursor hash anchors the host's walk, otherwise
      // it restarts at the tip and replays the newest page.
      handler("cmd-topup", { Branch: "a", Revision: "rev-xyz", date: 222 });
      expect(stream.mock.calls[1][1]).toMatchObject({
        branchIds: ["a"],
        revision: "rev-xyz",
        date: 222,
      });
    });

    it("forwards revision on the hash-index-resolved route", () => {
      const stream = makeStream();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("rev-xyz", "branch-z");
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex,
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-resolved", { Revision: "rev-xyz" });

      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["branch-z"],
        revision: "rev-xyz",
      });
    });

    it.each([-1, 2147483647])(
      "branch route with Length: %i passes {length: 500} without onlyBranch (absent = undefined)",
      (noLimit) => {
        const stream = makeStream();
        const { handler } = createRevisionHistoryHandler({
          commands: { stream } as never,
          hashIndex: createRevisionByHashIndex(),
          emit: vi.fn(),
          log: { warn: vi.fn() },
        });

        handler("cmd-nolimit", { Branch: "a", Length: noLimit });

        expect(stream).toHaveBeenCalledTimes(1);
        expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
        expect(stream.mock.calls[0][1]).toMatchObject({
          branchIds: ["a"],
          length: 500,
        });
        expect(stream.mock.calls[0][1]).not.toHaveProperty("onlyBranch");
      }
    );

    it("branch route with explicit Length: 50 and only_branch: false passes {length: 50, onlyBranch: false}", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-init", { Branch: "a", Length: 50, only_branch: false });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["a"],
        length: 50,
        onlyBranch: false,
      });
      // No date on initial load (no Revision cursor).
      expect(stream.mock.calls[0][1]).not.toHaveProperty("date");
    });

    it("branch route with visualizer only_branch: true forwards {onlyBranch: true} verbatim", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-override", { Branch: "a", Length: -1, only_branch: true });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["a"],
        length: 500,
        onlyBranch: true,
      });
    });

    it("branch route with absent Length passes {length: 500} without onlyBranch (ceiling default)", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-nolen", { Branch: "a" });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["a"],
        length: 500,
      });
      expect(stream.mock.calls[0][1]).not.toHaveProperty("onlyBranch");
    });

    it("branch route with explicit large Length passes it verbatim without onlyBranch", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-explicit", { Branch: "a", Length: 9999 });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["a"],
        length: 9999,
      });
      expect(stream.mock.calls[0][1]).not.toHaveProperty("onlyBranch");
    });

    it("branch route via Revision hash-index resolution forwards onlyBranch: true verbatim", () => {
      const stream = makeStream();
      const hashIndex = createRevisionByHashIndex();
      hashIndex.record("rev-abc", "branch-x");
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex,
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-page", {
        Revision: "rev-abc",
        date: 1700000000000,
        only_branch: true,
      });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({
        branchIds: ["branch-x"],
        date: 1700000000000,
        length: 500,
        onlyBranch: true,
      });
    });

    it("falls through to commands.stream(repository.revisionHistory) when the hash is unresolved", () => {
      const stream = makeStream();
      const emit = vi.fn();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      handler("cmd-8", { Revision: "unknown-hash" });

      // Should call stream with repository.revisionHistory
      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.revisionHistory");
      expect(stream.mock.calls[0][1]).toEqual({
        revision: "unknown-hash",
        length: 100,
        stopAtKnown: true,
      });
    });

    it.each([-1, 2147483647])(
      "revisionHistory fall-through defaults Length: %i to 100 and stops at a known revision",
      (noLimit) => {
        const stream = makeStream();
        const { handler } = createRevisionHistoryHandler({
          commands: { stream } as never,
          hashIndex: createRevisionByHashIndex(),
          emit: vi.fn(),
          log: { warn: vi.fn() },
        });

        handler("cmd-fallthrough-nolen", {
          Revision: "unknown-hash",
          Length: noLimit,
        });

        expect(stream).toHaveBeenCalledTimes(1);
        expect(stream.mock.calls[0][0]).toBe("repository.revisionHistory");
        expect(stream.mock.calls[0][1]).toEqual({
          revision: "unknown-hash",
          length: 100,
          stopAtKnown: true,
        });
      }
    );

    it("revisionHistory fall-through preserves an explicit length", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-fallthrough-length", {
        Revision: "unknown-hash",
        Length: 50,
      });

      expect(stream.mock.calls[0][0]).toBe("repository.revisionHistory");
      expect(stream.mock.calls[0][1]).toEqual({
        revision: "unknown-hash",
        length: 50,
        stopAtKnown: true,
      });
    });

    it("fall-through route forwards onlyBranch verbatim (no override)", () => {
      const stream = makeStream();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-fallthrough-ob", {
        Revision: "unknown-hash",
        only_branch: true,
      });

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.revisionHistory");
      expect(stream.mock.calls[0][1]).toMatchObject({
        revision: "unknown-hash",
        onlyBranch: true,
        length: 100,
        stopAtKnown: true,
      });
    });

    it("routes the stream's per-item emit back to the emit sink", async () => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "a",
                revisions: [
                  {
                    revision: "r1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  },
                ],
              });
              cbs?.complete?.();
            });
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const emit = vi.fn();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      handler("cmd-9", { Branch: "a" });
      await tick();

      // Should have emitted revisionHistoryEntry + complete at minimum
      const emittedTags = emit.mock.calls.map(
        (c: unknown[]) => (c[1] as UpstreamEvent).tagName
      );
      expect(emittedTags).toContain("revisionHistoryEntry");
      expect(emittedTags[emittedTags.length - 1]).toBe("complete");
    });

    it("calls onEntry for each revision in the stream to populate the hash index", async () => {
      const onEntry = vi.fn();
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "b1",
                revisions: [
                  {
                    revision: "h1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  },
                  {
                    revision: "h2",
                    revisionNumber: 2,
                    parent: ["p2", ""],
                    metadata: {},
                  },
                ],
              });
              cbs?.complete?.();
            });
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
        onEntry,
      });

      handler("cmd-10", { Branch: "b1" });
      await tick();

      expect(onEntry).toHaveBeenCalledTimes(2);
      expect(onEntry).toHaveBeenNthCalledWith(1, "h1", "b1");
      expect(onEntry).toHaveBeenNthCalledWith(2, "h2", "b1");
    });

    it("emits COMPLETE with status=2 on stream error (repository.fetchRevisions path)", async () => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() =>
              cbs?.error?.(new Error("network failure"))
            );
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const emit = vi.fn();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      handler("cmd-err", { Branch: "a" });
      await tick();

      const completeEvents = emit.mock.calls
        .map((c: unknown[]) => c[1] as UpstreamEvent)
        .filter((e) => e.tagName === "complete");
      expect(completeEvents).toHaveLength(1);
      expect(completeEvents[0].data).toEqual({ status: 2 });
    });

    it("emits COMPLETE with status=2 on stream error (repository.revisionHistory path)", async () => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.revisionHistory") {
            Promise.resolve().then(() =>
              cbs?.error?.(new Error("network failure"))
            );
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const emit = vi.fn();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      handler("cmd-err-hist", { Revision: "unknown-hash" });
      await tick();

      const completeEvents = emit.mock.calls
        .map((c: unknown[]) => c[1] as UpstreamEvent)
        .filter((e) => e.tagName === "complete");
      expect(completeEvents).toHaveLength(1);
      expect(completeEvents[0].data).toEqual({ status: 2 });
    });

    it("dispose cancels all active stream handles", () => {
      const cancelA = vi.fn();
      const cancelB = vi.fn();
      let callCount = 0;
      const stream = vi.fn(() => {
        callCount++;
        const cancel = callCount === 1 ? cancelA : cancelB;
        return { cancel, then: vi.fn() };
      });
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-a", { Branch: "b1" });
      handler("cmd-b", { Revision: "unknown" });

      expect(cancelA).not.toHaveBeenCalled();
      expect(cancelB).not.toHaveBeenCalled();

      dispose();

      expect(cancelA).toHaveBeenCalledTimes(1);
      expect(cancelB).toHaveBeenCalledTimes(1);
    });

    it("superseding request for the same commandId cancels the previous stream", () => {
      const cancel1 = vi.fn();
      const cancel2 = vi.fn();
      let callCount = 0;
      const stream = vi.fn(() => {
        callCount++;
        const cancel = callCount === 1 ? cancel1 : cancel2;
        return { cancel, then: vi.fn() };
      });
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-same", { Branch: "b1" });
      expect(cancel1).not.toHaveBeenCalled();

      // Supersede with same commandId
      handler("cmd-same", { Branch: "b2" });
      expect(cancel1).toHaveBeenCalledTimes(1);
      expect(cancel2).not.toHaveBeenCalled();
    });

    it("handler no-ops after dispose (new requests do not start streams)", () => {
      const stream = makeStream();
      const emit = vi.fn();
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      dispose();
      stream.mockClear();
      emit.mockClear();

      handler("cmd-after-dispose", { Branch: "b1" });

      expect(stream).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it("normal completion still emits the full frame sequence (no regression)", async () => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "a",
                revisions: [
                  {
                    revision: "r1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  },
                ],
              });
              cbs?.complete?.();
            });
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const emit = vi.fn();
      const { handler } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit,
        log: { warn: vi.fn() },
      });

      handler("cmd-normal", { Branch: "a" });
      await tick();

      const emittedTags = emit.mock.calls.map(
        (c: unknown[]) => (c[1] as UpstreamEvent).tagName
      );
      expect(emittedTags).toContain("revisionHistoryEntry");
      expect(emittedTags[emittedTags.length - 1]).toBe("complete");
      // Exactly one complete — no double terminal frame
      expect(emittedTags.filter((t) => t === "complete")).toHaveLength(1);
    });

    it("synchronously-completing stream does not leave a stale handle (repository.fetchRevisions path)", () => {
      const cancel = vi.fn();
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          // complete() fires synchronously inside stream(), before the
          // handle is returned — simulating a transport that settles
          // immediately.
          cbs?.complete?.();
          return { cancel, then: vi.fn() };
        }
      );
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-sync", { Branch: "b1" });
      dispose();

      // The stream already completed — cancel must NOT be called.
      expect(cancel).not.toHaveBeenCalled();
    });

    it("synchronously-completing stream does not leave a stale handle (repository.revisionHistory path)", () => {
      const cancel = vi.fn();
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          cbs?.complete?.();
          return { cancel, then: vi.fn() };
        }
      );
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-sync-hist", { Revision: "unknown-hash" });
      dispose();

      expect(cancel).not.toHaveBeenCalled();
    });

    it("synchronously-erroring stream does not leave a stale handle", () => {
      const cancel = vi.fn();
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          cbs?.error?.(new Error("sync boom"));
          return { cancel, then: vi.fn() };
        }
      );
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-sync-err", { Branch: "b1" });
      dispose();

      expect(cancel).not.toHaveBeenCalled();
    });

    it("dispose is idempotent", () => {
      const cancel = vi.fn();
      const stream = vi.fn(() => ({ cancel, then: vi.fn() }));
      const { handler, dispose } = createRevisionHistoryHandler({
        commands: { stream } as never,
        hashIndex: createRevisionByHashIndex(),
        emit: vi.fn(),
        log: { warn: vi.fn() },
      });

      handler("cmd-idem", { Branch: "b1" });
      dispose();
      dispose();

      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });
});
