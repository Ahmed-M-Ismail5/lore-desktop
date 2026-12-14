// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import {
  BRANCH_LIST_SPLIT_ENABLED,
  type BranchListLocation,
} from "@renderer/utils/branchListScope";

import { loreBranchInfoRefresh } from "../actions/loreBranchInfoRefresh";
import { loreBranchList } from "../actions/loreBranchList";
import { branchFilterSelector } from "../selectors/branchFilterSelector";
import { repositoryIsLocalOnlySelector } from "../selectors/repositoryIsLocalOnlySelector";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../store";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export type BranchListTrigger =
  | "firstLoad"
  | "commit"
  | "merge"
  | "create"
  | "archive"
  | "push"
  | "sync"
  | "manual"
  | "remoteEnabled"
  | "view";

export type RefreshMode = "force" | "throttled" | "none";

export interface BranchListRefreshRule {
  local: RefreshMode;
  remote: RefreshMode;
}

const LOCAL_ONLY_CHANGE: BranchListRefreshRule = {
  local: "force",
  remote: "none",
};

const RULES: Record<BranchListTrigger, BranchListRefreshRule> = {
  firstLoad: { local: "force", remote: "throttled" },
  commit: LOCAL_ONLY_CHANGE,
  merge: LOCAL_ONLY_CHANGE,
  create: LOCAL_ONLY_CHANGE,
  archive: LOCAL_ONLY_CHANGE,
  // A push moves the server's tip; only push and sync touch the remote list.
  push: { local: "force", remote: "force" },
  sync: { local: "force", remote: "force" },
  manual: { local: "force", remote: "force" },
  // With the split off the remote half rides the combined local listing.
  remoteEnabled: {
    local: BRANCH_LIST_SPLIT_ENABLED ? "none" : "force",
    remote: "force",
  },
  view: { local: "throttled", remote: "throttled" },
};

export function branchListRefreshRule(
  trigger: BranchListTrigger
): BranchListRefreshRule {
  return RULES[trigger];
}

// The refresh resolves with each listing's final action; a failure or
// cancellation arrives as a rejected one. The local listing decides: remote
// fails routinely offline, and its own command record still shows the failure.
export function branchListRefreshOutcome(
  finals: unknown
): "ok" | "error" | "cancelled" {
  const all = Array.isArray(finals) ? finals : [];
  const local = all.filter(
    (final) =>
      (final as { meta?: { arg?: { location?: unknown } } } | null)?.meta?.arg
        ?.location === "local"
  );
  const failed = (local.length > 0 ? local : all).find((final) =>
    loreBranchList.rejected.match(final)
  ) as ReturnType<typeof loreBranchList.rejected> | undefined;
  if (!failed) return "ok";
  return isCancellation(failed.error) ? "cancelled" : "error";
}

// One listing per repository and location at a time: a commit, a merge and a
// sync landing together share the listing already running.
const inFlightListings: Record<string, Promise<unknown>> = Object.create(null);
const followUpListings: Record<string, Promise<unknown>> = Object.create(null);

// A cancelled listing settles late; forget it so a refresh dispatched right
// after the cancel starts its own instead of joining the dead one.
export function forgetInFlightListings(
  repositoryPath: string,
  location?: BranchListLocation
): void {
  const prefix = `${repositoryPath}\0${location ?? ""}`;
  for (const key of Object.keys(inFlightListings)) {
    if (key.startsWith(prefix)) delete inFlightListings[key];
  }
  for (const key of Object.keys(followUpListings)) {
    if (key.startsWith(prefix)) delete followUpListings[key];
  }
}

