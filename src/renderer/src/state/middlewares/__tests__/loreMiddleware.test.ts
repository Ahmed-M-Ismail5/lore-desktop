// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for loreMiddleware's batched fold of streamed lore events.
//
// Main now ships one IPC message per flush window, so the middleware sees an
// array. The contract these cover: high-volume tags collapse to ONE dispatch
// per batch, and the ordering the branch-list reducers depend on (BEGIN clears
// the fetched-ids accumulator, END prunes against it) survives that collapse.
//
// @vitest-environment jsdom

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { beforeEach, describe, expect, it, vi } from "vitest";

import branchesReducer from "../../slices/branchesSlice";
import revisionsReducer from "../../slices/revisionsSlice";
import { loreMiddleware } from "../loreMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

const subscribers: Array<
  (events: LoreEvent[], ctx: { commandId: string; metadata?: unknown }) => void
> = [];

vi.mock("@renderer/utils/loreEventDispatcher", () => ({
  subscribeGlobalBatch: vi.fn((handler) => {
    subscribers.push(handler);
    return () => {};
  }),
}));

const metadata = { repositoryId: "repo-1" };

function branchEntry(id: string): LoreEvent {
  return {
    tag: LoreEventTag.BRANCH_LIST_ENTRY,
    data: { id, name: id, location: LoreBranchLocation.LOCAL },
  } as unknown as LoreEvent;
}

function tagged(tag: LoreEventTag, data: Record<string, unknown> = {}) {
  return { tag, data } as unknown as LoreEvent;
}

// METADATA carries { key, value: { data } } and amends the entry before it.
function metadataEvent(key: string, value: unknown): LoreEvent {
  return {
    tag: LoreEventTag.METADATA,
    data: { key, value: { data: value } },
  } as unknown as LoreEvent;
}

function revisionEntry(revision: string): LoreEvent {
  return {
    tag: LoreEventTag.REVISION_HISTORY_ENTRY,
    data: { revision, revisionNumber: 1, parent: [] },
  } as unknown as LoreEvent;
}

