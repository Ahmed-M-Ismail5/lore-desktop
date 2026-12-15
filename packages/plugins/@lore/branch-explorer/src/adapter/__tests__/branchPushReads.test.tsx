// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createStoreWithIpcProvider } from "@lore-vcs/branch-visualizer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostIpcProvider } from "../HostIpcProvider";

import type { HostIpcProviderDeps } from "../HostIpcProvider";
import type { Branch, Revision } from "@lore-vcs/desktop-plugins-sdk";

const NOW_S = 1_800_000_000;
const DAY_S = 86_400;
const ME = "user-me";
const OTHER = "user-other";

const branch = (overrides: Partial<Branch> & { id: string }): Branch => ({
  location: "remote" as Branch["location"],
  name: overrides.id,
  category: "default",
  latest: `${overrides.id}-1`,
  stack: [],
  creator: OTHER,
  created: NOW_S - 30 * DAY_S,
  isCurrent: false,
  archived: false,
  ...overrides,
});

const revision = (
  branchId: string,
  hash: string,
  revisionNumber: number,
  timestamp: number,
  parent = ""
): Revision => ({
  revision: hash,
  revisionNumber,
  parent: [parent, ""],
  metadata: {
    timestamp,
    message: hash,
    branch: branchId,
    "merged-by": "",
    "created-by": OTHER,
    "committed-by": OTHER,
    "reviewed-by": "",
    "change-request": "",
    "status-checks": "",
  } as Revision["metadata"],
});

interface StreamCall {
  command: string;
  args: {
    branchIds?: string[];
    revision?: string;
    length?: number;
    onlyBranch?: boolean;
  };
}

function createHost(
  initialBranches: Branch[],
  history: Record<string, Revision[]>
) {
  const values: Record<string, unknown> = Object.create(null);
  const listeners: Record<string, ((value: unknown) => void)[]> =
    Object.create(null);
  values["repository.branches"] = initialBranches;
  values["repository.remoteBranchesEnabled"] = true;
  values["repository.currentBranch"] =
    initialBranches.find((b) => b.isCurrent) ?? null;
  values["repository.currentRevision"] = null;
  values["repository.currentUser"] = { id: ME, name: "Me" };
  values["repository.revisions"] = undefined;
  values["repository.archivedBranches"] = [];

  const set = (key: string, value: unknown) => {
    values[key] = value;
    for (const listener of listeners[key] ?? []) listener(value);
  };

  const streams: StreamCall[] = [];
  const deps: HostIpcProviderDeps = {
    data: {
      get: vi.fn(async (key: string) => values[key]),
      on: vi.fn((key: string, cb: (value: unknown) => void) => {
        (listeners[key] ??= []).push(cb);
        cb(values[key]);
        return {
          dispose: () => {
            listeners[key] = (listeners[key] ?? []).filter((l) => l !== cb);
          },
        };
      }),
    } as unknown as HostIpcProviderDeps["data"],
    commands: {
      call: vi.fn(async () => []),
      stream: vi.fn(
        (
          command: string,
          args: { branchIds?: string[]; revision?: string },
          observer: {
            next(item: unknown): void;
            complete(): void;
          }
        ) => {
          streams.push({ command, args });
          queueMicrotask(() => {
            if (command === "repository.fetchRevisions") {
              for (const id of args.branchIds ?? []) {
                observer.next({ branchId: id, revisions: history[id] ?? [] });
              }
            } else if (command === "repository.revisionHistory") {
              const match = Object.values(history)
                .flat()
                .find((r) => r.revision === args.revision);
              if (match) observer.next(match);
            }
            observer.complete();
          });
          return { cancel: vi.fn() };
        }
      ),
    } as unknown as HostIpcProviderDeps["commands"],
    log: vi.fn(),
  };
  return { deps, set, streams };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(200);
};

describe("Branch Explorer push-driven reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = async () => {
    const branches = [
      branch({
        id: "main",
        location: "local" as Branch["location"],
        isCurrent: true,
        latest: "main-2",
      }),
      branch({ id: "main", latest: "main-2" }),
      branch({ id: "shown", latest: "shown-1" }),
      branch({ id: "stale", latest: "stale-1" }),
    ];
    const history: Record<string, Revision[]> = {
      main: [
        revision("main", "main-2", 2, NOW_S - DAY_S, "main-1"),
        revision("main", "main-1", 1, NOW_S - 2 * DAY_S),
      ],
      shown: [revision("shown", "shown-1", 3, NOW_S - DAY_S, "main-1")],
      stale: [revision("stale", "stale-1", 4, NOW_S - 400 * DAY_S)],
    };
    const host = createHost(branches, history);
    const provider = new HostIpcProvider(host.deps);
    const send = vi.spyOn(provider, "send");
    const store = createStoreWithIpcProvider(provider);
    provider.init();
    store.dispatch({ type: "@@INIT_STORE" });
    store.dispatch({ type: "auth/currentUserInfo" });
    store.dispatch({
      type: "branches/branchListRequested",
      payload: { remoteBranchesEnabled: true },
    });
    await settle();
    send.mockClear();
    host.streams.length = 0;

    const push = async (id: string, tip: Revision) => {
      history[id] = [tip, ...history[id]];
      host.set(
        "repository.branches",
        branches.map((b) =>
          b.id === id && b.location === "remote"
            ? { ...b, latest: tip.revision }
            : b
        )
      );
      await settle();
    };
    const sendsFor = (command: string, id: string) =>
      send.mock.calls.filter(
        ([, name, args]) =>
          name === command && JSON.stringify(args ?? null).includes(`"${id}"`)
      );
    const streamsFor = (id: string) =>
      host.streams.filter((call) =>
        JSON.stringify(call.args).includes(`"${id}`)
      );
    return { store, provider, push, sendsFor, streamsFor, send, host };
  };

  it("loads a lane for the recent branch and none for the stale one", async () => {
    const { store, provider } = await setup();
    const loaded = store.getState().revisionsSlice.list.remote;
    expect(Object.keys(loaded["shown"] ?? {})).toEqual(["shown-1"]);
    expect(loaded["stale"]).toBeUndefined();
    provider.dispose();
  });

  it("makes no branch info or history request for a push to a branch not shown", async () => {
    const { store, provider, push, send, host } = await setup();

    await push("stale", revision("stale", "stale-2", 5, NOW_S, "stale-1"));

    expect(send).not.toHaveBeenCalledWith(
      expect.anything(),
      "lore_branch_info",
      expect.anything()
    );
    expect(send).not.toHaveBeenCalledWith(
      expect.anything(),
      "lore_revision_history",
      expect.anything()
    );
    expect(host.streams).toEqual([]);
    const entry = store
      .getState()
      .branchesSlice.list.remote.find((b) => b.id === "stale");
    expect(entry?.latest).toBe("stale-2");
    provider.dispose();
  });

  it("makes exactly one bounded read for a push to a shown branch", async () => {
    const { store, provider, push, sendsFor, streamsFor } = await setup();

    await push("shown", revision("shown", "shown-2", 5, NOW_S, "shown-1"));

    expect(sendsFor("lore_branch_info", "shown")).toHaveLength(1);
    expect(sendsFor("lore_revision_history", "shown")).toHaveLength(1);
    const reads = streamsFor("shown");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      command: "repository.fetchRevisions",
      args: { branchIds: ["shown"], onlyBranch: true },
    });
    expect(reads[0].args.length).toBeLessThanOrEqual(500);
    expect(
      Object.keys(store.getState().revisionsSlice.list.remote["shown"])
    ).toEqual(expect.arrayContaining(["shown-1", "shown-2"]));
    provider.dispose();
  });
});
