// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import { isEmptyOrZeros } from "../../utils/isEmptyOrZeros";
import { isPersonal } from "../../utils/isPersonal";
import {
  branchCategoryResolved,
  remoteArchiveDetectionResolved,
  remoteArchiveDetectionStarted,
} from "../actions/branchList";
import {
  archivedBranchInfoReceived,
  branchCopyConfirmed,
  branchArchived,
  loreBranchInfo,
  revealArchivedBranches,
  setCurrentBranchId,
} from "../slices/branchesSlice";
import { branchRefreshStarted } from "../slices/revisionsSlice";

import type { createParentWalkCategoryQueue } from "./parentWalkCategory";
import type { RootState } from "../store";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type { Dispatch, MiddlewareAPI } from "@reduxjs/toolkit";

export const isLocalOnlyMode = (state: RootState) =>
  state.revisionsSlice?.remoteListExpected === false;

export const LORE_NOT_FOUND = 79;

export type BranchInfoScope = "default" | "remote";
export type ResolveSource = "list" | "target" | "view" | "notify";
export type LocalOnlyInfoPurpose =
  | "refreshCommit"
  | "refreshPush"
  | "restore"
  | "archiveResolution";

type Waiter =
  | { purpose: "remoteCheck" }
  | { purpose: "resolve" }
  | { purpose: "parentCategory" }
  | { purpose: "refreshCommit" | "refreshPush" | "restore" }
  | {
      purpose: "archiveResolution";
      markerForced: boolean;
      entry: LoreBranchListEntryEventData;
    };

const WAITER_RANK: Record<Waiter["purpose"], number> = {
  restore: 0,
  remoteCheck: 1,
  archiveResolution: 2,
  refreshCommit: 3,
  refreshPush: 3,
  resolve: 4,
  parentCategory: 4,
};

interface IRecord {
  branchId: string;
  scope: BranchInfoScope;
  waiters: Waiter[];
  stale: boolean;
  cancelled: boolean;
  consumed: boolean;
}

type RemoteState = LoreBranchInfoEventData | "none" | "unknown";

interface IResolveRun {
  sources: Set<ResolveSource>;
  local?: LoreBranchInfoEventData;
  remote?: RemoteState;
}

export interface ILocalOnlyBranchInfoDeps {
  storeApi: MiddlewareAPI<Dispatch, RootState>;
  sendBranchInfo: (
    commandId: string,
    branchId: string,
    scope: BranchInfoScope
  ) => void;
  correlationId: () => string;
  dispatchInitialCopyWalk: (
    branchId: string,
    location: LoreBranchLocation,
    isCurrent: boolean
  ) => void;
  dispatchParentWalks: (
    pending: ReturnType<
      ReturnType<typeof createParentWalkCategoryQueue>["take"]
    >[number],
    branchId: string,
    personal: boolean
  ) => void;
  parentWalkCategories: ReturnType<typeof createParentWalkCategoryQueue>;
  branchesWithKnownCategory: Set<string>;
}

const copyFromInfo = (
  info: LoreBranchInfoEventData,
  location: LoreBranchLocation
): LoreBranchListEntryEventData => ({
  location,
  id: info.id,
  name: info.name,
  category: info.category,
  latest:
    location === LoreBranchLocation.LOCAL ? info.latest : info.latestRemote,
  stack: info.stack ?? [],
  creator: info.creator,
  created: info.created,
  isCurrent: false,
  archived: false,
});

const markerFromInfo = (
  info: LoreBranchInfoEventData
): LoreBranchListEntryEventData => ({
  ...copyFromInfo(
    info,
    isEmptyOrZeros(info.latestRemote)
      ? LoreBranchLocation.LOCAL
      : LoreBranchLocation.REMOTE
  ),
  archived: true,
});

