// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoreCommands } from "../types/loreCommandsTypes";
import { branchListRequested } from "./actions/branchList";
import { progressiveLoadRequested } from "./actions/progressiveLoad";
import { selectAllBranchesFullyLoaded } from "./selectors/selectAllBranchesFullyLoaded";
import { createStoreWithIpcProvider } from "./store";
import { ARRIVAL_FLUSH_INTERVAL_MS } from "../utils/graph/constants";

import type { IpcCallbackPayload } from "../types/types";

const ZEROS = "0".repeat(32);
const DAY = 86_400_000;
const LOCAL = LoreBranchLocation.LOCAL;
const REMOTE = LoreBranchLocation.REMOTE;

interface IRepoRevision {
  id: string;
  branch: string;
  timestamp: number;
  parent: string;
}

interface IRepoBranch {
  id: string;
  latest: string;
  parentBranch: string | null;
  forkRevision: string | null;
}

const createRepo = () => {
  const revisions: Record<string, IRepoRevision> = Object.create(null);
  const branches: IRepoBranch[] = [];
  const addBranch = (
    id: string,
    parentBranch: string | null,
    count: number,
    firstTimestamp: number,
    interval: number
  ) => {
    const forkRevision =
      branches.find((branch) => branch.id === parentBranch)?.latest ?? null;
    let parent = forkRevision ?? ZEROS;
    for (let index = 0; index < count; index += 1) {
      const revisionId = `${id}-${index}`;
      revisions[revisionId] = {
        id: revisionId,
        branch: id,
        timestamp: firstTimestamp + index * interval,
        parent,
      };
      parent = revisionId;
    }
    branches.push({ id, latest: parent, parentBranch, forkRevision });
  };
  return { revisions, branches, addBranch };
};

const burstRepo = ({ reachableAugustBranches = true } = {}) => {
  const repo = createRepo();
  repo.addBranch("main", null, 400, Date.UTC(2024, 1, 4), 2 * DAY);
  for (let index = 0; index < 36; index += 1) {
    repo.addBranch(
      `august-${index}`,
      "main",
      5,
      Date.UTC(2026, 7, 1) + index * 4 * 3_600_000,
      3_600_000
    );
  }
  for (let index = 0; index < 3; index += 1) {
    repo.addBranch(
      `november-${index}`,
      "main",
      5,
      Date.UTC(2026, 10, 15) + index * 3_600_000,
      600_000
    );
  }
  repo.addBranch("new-1", "main", 5, Date.UTC(2026, 11, 5), 600_000);
  repo.addBranch("new-child", "new-1", 3, Date.UTC(2026, 11, 5, 2), 600_000);
  repo.addBranch("walk-depth-test", "new-1", 210, Date.UTC(2026, 11, 9), 1_880);
  if (!reachableAugustBranches) {
    for (const id of Object.keys(repo.revisions)) {
      if (id.startsWith("august-")) delete repo.revisions[id];
    }
  }
  return repo;
};

interface IWalkArgs {
  Revision?: string;
  Branch?: string;
  Length?: number;
  only_branch?: boolean;
  date?: number;
}