export function dispatchBranchListRefresh(
  dispatch: AppDispatch,
  repository: Pick<SliceRepository, "id" | "repositoryPath">,
  rule: BranchListRefreshRule,
  opts: {
    background?: boolean;
    showProgress?: boolean;
    userRequested?: boolean;
    // Ref of the operation every listing of this refresh runs for.
    operation?: string;
  } = {}
): Promise<unknown> {
  // A thunk so the Remote-filter check reads current state in this one place.
  const { operation, userRequested, ...localOpts } = opts;
  return dispatch((_dispatch, getState) => {
    const state = getState();
    // Judged by the target repo's path, not the loaded one: a commit can land
    // in a repo that is no longer the loaded one.
    const remoteEnabled =
      branchFilterSelector(state).remote &&
      !repositoryIsLocalOnlySelector(state, repository.repositoryPath);

    // Remote fails routinely offline or signed out: deferred, silent toast here;
    // remoteBranchesAlertMiddleware owns its one failure banner.
    const settled: Promise<unknown>[] = [];
    for (const location of ["local", "remote"] as const) {
      const mode = rule[location];
      if (mode === "none") continue;
      if (location === "remote" && !remoteEnabled) continue;
      const inFlightKey = `${repository.repositoryPath}\0${location}`;
      const launch = () => {
        const listing = Promise.resolve(
          dispatch(
            loreBranchList({
              repositoryId: repository.id,
              path: repository.repositoryPath,
              location,
              force: mode === "force",
              ...(location === "local"
                ? localOpts
                : { showDeferredProgress: true }),
              ...(operation && { operation }),
              ...(userRequested && { userRequested }),
            })
          )
        );
        inFlightListings[inFlightKey] = listing;
        const release = () => {
          if (inFlightListings[inFlightKey] === listing) {
            delete inFlightListings[inFlightKey];
          }
        };
        listing.then(release, release);
        return listing;
      };
      const running = inFlightListings[inFlightKey];
      if (!running) {
        settled.push(launch());
        continue;
      }
      if (mode !== "force") {
        settled.push(running);
        continue;
      }
      // A forced refresh follows a write the running listing may predate, so
      // it gets one listing after it; refreshes arriving meanwhile share that.
      let followUp = followUpListings[inFlightKey];
      if (!followUp) {
        const start = (settledResult: unknown) => {
          if (followUpListings[inFlightKey] !== followUp) return settledResult;
          delete followUpListings[inFlightKey];
          return launch();
        };
        followUp = running.then(start, start);
        followUpListings[inFlightKey] = followUp;
      }
      settled.push(followUp);
    }
    return Promise.all(settled);
  });
}

// Same precedence as lastLoadedRepositorySelectedBranchSelector: a switch does
// not rewrite isCurrent on the listed entries.
function currentBranchEntry(
  state: RootState,
  local: Record<string, LoreBranchListEntryEventData>
): LoreBranchListEntryEventData | undefined {
  const entries = Object.values(local);
  const selected = entries.find(
    (b) => b.id === state.branches.selectedBranchId
  );
  if (selected) return selected;
  return entries.find((b) => b.isCurrent);
}

const inFlightCurrentBranchRefreshes: Record<
  string,
  Promise<unknown>
> = Object.create(null);
const followUpCurrentBranchRefreshes: Record<
  string,
  Promise<unknown>
> = Object.create(null);

// After a commit or merge only the current branch's tip moved. Re-reads that
// one branch; relists everything when it is not in the list yet (the first
// commit of an empty repository) or the single read fails.
export function dispatchCurrentBranchRefresh(
  dispatch: AppDispatch,
  repository: Pick<SliceRepository, "id" | "repositoryPath">,
  fallbackRule: BranchListRefreshRule,
  opts: Parameters<typeof dispatchBranchListRefresh>[3] = {}
): Promise<unknown> {
  return dispatch(async (_dispatch, getState) => {
    const state = getState();
    const local = state.branches.list[repository.id]?.local;
    const current = local ? currentBranchEntry(state, local) : undefined;
    const fallback = () =>
      dispatchBranchListRefresh(dispatch, repository, fallbackRule, opts);
    if (!current) return fallback();

    const key = `${repository.repositoryPath}\0${current.name}`;
    const launch = () => {
      const read = Promise.resolve(
        dispatch(
          loreBranchInfoRefresh({
            repositoryId: repository.id,
            path: repository.repositoryPath,
            branch: current.name,
            ...(opts.operation && { operation: opts.operation }),
          })
        )
      );
      inFlightCurrentBranchRefreshes[key] = read;
      const release = () => {
        if (inFlightCurrentBranchRefreshes[key] === read) {
          delete inFlightCurrentBranchRefreshes[key];
        }
      };
      read.then(release, release);
      return read;
    };

    const running = inFlightCurrentBranchRefreshes[key];
    let read: Promise<unknown>;
    if (!running) {
      read = launch();
    } else {
      let followUp = followUpCurrentBranchRefreshes[key];
      if (!followUp) {
        const start = () => {
          if (followUpCurrentBranchRefreshes[key] === followUp) {
            delete followUpCurrentBranchRefreshes[key];
          }
          return launch();
        };
        followUp = running.then(start, start);
        followUpCurrentBranchRefreshes[key] = followUp;
      }
      read = followUp;
    }

    const result = await read;
    if (
      loreBranchInfoRefresh.fulfilled.match(result) &&
      result.payload &&
      getState().branches.list[repository.id]?.local[result.payload.id]
    ) {
      return [];
    }
    return fallback();
  });
}
