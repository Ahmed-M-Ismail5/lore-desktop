// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoreCommands } from "../types/loreCommandsTypes";
import { branchListRequested } from "./actions/branchList";
import { selectAllBranchRevisionsLoaded } from "./selectors/selectAllBranchRevisionsLoaded";
import { loreBranchListEntries } from "./slices/branchesSlice";
import { revisionsForBranchesLoaded } from "./slices/revisionsSlice";
import { createStoreWithIpcProvider, rootReducer } from "./store";
import { ARRIVAL_FLUSH_INTERVAL_MS } from "../utils/graph/constants";

import type { RootState } from "./store";
import type { IpcCallbackPayload } from "../types/types";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

// The live path only sends the batch actions; these run them through the real
// reducers and middleware so a dropped matcher fails a test.

const entry = (
  id: string,
  location: LoreBranchLocation,
  isCurrent = false
): LoreBranchListEntryEventData => ({
  location,
  id,
  name: id,
  category: "default",
  latest: `tip-${id}`,
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent,
  archived: false,
});

const LOCAL = LoreBranchLocation.LOCAL;
const REMOTE = LoreBranchLocation.REMOTE;

const listIds = (state: RootState) => ({
  local: state.branchesSlice.list.local.map((branch) => branch.id),
  remote: state.branchesSlice.list.remote.map((branch) => branch.id),
});

const createHarness = () => {
  let emit: (payload: IpcCallbackPayload) => void = () => {};
  const sent: Array<{ commandId: string; commandName: string; args: unknown }> =
    [];
  const store = createStoreWithIpcProvider({
    send: (commandId, commandName, args) => {
      sent.push({ commandId, commandName, args });
    },
    on: (cb) => {
      emit = cb;
    },
  });
  const lore = (commandId: string, tag: LoreEventTag, data: unknown) =>
    emit({
      commandName: "lore:event",
      commandId,
      event: { tag, tagName: String(tag), data },
    } as IpcCallbackPayload);
  const walkFor = (branchId: string) => {
    const walk = sent.find(
      (call) =>
        call.commandName === LoreCommands.REVISION_HISTORY &&
        (call.args as { Branch?: string }).Branch === branchId
    );
    if (!walk) throw new Error(`no walk sent for ${branchId}`);
    return walk.commandId;
  };
  const completeWalk = (branchId: string, timestamp: number) => {
    const commandId = walkFor(branchId);
    lore(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
      revision: `tip-${branchId}`,
      revisionNumber: 1,
      parent: ["", ""],
    });
    lore(commandId, LoreEventTag.METADATA, {
      key: "timestamp",
      value: { tag: 0, tagName: "number", data: String(timestamp) },
    });
    lore(commandId, LoreEventTag.METADATA, {
      key: "branch",
      value: { tag: 0, tagName: "string", data: branchId },
    });
    lore(commandId, LoreEventTag.COMPLETE, {});
  };
  const answerTip = (branchId: string, timestamp: number) => {
    const tip = sent.find(
      (call) =>
        call.commandName === LoreCommands.REVISION_HISTORY &&
        (call.args as { Revision?: string }).Revision === `tip-${branchId}`
    );
    if (!tip) throw new Error(`no tip walk sent for ${branchId}`);
    lore(tip.commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
      revision: `tip-${branchId}`,
      revisionNumber: 1,
      parent: ["", ""],
    });
    lore(tip.commandId, LoreEventTag.METADATA, {
      key: "timestamp",
      value: { tag: 0, tagName: "number", data: String(timestamp) },
    });
    lore(tip.commandId, LoreEventTag.COMPLETE, {});
  };
  const hasWalkFor = (branchId: string) =>
    sent.some(
      (call) =>
        call.commandName === LoreCommands.REVISION_HISTORY &&
        (call.args as { Branch?: string }).Branch === branchId
    );
  return { store, lore, walkFor, completeWalk, answerTip, hasWalkFor };
};