const createHarness = (repo: ReturnType<typeof createRepo>) => {
  let emit: (payload: IpcCallbackPayload) => void = () => {};
  const queue: Array<{
    commandId: string;
    commandName: string;
    args: unknown;
  }> = [];
  const walks: Array<{ date?: number; entries: number }> = [];
  const store = createStoreWithIpcProvider({
    send: (commandId, commandName, args) => {
      queue.push({ commandId, commandName, args });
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

  const answerWalk = (commandId: string, args: IWalkArgs) => {
    const start =
      args.Revision ||
      repo.branches.find((branch) => branch.id === args.Branch)?.latest;
    const startBranch = start ? repo.revisions[start]?.branch : undefined;
    let revision = start ? repo.revisions[start] : undefined;
    let entries = 0;
    while (revision && entries < (args.Length ?? Infinity)) {
      if (args.date && revision.timestamp < args.date) break;
      const crossedBranch =
        !!args.only_branch && revision.branch !== startBranch;
      lore(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
        revision: revision.id,
        revisionNumber: 1,
        parent: [revision.parent, ""],
      });
      lore(commandId, LoreEventTag.METADATA, {
        key: "timestamp",
        value: { tag: 0, tagName: "number", data: revision.timestamp },
      });
      lore(commandId, LoreEventTag.METADATA, {
        key: "branch",
        value: { tag: 0, tagName: "string", data: revision.branch },
      });
      if (crossedBranch) break;
      entries += 1;
      revision = repo.revisions[revision.parent];
    }
    walks.push({ date: args.date, entries });
    lore(commandId, LoreEventTag.COMPLETE, { status: 0 });
  };

  const settle = () => {
    for (let pass = 0; pass < 1000; pass += 1) {
      while (queue.length > 0) {
        const { commandId, commandName, args } = queue.shift()!;
        if (commandName === LoreCommands.REVISION_HISTORY) {
          answerWalk(commandId, args as IWalkArgs);
        } else if (commandName !== LoreCommands.BRANCH_LIST) {
          lore(commandId, LoreEventTag.COMPLETE, { status: 0 });
        }
      }
      vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);
      if (queue.length === 0) return;
    }
    throw new Error("the load never settled");
  };

  const loadInitialGraph = (currentBranchId: string) => {
    store.dispatch(branchListRequested({ remoteBranchesEnabled: true }));
    for (const branch of repo.branches) {
      lore("list", LoreEventTag.BRANCH_LIST_ENTRY, {
        location: REMOTE,
        id: branch.id,
        name: branch.id,
        category: "default",
        latest: branch.latest,
        stack: branch.parentBranch
          ? [{ branch: branch.parentBranch, revision: branch.forkRevision }]
          : [],
        creator: "user-1",
        created: 0,
        isCurrent: branch.id === currentBranchId,
        archived: false,
      });
    }
    lore("list", LoreEventTag.BRANCH_LIST_END, {
      location: REMOTE,
      count: repo.branches.length,
    });
    lore("list-local", LoreEventTag.BRANCH_LIST_END, {
      location: LOCAL,
      count: 0,
    });
    settle();
    walks.length = 0;
  };

  const roundsSoFar = () =>
    new Set(walks.map((walk) => walk.date).filter(Boolean)).size;

  const panUntilFullyLoaded = () => {
    let roundsUntilEveryBranchShows: number | null = null;
    for (let trigger = 0; trigger < 1000; trigger += 1) {
      if (selectAllBranchesFullyLoaded(store.getState())) break;
      const commandsBefore = walks.length;
      store.dispatch(progressiveLoadRequested());
      settle();
      if (walks.length === commandsBefore) break;
      const { remote } = store.getState().revisionsSlice.list;
      if (
        roundsUntilEveryBranchShows === null &&
        repo.branches.every(
          (branch) => Object.keys(remote[branch.id] ?? {}).length > 0
        )
      ) {
        roundsUntilEveryBranchShows = roundsSoFar();
      }
    }
    const rounds = roundsSoFar();
    return {
      fullyLoaded: selectAllBranchesFullyLoaded(store.getState()),
      rounds,
      commands: walks.length,
      roundsUntilEveryBranchShows,
    };
  };

  return { store, loadInitialGraph, panUntilFullyLoaded };
};

describe("progressive load rounds through the real store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads a burst branch, the gaps behind it and a sparse main in a few rounds and walks", () => {
    const { loadInitialGraph, panUntilFullyLoaded } =
      createHarness(burstRepo());
    loadInitialGraph("walk-depth-test");

    const result = panUntilFullyLoaded();

    expect(result.fullyLoaded).toBe(true);
    expect(result.roundsUntilEveryBranchShows).toBeLessThanOrEqual(15);
    expect(result.rounds).toBeLessThanOrEqual(25);
    expect(result.commands).toBeLessThanOrEqual(100);
  });

  it("stops requesting rounds when the remaining history cannot be reached", () => {
    const { store, loadInitialGraph, panUntilFullyLoaded } = createHarness(
      burstRepo({ reachableAugustBranches: false })
    );
    loadInitialGraph("walk-depth-test");

    const result = panUntilFullyLoaded();
    const commandsWhenParked = result.commands;
    const again = panUntilFullyLoaded();

    expect(result.fullyLoaded).toBe(false);
    expect(store.getState().revisionsSlice.progressiveLoadStatus).toBe("idle");
    expect(again.commands).toBe(commandsWhenParked);
  });
});