export const createLocalOnlyBranchInfo = (deps: ILocalOnlyBranchInfoDeps) => {
  const {
    storeApi,
    sendBranchInfo,
    correlationId,
    dispatchInitialCopyWalk,
    dispatchParentWalks,
    parentWalkCategories,
    branchesWithKnownCategory,
  } = deps;

  let records: Record<string, IRecord> = Object.create(null);
  let index: Record<string, string> = Object.create(null);
  let runs: Record<string, IResolveRun> = Object.create(null);
  let climbed: Record<string, true> = Object.create(null);
  let localListEnded = false;
  let misconfiguredBridgeWarned = false;

  const indexKey = (scope: BranchInfoScope, branchId: string) =>
    `${scope}:${branchId}`;

  const state = () => storeApi.getState();
  const isListed = (branchId: string) => {
    const { list } = state().branchesSlice;
    return (
      list.local.some((b) => b.id === branchId) ||
      list.remote.some((b) => b.id === branchId)
    );
  };
  const archivedRecord = (branchId: string) =>
    state().branchesSlice.archivedBranches[branchId];
  const localEntry = (branchId: string) =>
    state().branchesSlice.list.local.find((b) => b.id === branchId);
  const hasRemoteCopy = (branchId: string) =>
    state().branchesSlice.list.remote.some((b) => b.id === branchId);

  const send = (branchId: string, scope: BranchInfoScope, waiter: Waiter) => {
    const key = indexKey(scope, branchId);
    const inFlight = index[key];
    if (inFlight !== undefined && records[inFlight]) {
      records[inFlight].waiters.push(waiter);
      return;
    }
    const commandId = correlationId();
    records[commandId] = {
      branchId,
      scope,
      waiters: [waiter],
      stale: false,
      cancelled: false,
      consumed: false,
    };
    index[key] = commandId;
    sendBranchInfo(commandId, branchId, scope);
  };

  const resend = (record: IRecord) => {
    const [first, ...rest] = record.waiters;
    send(record.branchId, record.scope, first);
    const commandId = index[indexKey(record.scope, record.branchId)];
    if (commandId !== undefined && records[commandId]) {
      records[commandId].waiters.push(...rest);
    }
  };

  const freeIndex = (record: IRecord, commandId: string) => {
    const key = indexKey(record.scope, record.branchId);
    if (index[key] === commandId) delete index[key];
  };

  const confirmCopy = (
    entry: LoreBranchListEntryEventData,
    loaded: boolean
  ) => {
    storeApi.dispatch(branchCopyConfirmed({ entry, loaded }));
  };

  const writeMarker = (entry: LoreBranchListEntryEventData): boolean => {
    if (archivedRecord(entry.id)) return false;
    if (isEmptyOrZeros(entry.latest)) return false;
    storeApi.dispatch(archivedBranchInfoReceived(entry));
    storeApi.dispatch(branchCategoryResolved(entry.id));
    return true;
  };

  const markKnown = (branchId: string) => {
    branchesWithKnownCategory.add(branchId);
  };

  const drainPhase4 = (
    branchId: string,
    kind: "archived" | "personal" | "drop"
  ) => {
    const pending = parentWalkCategories.take(branchId);
    if (pending.length === 0 || kind === "drop") return;
    const personal =
      kind === "personal" ||
      parentWalkCategories.categoryOf(
        branchId,
        state().branchesSlice.archivedBranches
      ) === "personal";
    for (const walk of pending) dispatchParentWalks(walk, branchId, personal);
  };

  const drainPhase4FromInfo = (info: LoreBranchInfoEventData) => {
    drainPhase4(info.id, isPersonal(info) ? "personal" : "drop");
  };

  const walkTargetCopy = (
    entry: LoreBranchListEntryEventData,
    location: LoreBranchLocation
  ) => {
    confirmCopy(entry, true);
    storeApi.dispatch(branchRefreshStarted({ branchId: entry.id, location }));
    dispatchInitialCopyWalk(entry.id, location, false);
  };

  const applyCurrentBranchSideEffect = (info: LoreBranchInfoEventData) => {
    const current = state();
    if (
      !current.branchesSlice.currentBranchId &&
      info.creator === current.usersSlice.currentUserId
    ) {
      storeApi.dispatch(setCurrentBranchId(info.id));
    }
  };

  const climb = (info: LoreBranchInfoEventData) => {
    const parent = info.parent;
    if (!parent || isEmptyOrZeros(parent) || climbed[parent]) return;
    climbed[parent] = true;
    if (isListed(parent) || archivedRecord(parent)) return;
    if (branchesWithKnownCategory.has(parent)) return;
    resolve(parent, "list");
  };

  const release = (branchId: string) => {
    storeApi.dispatch(remoteArchiveDetectionResolved(branchId));
  };

  const applyRemoteCheck = (info: LoreBranchInfoEventData) => {
    const branchId = info.id;
    if (isEmptyOrZeros(info.latestRemote)) return release(branchId);
    if (!isEmptyOrZeros(info.latest)) {
      warnMisconfiguredBridge(branchId);
      return release(branchId);
    }
    if (archivedRecord(branchId)) return release(branchId);
    const entry = localEntry(branchId);
    if (!entry) return release(branchId);
    const personal = isPersonal(entry);
    if (!info.archived) {
      confirmCopy(
        {
          ...entry,
          location: LoreBranchLocation.REMOTE,
          latest: info.latestRemote,
        },
        personal
      );
      if (!personal)
        dispatchInitialCopyWalk(branchId, LoreBranchLocation.REMOTE, false);
      return release(branchId);
    }
    if (personal) return release(branchId);
    writeMarker({
      ...entry,
      location: LoreBranchLocation.REMOTE,
      latest: info.latestRemote,
      archived: true,
    });
    storeApi.dispatch(branchArchived(branchId));
  };

  const warnMisconfiguredBridge = (branchId: string) => {
    if (misconfiguredBridgeWarned) return;
    misconfiguredBridgeWarned = true;
    console.warn(
      `[IpcMiddleware] Remote-scoped BRANCH_INFO for ${branchId} carries a local head; the bridge ignores Remote. Remote state treated as unknown.`
    );
  };

  const applyRefresh = (
    info: LoreBranchInfoEventData,
    purpose: "refreshCommit" | "refreshPush"
  ) => {
    if (archivedRecord(info.id)) return;
    const hasLocal = !isEmptyOrZeros(info.latest);
    const hasRemote = !isEmptyOrZeros(info.latestRemote);
    if (hasLocal)
      confirmCopy(copyFromInfo(info, LoreBranchLocation.LOCAL), true);
    if (hasRemote && (purpose === "refreshPush" || hasRemoteCopy(info.id))) {
      confirmCopy(copyFromInfo(info, LoreBranchLocation.REMOTE), true);
    }
  };

  const applyArchiveResolution = (
    info: LoreBranchInfoEventData,
    waiter: Extract<Waiter, { purpose: "archiveResolution" }>
  ) => {
    const decidesMarker =
      !isEmptyOrZeros(info.latest) && !info.archived && !isPersonal(info);
    if (waiter.markerForced || decidesMarker) writeMarker(markerFromInfo(info));
    storeApi.dispatch(branchArchived(info.id));
  };

  const settleResolve = (branchId: string, run: IResolveRun) => {
    const local = run.local;
    const remote = run.remote;
    if (!local || remote === undefined) return;
    delete runs[branchId];
    const sources = run.sources;
    const has = (s: ResolveSource) => sources.has(s);
    const asTarget = has("target") || has("view");
    const nonNotify = asTarget || has("list");

    if (isListed(branchId)) return drainPhase4(branchId, "drop");
    markKnown(branchId);
    if (archivedRecord(branchId)) {
      if (has("target"))
        storeApi.dispatch(revealArchivedBranches({ branchIds: [branchId] }));
      return drainPhase4(branchId, "archived");
    }

    const localHead = !isEmptyOrZeros(local.latest);
    const localArchived = localHead && !!local.archived;
    const localActive = localHead && !local.archived;
    const remoteInfo = typeof remote === "object" ? remote : null;
    const remoteActive = !!remoteInfo && !remoteInfo.archived;
    const remoteArchived = !!remoteInfo && !!remoteInfo.archived;
    const merged = remoteInfo
      ? { ...local, latestRemote: remoteInfo.latestRemote }
      : local;

    if (isPersonal(local)) {
      parentWalkCategories.markPersonal(branchId);
      if (asTarget || has("notify")) {
        if (localActive) {
          walkTargetCopy(
            copyFromInfo(merged, LoreBranchLocation.LOCAL),
            LoreBranchLocation.LOCAL
          );
          applyCurrentBranchSideEffect(local);
          if (remoteActive)
            confirmCopy(copyFromInfo(merged, LoreBranchLocation.REMOTE), true);
        } else if (asTarget && remoteActive) {
          walkTargetCopy(
            copyFromInfo(merged, LoreBranchLocation.REMOTE),
            LoreBranchLocation.REMOTE
          );
        }
      }
      drainPhase4(branchId, "personal");
      if (isListed(branchId)) climb(local);
      return;
    }

    const drawn: { kind: "lane" | "marker" | "nothing" } = { kind: "nothing" };
    const lane = (location: LoreBranchLocation) => {
      const entry = copyFromInfo(merged, location);
      if (asTarget || has("notify")) {
        walkTargetCopy(entry, location);
      } else {
        confirmCopy(entry, false);
        dispatchInitialCopyWalk(branchId, location, false);
      }
      drawn.kind = "lane";
    };
    const marker = (location: LoreBranchLocation) => {
      const written = writeMarker({
        ...copyFromInfo(merged, location),
        archived: true,
      });
      if (written && has("target"))
        storeApi.dispatch(revealArchivedBranches({ branchIds: [branchId] }));
      drawn.kind = "marker";
    };

    if (!localHead || (localArchived && remoteActive)) {
      if (nonNotify && remoteActive) lane(LoreBranchLocation.REMOTE);
      else if (nonNotify && remoteArchived) marker(LoreBranchLocation.REMOTE);
    } else if (localArchived) {
      if (nonNotify && remoteArchived) marker(LoreBranchLocation.REMOTE);
      else if (nonNotify && remote === "none") marker(LoreBranchLocation.LOCAL);
    } else if (localActive) {
      if (remoteArchived) marker(LoreBranchLocation.REMOTE);
      else {
        lane(LoreBranchLocation.LOCAL);
        if (remoteActive) lane(LoreBranchLocation.REMOTE);
        if (asTarget || has("notify")) applyCurrentBranchSideEffect(local);
      }
    }

    if (drawn.kind === "lane") {
      parentWalkCategories.markNonPersonal(branchId);
      drainPhase4(branchId, "drop");
      climb(local);
    } else if (drawn.kind === "marker") {
      drainPhase4(branchId, "archived");
    } else {
      parentWalkCategories.markNonPersonal(branchId);
      drainPhase4(branchId, "drop");
    }
  };

  const trySettle = (branchId: string) => {
    const run = runs[branchId];
    if (!run || !localListEnded) return;
    if (
      index[indexKey("default", branchId)] ||
      index[indexKey("remote", branchId)]
    )
      return;
    settleResolve(branchId, run);
  };

  const dropPhase4WithoutInfo = (commandId: string, branchId: string) => {
    if (parentWalkCategories.take(branchId).length === 0) return;
    console.warn(
      `[IpcMiddleware] BRANCH_INFO for ${branchId} ended without data; its merge parents are not drawn in local-only mode. commandId=${commandId}`
    );
  };

  const applyParentCategory = (info: LoreBranchInfoEventData) => {
    const branchId = info.id;
    markKnown(branchId);
    if (isListed(branchId)) return drainPhase4(branchId, "drop");
    if (archivedRecord(branchId)) return drainPhase4(branchId, "archived");
    if (isPersonal(info)) {
      parentWalkCategories.markPersonal(branchId);
      return drainPhase4(branchId, "personal");
    }
    parentWalkCategories.markNonPersonal(branchId);
    drainPhase4(branchId, "drop");
  };

  const resolveParentCategory = (branchId: string) => {
    send(branchId, "default", { purpose: "parentCategory" });
  };

  const resolve = (branchId: string, source: ResolveSource) => {
    if (archivedRecord(branchId)) {
      if (source === "target")
        storeApi.dispatch(revealArchivedBranches({ branchIds: [branchId] }));
      drainPhase4(branchId, "archived");
      return;
    }
    const run = runs[branchId];
    if (run) {
      run.sources.add(source);
      return;
    }
    runs[branchId] = { sources: new Set([source]) };
    send(branchId, "default", { purpose: "resolve" });
    send(branchId, "remote", { purpose: "resolve" });
  };

  const applyWaiter = (
    record: IRecord,
    info: LoreBranchInfoEventData,
    waiter: Waiter
  ) => {
    switch (waiter.purpose) {
      case "restore":
        if (info.archived) return;
        storeApi.dispatch(loreBranchInfo(info));
        for (const [location, head] of [
          [LoreBranchLocation.LOCAL, info.latest],
          [LoreBranchLocation.REMOTE, info.latestRemote],
        ] as const) {
          if (isEmptyOrZeros(head)) continue;
          storeApi.dispatch(
            branchRefreshStarted({ branchId: info.id, location })
          );
          dispatchInitialCopyWalk(info.id, location, false);
        }
        return;
      case "remoteCheck":
        return applyRemoteCheck(info);
      case "archiveResolution":
        return applyArchiveResolution(info, waiter);
      case "refreshCommit":
      case "refreshPush":
        return applyRefresh(info, waiter.purpose);
      case "parentCategory":
        return applyParentCategory(info);
      case "resolve": {
        const run = runs[record.branchId];
        if (!run) return;
        if (record.scope === "default") {
          run.local = info;
        } else if (!isEmptyOrZeros(info.latest)) {
          warnMisconfiguredBridge(record.branchId);
          run.remote = "unknown";
        } else {
          run.remote = isEmptyOrZeros(info.latestRemote) ? "none" : info;
        }
        trySettle(record.branchId);
        return;
      }
    }
  };

  const failWaiter = (
    record: IRecord,
    commandId: string,
    waiter: Waiter,
    errorType: number | undefined
  ) => {
    const { branchId, scope } = record;
    switch (waiter.purpose) {
      case "remoteCheck":
        if (errorType !== undefined && errorType !== LORE_NOT_FOUND) {
          console.warn(
            `[IpcMiddleware] Remote check for ${branchId} failed with errorType=${errorType}. commandId=${commandId}`
          );
        }
        return release(branchId);
      case "archiveResolution":
        if (waiter.markerForced)
          writeMarker({ ...waiter.entry, archived: true });
        storeApi.dispatch(branchArchived(branchId));
        return;
      case "resolve": {
        const run = runs[branchId];
        if (!run) return;
        if (scope === "remote") {
          if (errorType !== undefined && errorType !== LORE_NOT_FOUND) {
            console.warn(
              `[IpcMiddleware] Remote lookup for ${branchId} failed with errorType=${errorType}; resolving as no remote copy. commandId=${commandId}`
            );
          }
          run.remote = "none";
          trySettle(branchId);
          return;
        }
        delete runs[branchId];
        markKnown(branchId);
        dropPhase4WithoutInfo(commandId, branchId);
        return;
      }
      case "parentCategory":
        markKnown(branchId);
        dropPhase4WithoutInfo(commandId, branchId);
        return;
      default:
        return;
    }
  };

  return {
    resolve,
    resolveParentCategory,
    requestInfo(
      branchId: string,
      purpose: LocalOnlyInfoPurpose,
      options?: { markerForced: boolean; entry: LoreBranchListEntryEventData }
    ) {
      if (purpose === "archiveResolution") {
        if (!options) return;
        send(branchId, "default", { purpose, ...options });
        return;
      }
      send(branchId, "default", { purpose });
    },
    onLocalListEnd() {
      localListEnded = true;
      const current = state();
      const ids = current.branchesSlice.list.local.map((b) => b.id);
      if (ids.length > 0) storeApi.dispatch(remoteArchiveDetectionStarted(ids));
      for (const id of ids) send(id, "remote", { purpose: "remoteCheck" });

      const listedIds = new Set(ids);
      const {
        archivedBranches,
        pendingVisibleArchivedBranchIds,
        currentBranchId,
      } = current.branchesSlice;
      for (const id of pendingVisibleArchivedBranchIds) {
        if (!listedIds.has(id)) resolve(id, "list");
      }
      if (
        currentBranchId &&
        !listedIds.has(currentBranchId) &&
        !archivedBranches[currentBranchId]
      ) {
        resolve(currentBranchId, "target");
      }
      for (const branch of current.branchesSlice.list.local) {
        for (const stackEntry of branch.stack) {
          const ancestorId = stackEntry.branch;
          if (!ancestorId || isEmptyOrZeros(ancestorId)) continue;
          if (listedIds.has(ancestorId) || archivedBranches[ancestorId])
            continue;
          if (branchesWithKnownCategory.has(ancestorId)) continue;
          resolve(ancestorId, "list");
        }
      }
      for (const id of Object.keys(runs)) trySettle(id);
    },
    onReply(commandId: string, info: LoreBranchInfoEventData): boolean {
      const record = records[commandId];
      if (!record) return false;
      record.consumed = true;
      freeIndex(record, commandId);
      if (record.cancelled) {
        drainPhase4FromInfo(info);
        return true;
      }
      if (record.stale) {
        resend(record);
        return true;
      }
      const waiters = [...record.waiters].sort(
        (a, b) => WAITER_RANK[a.purpose] - WAITER_RANK[b.purpose]
      );
      for (const waiter of waiters) applyWaiter(record, info, waiter);
      return true;
    },
    onTerminal(commandId: string, errorType: number | undefined): boolean {
      const record = records[commandId];
      if (!record) return false;
      delete records[commandId];
      if (record.consumed) return true;
      freeIndex(record, commandId);
      if (record.cancelled) {
        parentWalkCategories.take(record.branchId);
        return true;
      }
      if (record.stale) {
        resend(record);
        return true;
      }
      for (const waiter of record.waiters)
        failWaiter(record, commandId, waiter, errorType);
      return true;
    },
    markStale(branchId: string) {
      const run = runs[branchId];
      for (const scope of ["default", "remote"] as const) {
        const commandId = index[indexKey(scope, branchId)];
        if (commandId !== undefined && records[commandId]) {
          records[commandId].stale = true;
          continue;
        }
        if (!run) continue;
        if (scope === "default" && run.local) {
          delete run.local;
          send(branchId, "default", { purpose: "resolve" });
        } else if (scope === "remote" && run.remote !== undefined) {
          delete run.remote;
          send(branchId, "remote", { purpose: "resolve" });
        }
      }
    },
    cancel(branchId: string) {
      for (const scope of ["default", "remote"] as const) {
        const key = indexKey(scope, branchId);
        const commandId = index[key];
        if (commandId !== undefined && records[commandId]) {
          records[commandId].cancelled = true;
        }
        delete index[key];
      }
      delete runs[branchId];
    },
    reset() {
      records = Object.create(null);
      index = Object.create(null);
      runs = Object.create(null);
      climbed = Object.create(null);
      localListEnded = false;
      misconfiguredBridgeWarned = false;
    },
  };
};

export type LocalOnlyBranchInfo = ReturnType<typeof createLocalOnlyBranchInfo>;