describe("branch list batches through the real store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("files a mixed batch by location, sets the current branch and marks every copy unloaded", () => {
    const { store } = createHarness();
    store.dispatch(branchListRequested({ remoteBranchesEnabled: true }));

    store.dispatch(
      loreBranchListEntries([
        entry("a", LOCAL),
        entry("b", REMOTE),
        entry("current", LOCAL, true),
        entry("current", REMOTE),
      ])
    );

    const state = store.getState();
    expect(listIds(state)).toEqual({
      local: ["a", "current"],
      remote: ["b", "current"],
    });
    expect(state.branchesSlice.currentBranchId).toBe("current");
    expect(state.revisionsSlice.revisionsLoaded).toEqual({
      local: { a: false, current: false },
      remote: { b: false, current: false },
    });

    store.dispatch(
      revisionsForBranchesLoaded([
        { location: LOCAL, branchId: "a" },
        { location: REMOTE, branchId: "current" },
      ])
    );

    expect(store.getState().revisionsSlice.revisionsLoaded).toEqual({
      local: { a: true, current: false },
      remote: { b: false, current: true },
    });
  });

  it("keeps the loading gate closed until every copy has settled: a walk to the cutoff for a tip newer than it, the tip alone for an older one", () => {
    const { store, lore, completeWalk, answerTip, hasWalkFor } =
      createHarness();
    store.dispatch(branchListRequested({ remoteBranchesEnabled: true }));

    for (const branch of [
      entry("a", REMOTE),
      entry("b", REMOTE),
      entry("current", REMOTE, true),
    ]) {
      lore("cmd-list", LoreEventTag.BRANCH_LIST_ENTRY, branch);
    }
    lore("cmd-list", LoreEventTag.BRANCH_LIST_END, {
      location: REMOTE,
      count: 3,
    });
    lore("cmd-list-local", LoreEventTag.BRANCH_LIST_END, {
      location: LOCAL,
      count: 0,
    });

    expect(listIds(store.getState()).remote).toEqual(["a", "b", "current"]);
    expect(store.getState().branchesSlice.currentBranchId).toBe("current");
    expect(selectAllBranchRevisionsLoaded(store.getState())).toBe(false);

    // The current branch's COMPLETE is not buffered: it sets the cutoff the
    // other copies' tips are compared with.
    completeWalk("current", 1000);
    expect(store.getState().revisionsSlice.revisionsLoaded.remote).toEqual({
      a: false,
      b: false,
      current: true,
    });

    answerTip("a", 2000);
    answerTip("b", 500);
    expect(hasWalkFor("b")).toBe(false);
    expect(selectAllBranchRevisionsLoaded(store.getState())).toBe(false);

    completeWalk("a", 2000);
    expect(selectAllBranchRevisionsLoaded(store.getState())).toBe(false);

    vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

    expect(store.getState().revisionsSlice.revisionsLoaded.remote).toEqual({
      a: true,
      b: true,
      current: true,
    });
    expect(selectAllBranchRevisionsLoaded(store.getState())).toBe(true);
  });

  it("clears archived, hidden-parent and reveal records for branches a batch lists again", () => {
    const base = rootReducer(undefined, { type: "init" });
    const archived = { ...entry("x", REMOTE), archived: true };
    const seeded: RootState = {
      ...base,
      branchesSlice: {
        ...base.branchesSlice,
        archivedBranches: { x: archived, keep: archived },
        hiddenArchivedParents: {
          x: {},
        } as unknown as RootState["branchesSlice"]["hiddenArchivedParents"],
        revealedArchivedBranchIds: ["x", "keep"],
        pendingVisibleArchivedBranchIds: ["x", "keep"],
      },
    };

    const next = rootReducer(
      seeded,
      loreBranchListEntries([entry("x", REMOTE), entry("y", LOCAL)])
    ).branchesSlice;

    expect(Object.keys(next.archivedBranches)).toEqual(["keep"]);
    expect(next.hiddenArchivedParents).toEqual({});
    expect(next.revealedArchivedBranchIds).toEqual(["keep"]);
    expect(next.pendingVisibleArchivedBranchIds).toEqual(["keep"]);
  });
});