describe("loreMiddleware batched fold", () => {
  let dispatch: ReturnType<typeof vi.fn>;

  function emit(events: LoreEvent[], commandId = "cmd-1") {
    subscribers[subscribers.length - 1](events, { commandId, metadata });
  }

  beforeEach(() => {
    subscribers.length = 0;
    dispatch = vi.fn();
    window.api = {
      onLoreInvokeEnd: vi.fn(() => () => {}),
    } as unknown as typeof window.api;

    const storeApi = {
      dispatch,
      getState: vi.fn(),
    } as unknown as MiddlewareAPI<AppDispatch, RootState>;
    loreMiddleware(storeApi)(vi.fn());
  });

  it("folds every branch entry in a batch into ONE dispatch", () => {
    emit([branchEntry("b-1"), branchEntry("b-2"), branchEntry("b-3")]);

    const entryDispatches = dispatch.mock.calls.filter(([action]) =>
      action.type.includes("loreBranchListEntries")
    );
    expect(entryDispatches).toHaveLength(1);
    expect(entryDispatches[0][0].payload.events).toHaveLength(3);
  });

  it("keeps BEGIN → entries → END ordering when they share a batch", () => {
    emit([
      tagged(LoreEventTag.BRANCH_LIST_BEGIN, {
        location: LoreBranchLocation.LOCAL,
      }),
      branchEntry("b-1"),
      branchEntry("b-2"),
      tagged(LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
      }),
    ]);

    const types = dispatch.mock.calls.map(([action]) => action.type);
    expect(types).toEqual([
      expect.stringContaining("loreBranchListBegin"),
      expect.stringContaining("loreBranchListEntries"),
      expect.stringContaining("loreBranchListEnd"),
    ]);
  });

  it("skips branch-list events with no metadata (archived-branch probe)", () => {
    subscribers[subscribers.length - 1](
      [branchEntry("b-1"), branchEntry("b-2")],
      { commandId: "cmd-2", metadata: undefined }
    );

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("emits one revision-history dispatch, holding the last entry for its trailing METADATA", () => {
    emit([
      revisionEntry("rev-1"),
      revisionEntry("rev-2"),
      tagged(LoreEventTag.COMPLETE, { status: 0 }),
    ]);

    const revisionDispatches = dispatch.mock.calls.filter(([action]) =>
      action.type.includes("loreRevisionHistoryEntries")
    );
    expect(revisionDispatches).toHaveLength(1);
    expect(
      revisionDispatches[0][0].payload.entries.map(
        (e: { event: { revision: string } }) => e.event.revision
      )
    ).toEqual(["rev-1", "rev-2"]);
  });

  it("carries a partial revision entry across batches until COMPLETE arrives", () => {
    emit([revisionEntry("rev-1")]);
    expect(dispatch).not.toHaveBeenCalled();

    emit([tagged(LoreEventTag.COMPLETE, { status: 0 })]);
    const [action] = dispatch.mock.calls[0];
    expect(action.payload.entries).toHaveLength(1);
    expect(action.payload.entries[0].event.revision).toBe("rev-1");
  });

  // Acceptance: "identical final store state". Same events, delivered as one
  // batch vs one-at-a-time, must reduce to the same slice contents.
  it("reduces to the same state whether events arrive batched or singly", () => {
    const stream = [
      tagged(LoreEventTag.BRANCH_LIST_BEGIN, {
        location: LoreBranchLocation.LOCAL,
      }),
      branchEntry("b-1"),
      branchEntry("b-2"),
      branchEntry("b-3"),
      tagged(LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
      }),
      revisionEntry("rev-1"),
      revisionEntry("rev-2"),
      tagged(LoreEventTag.COMPLETE, { status: 0 }),
    ];

    // END stamps listedAt with the wall clock; pin it so runs compare equal.
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const reduceThrough = (deliver: (emitOne: typeof emit) => void) => {
      const store = configureStore({
        reducer: { branches: branchesReducer, revisions: revisionsReducer },
        middleware: (getDefault) =>
          getDefault({ serializableCheck: false }).concat(loreMiddleware),
      });
      subscribers.length = 0;
      loreMiddleware(store as never)(vi.fn());
      deliver((events, commandId = "cmd-1") =>
        subscribers[subscribers.length - 1](events, { commandId, metadata })
      );
      return store.getState();
    };

    const batched = reduceThrough((emitOne) => emitOne(stream));
    const singly = reduceThrough((emitOne) => {
      for (const event of stream) emitOne([event]);
    });

    vi.mocked(Date.now).mockRestore();
    expect(batched).toEqual(singly);
    expect(
      Object.keys(
        (batched as { branches: { list: Record<string, { local: object }> } })
          .branches.list["repo-1"].local
      )
    ).toEqual(["b-1", "b-2", "b-3"]);
  });

  // The METADATA fold is what forces per-entry metadata on the batch payload.
  it("folds trailing METADATA into the entry it amends", () => {
    emit([
      revisionEntry("rev-1"),
      metadataEvent("title", "first commit"),
      revisionEntry("rev-2"),
      metadataEvent("title", "second commit"),
      tagged(LoreEventTag.COMPLETE, { status: 0 }),
    ]);

    const [action] = dispatch.mock.calls.filter(([a]) =>
      a.type.includes("loreRevisionHistoryEntries")
    )[0];
    expect(
      action.payload.entries.map(
        (e: { event: { revision: string }; metadata: { title?: string } }) => [
          e.event.revision,
          e.metadata.title,
        ]
      )
    ).toEqual([
      ["rev-1", "first commit"],
      ["rev-2", "second commit"],
    ]);
  });

  // A batch boundary landing between an entry and its trailing METADATA is the
  // failure mode batching introduces.
  it("folds METADATA that arrives in a later batch than its entry", () => {
    emit([revisionEntry("rev-1")]);
    emit([metadataEvent("title", "late title")]);
    emit([tagged(LoreEventTag.COMPLETE, { status: 0 })]);

    const [action] = dispatch.mock.calls.filter(([a]) =>
      a.type.includes("loreRevisionHistoryEntries")
    )[0];
    expect(action.payload.entries).toHaveLength(1);
    expect(action.payload.entries[0].event.revision).toBe("rev-1");
    expect(action.payload.entries[0].metadata.title).toBe("late title");
  });

  // The realistic branchList shape, and the case flushBranchListEntries exists
  // for: two BEGIN/END cycles inside one batch.
  it("keeps local and remote cycles separate within a single batch", () => {
    const remoteEntry = (id: string): LoreEvent =>
      ({
        tag: LoreEventTag.BRANCH_LIST_ENTRY,
        data: { id, name: id, location: LoreBranchLocation.REMOTE },
      }) as unknown as LoreEvent;

    emit([
      tagged(LoreEventTag.BRANCH_LIST_BEGIN, {
        location: LoreBranchLocation.LOCAL,
      }),
      branchEntry("b-local"),
      tagged(LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
      }),
      tagged(LoreEventTag.BRANCH_LIST_BEGIN, {
        location: LoreBranchLocation.REMOTE,
      }),
      remoteEntry("b-remote"),
      tagged(LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.REMOTE,
      }),
    ]);

    const types = dispatch.mock.calls.map(([a]) => a.type);
    expect(types).toEqual([
      expect.stringContaining("loreBranchListBegin"),
      expect.stringContaining("loreBranchListEntries"),
      expect.stringContaining("loreBranchListEnd"),
      expect.stringContaining("loreBranchListBegin"),
      expect.stringContaining("loreBranchListEntries"),
      expect.stringContaining("loreBranchListEnd"),
    ]);

    // Each entries dispatch carries only its own cycle's branch.
    const entryDispatches = dispatch.mock.calls
      .filter(([a]) => a.type.includes("loreBranchListEntries"))
      .map(([a]) => a.payload.events.map((e: LoreEvent) => e.data.id));
    expect(entryDispatches).toEqual([["b-local"], ["b-remote"]]);
  });

  it("dispatches nothing for clone progress: the clone has no toast row", () => {
    subscribers[subscribers.length - 1](
      [
        tagged(LoreEventTag.REPOSITORY_CLONE_PROGRESS, {
          count: { fileComplete: 1, fileCount: 10 },
        }),
      ],
      { commandId: "cmd-clone", metadata: { cloneOwner: "owner-1" } }
    );

    expect(dispatch).not.toHaveBeenCalled();
  });
});
