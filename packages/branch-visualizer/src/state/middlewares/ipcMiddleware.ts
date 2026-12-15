// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";

import { platformEventHandlers } from "./handlers";
import { createFocusRevisionHandler } from "./handlers/focusRevision";
import {
  createLocalOnlyBranchInfo,
  isLocalOnlyMode,
} from "./localOnlyBranchInfo";
import { createParentWalkCategoryQueue } from "./parentWalkCategory";
import { boundWalk, createHeldWalkQueue, isBoundedWalk } from "./walkBounding";
import { LoreCommands } from "../../types/loreCommandsTypes";
import {
  EXTERNALLY_HANDLED_PLATFORM_TAGS,
  PlatformEventTag,
  extractPlatformEventTagName,
  parsePlatformEventJSON,
} from "../../types/platformEvents";
import {
  LoreLocation,
  isPlatformEvent,
  isLoreEvent,
  type IIpcProvider,
  type IpcCallbackPayload,
} from "../../types/types";
import {
  indexBranchCopies,
  isCopyComplete,
  locationKey,
  walkStartForCopy,
} from "../../utils/branchCopyWalk";
import { correlationId } from "../../utils/correlationId";
import { createBatchCoalescer } from "../../utils/createBatchCoalescer";
import {
  ARRIVAL_FLUSH_INTERVAL_MS,
  INITIAL_LOAD_REVISION_COUNT,
  DATED_FETCH_CAP,
  LORE_MAX_WALK_LENGTH,
} from "../../utils/graph/constants";
import { pendingHiddenArchivedParentWalks } from "../../utils/hiddenArchivedParentWalks";
import { isEmptyArchivedBranch } from "../../utils/isEmptyArchivedBranch";
import { isEmptyOrZeros } from "../../utils/isEmptyOrZeros";
import { isPersonal } from "../../utils/isPersonal";
import {
  firstProgressiveStep,
  scaleProgressiveStep,
} from "../../utils/progressiveStep";
import {
  recordBranchListEnded,
  recordRevisionFetchCompleted,
  recordRevisionFetchStarted,
  resetRevisionFetchTelemetry,
} from "../../utils/revisionFetchTelemetry";
import {
  newestBound,
  unfinishedCopyWalks,
} from "../../utils/unfinishedCopyWalks";
import { unresolvedUserName } from "../../utils/unresolvedUserName";
import {
  branchArchiveResolutionPending,
  branchCategoryResolved,
  branchInfoRequested,
  branchListRequested,
  branchMarkedRestorationPending,
  cancelPendingBranchInfo,
  localOnlyBranchInfoRequested,
  loreBranchListEnd,
  remoteArchiveDetectionResolved,
  remoteArchiveDetectionStarted,
  revisionInfoRequested,
  unlistedBranchResolveRequested,
} from "../actions/branchList";
import { progressiveLoadRequested } from "../actions/progressiveLoad";
import {
  getMissingParentRevisions,
  parentRevisionProbeRequested,
  revisionHistoryForRevision,
  revisionHistoryRequested,
} from "../actions/revisionHistory";
import {
  currentUserInfoRequested,
  userInfoRequested,
} from "../actions/userInfo";
import { selectRevealedArchivedBranchIds } from "../selectors/selectRevealedArchivedBranchIds";
import { selectRevisionsById } from "../selectors/selectRevisions";
import {
  archivedBranchCleared,
  archivedBranchInfoReceived,
  branchArchived,
  hiddenArchivedParentRegistered,
  loreBranchInfo,
  loreBranchListBegin,
  loreBranchListEntries,
  setCurrentBranchId,
} from "../slices/branchesSlice";
import {
  branchLaneSelected,
  focusRequestDropped,
  clearSelectedRevision,
  loreRevisionHistoryBatch,
  parentFetchSettled,
  parentFetchStarted,
  revisionsForBranchLoaded,
  revisionsForBranchesLoaded,
  setCurrentCutoffDate,
  setCurrentRevision,
  setInitialTimeSpan,
  setGraphVisibility,
  setProgressiveLoadStatus,
  setSelection,
} from "../slices/revisionsSlice";
import { loreUserInfoEntry, setCurrentUserId } from "../slices/usersSlice";

import type {
  IPendingParentWalk,
  ParentWalkLocation,
} from "./parentWalkCategory";
import type { RevisionHistoryPayload } from "./walkBounding";
import type { RevisionFetchShape } from "../../utils/revisionFetchTelemetry";
import type { IUnfinishedCopyWalk } from "../../utils/unfinishedCopyWalks";
import type {
  IRevisionMetadata,
  RevisionHistoryRequestedType,
} from "../actions/revisionHistory";
import type { RootState } from "../store";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type {
  Dispatch,
  MiddlewareAPI,
  ThunkMiddleware,
} from "@reduxjs/toolkit";

interface IPartialRevisionEntry {
  event: LoreRevisionHistoryEntryEventData;
  metadata: IRevisionMetadata;
  location: LoreBranchLocation;
  branchId: string;
}

const partialRevisionEntries: {
  [commandId: string]: IPartialRevisionEntry;
} = {};

const batchedRevisionEntries: {
  [commandId: string]: IPartialRevisionEntry[];
} = {};

let currentUserCommandId: string;
let currentRevisionCommandId: string | null = null;

// Tracks in-flight BRANCH_INFO requests
const pendingBranchInfoRequests: Set<string> = new Set();

const branchesWithKnownCategory: Set<string> = new Set();

// Archive detection has three paths. Path 1: the live `branchArchived` event.
// Path 2: the merge-parent chain, where a missing parent's BRANCH_INFO reports
// an archived branch. Path 3: the cold-start probe, a BRANCH_INFO for every
// branch present only in the local list to learn whether the remote archived it.

// Branch IDs requested via the Path 2 walk — only these route through the
// archived-detection path on BRANCH_INFO arrival.
const detectionBranchInfoIds: Set<string> = new Set();

// Branch IDs requested via Path 3 (remote-archive detection on cold start).
const remoteArchiveDetectionIds: Set<string> = new Set();

// Tracks Path 3 BRANCH_INFOs to warn if engine terminates without a data event.
const path3BranchInfoCommandIds: Map<string, string> = new Map();
let isPath3BranchInfoDispatch = false;

// Path 3 gate: which BRANCH_LIST streams have terminated this cycle, and
// one-shot flag so the trigger fires once per branchListRequested cycle.
const branchListEndsSeen: Set<LoreBranchLocation> = new Set();
let remoteListEventWarned = false;
let remoteArchiveDetectionTriggered = false;

const pendingRestoreBranchIds: Set<string> = new Set();

const archiveResolutionPendingIds: Set<string> = new Set();
// Archive-resolution BRANCH_INFOs, so one that terminates without a data event
// still resolves. A host may answer COMPLETE alone for a just-archived branch;
// leaving the flag set would let a later restore's BRANCH_INFO be misread as
// the archive resolution.
const archiveResolutionCommandIds: Map<string, string> = new Map();

export const pendingUserInfoRequests: Map<string, Set<string>> = new Map();

let currentBranchCommandId: string | null = null;
let pendingCurrentBranchFetch = false;
let currentBranchEntrySeen = false;
let cutoffDate: number | null = null;
let awaitingCurrentBranchCutoff = true;
const datedFetchEntryCounts: Record<string, number> = Object.create(null);

const heldWalkQueue = createHeldWalkQueue();
// `${locKey}:${branchId}` of branches already topped up to the cutoff this load
// cycle — one extra walk per lane, never a loop.
const cutoffTopUpKeys: Set<string> = new Set();
const progressiveCommandIds: Set<string> = new Set();
const parentResolutionCommandIds: Set<string> = new Set();

// Branch-phase fetches: the host streams each branch's Lore walk independently,
// so their COMPLETEs land spread over seconds. Processing each on arrival costs
// a full selector recompute + graph rebuild per branch, which starves the IPC
// queue; buffer them and flush once per ARRIVAL_FLUSH_INTERVAL_MS instead.
interface IBufferedBranchArrival {
  batch: IPartialRevisionEntry[];
  location: LoreBranchLocation;
  branchId: string;
  deferred: boolean;
}
const branchShapeCommandIds: Set<string> = new Set();
let bufferedBranchArrivals: IBufferedBranchArrival[] = [];

// A first load (current-branch or branch-shape walk) that completes while the
// graph is hidden was cancelled or answered from a partial cache, so it must not
// count as loaded. Its request is kept and replayed when the graph shows again.
interface IFirstLoadRequest {
  args: RevisionHistoryRequestedType["payload"];
  isCurrent: boolean;
}
const firstLoadRequests: Record<string, IFirstLoadRequest> =
  Object.create(null);
const firstLoadKeys: Record<string, true> = Object.create(null);
const firstLoadKey = ({ branchId, onlyLocal }: RevisionHistoryPayload) =>
  `${onlyLocal ? "local" : "remote"}:${branchId ?? ""}`;
let deferredFirstLoads: IFirstLoadRequest[] = [];
let arrivalFlushTimeoutId: ReturnType<typeof setTimeout> | null = null;

let progressiveRevisionsAdded = 0;
let progressiveStep: number | null = null;
// Caller-supplied length for this load cycle's two initial per-branch revision
// walks.
let configuredRevisionBatchSize: number | null = null;
let isProgressiveDispatch = false;
let isParentResolutionDispatch = false;
let isPersonalParentWalkDispatch = false;

interface ITipWalk {
  branchId: string;
  location: LoreBranchLocation;
  revisionId: string;
  timestamp?: number;
  isProgressive?: boolean;
}

interface IParentRevisionProbe {
  parentRevisionId: string;
  walks: ParentWalkLocation[];
  branchId?: string;
}

const parentRevisionProbes: Record<string, IParentRevisionProbe> = {};

const parentWalkCategories = createParentWalkCategoryQueue();
const branchInfoCommandBranchIds: Record<string, string> = Object.create(null);

// Called per walk and per parent probe; a linear scan of a list of thousands
// of branches each time dominated arrival flushes.
const listedBranchIds = new WeakMap<
  RootState["branchesSlice"]["list"],
  Set<string>
>();
const isListedBranch = (state: RootState, branchId: string) => {
  const list = state.branchesSlice.list;
  let ids = listedBranchIds.get(list);
  if (!ids) {
    ids = new Set();
    for (const b of list.local) ids.add(b.id);
    for (const b of list.remote) ids.add(b.id);
    listedBranchIds.set(list, ids);
  }
  return ids.has(branchId);
};

const remoteArchivedEntryFromInfo = (
  info: LoreBranchInfoEventData
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  id: info.id,
  name: info.name,
  category: info.category,
  latest: info.latestRemote,
  stack: info.stack,
  creator: info.creator,
  created: info.created,
  isCurrent: false,
  archived: true,
});
let pendingProgressiveCutoff: number | null = null;

// 0, negatives, fractions, NaN, Infinity and non-numbers are unusable lengths.
const toRevisionBatchSize = (value?: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : null;

export const createIPCMiddleware =
  (ipcProvider: IIpcProvider): ThunkMiddleware<RootState> =>
  (storeApi: MiddlewareAPI<Dispatch, RootState>) => {
    const isLocalOnly = () => isLocalOnlyMode(storeApi.getState());
    const localOnly = createLocalOnlyBranchInfo({
      storeApi,
      correlationId,
      sendBranchInfo: (commandId, branchId, scope) => {
        ipcProvider.send(commandId, LoreCommands.BRANCH_INFO, {
          Branch: branchId,
          ...(scope === "remote" ? { Remote: true } : {}),
        });
      },
      dispatchInitialCopyWalk: (branchId, location, isCurrent) =>
        dispatchInitialCopyWalk(branchId, location, isCurrent),
      dispatchParentWalks: (pending, branchId, personal) =>
        dispatchParentWalks(pending, branchId, personal),
      parentWalkCategories,
      branchesWithKnownCategory,
    });
    const handleFocusRevision = createFocusRevisionHandler();

    const unloadedRevisionTimestamps: Record<string, number> =
      Object.create(null);
    const tipWalks: Record<string, ITipWalk> = Object.create(null);
    let tipsAwaitingCutoff: ITipWalk[] = [];
    let tipsAwaitingShow: ITipWalk[] = [];
    const tipsAfterEmptyWalk: Record<string, ITipWalk> = Object.create(null);
    let tipIfWalkIsEmpty: ITipWalk | null = null;
    const hiddenParentWalkKeys: Record<string, string> = Object.create(null);
    const hiddenParentWalksInFlight: Record<string, number> =
      Object.create(null);

    const sendTipWalk = (tip: ITipWalk, isProgressive: boolean) => {
      const commandId = correlationId();
      tipWalks[commandId] = { ...tip, isProgressive };
      if (isProgressive) progressiveCommandIds.add(commandId);
      recordRevisionFetchStarted(
        commandId,
        isProgressive ? "progressive" : "branch"
      );
      ipcProvider.send(commandId, LoreCommands.REVISION_HISTORY, {
        Revision: tip.revisionId,
        Remote: tip.location === LoreBranchLocation.REMOTE,
        Local: tip.location === LoreBranchLocation.LOCAL,
        Length: 1,
        only_branch: true,
      });
    };

    const settleInitialTip = (tip: ITipWalk) => {
      const firstWalk: RevisionHistoryPayload = {
        branchId: tip.branchId,
        onlyLocal: tip.location === LoreBranchLocation.LOCAL,
        onlyRemote: tip.location === LoreBranchLocation.REMOTE,
        length: DATED_FETCH_CAP,
      };
      if (!storeApi.getState().revisionsSlice.graphVisible) {
        tipsAwaitingShow.push(tip);
        return;
      }
      const key = locationKey(tip.location);
      const isFirstLoadUnderWay =
        storeApi.getState().revisionsSlice.revisionsLoaded[key]?.[
          tip.branchId
        ] || firstLoadKeys[firstLoadKey(firstWalk)];
      if (isFirstLoadUnderWay) return;
      const timestamp = unloadedRevisionTimestamps[tip.revisionId];
      if (
        timestamp === undefined ||
        cutoffDate === null ||
        timestamp >= cutoffDate
      ) {
        storeApi.dispatch(
          revisionHistoryRequested(boundWalk(firstWalk, cutoffDate))
        );
        return;
      }
      bufferedBranchArrivals.push({
        batch: [],
        location: tip.location,
        branchId: tip.branchId,
        deferred: false,
      });
      if (arrivalFlushTimeoutId === null) {
        arrivalFlushTimeoutId = setTimeout(
          flushBranchArrivals,
          ARRIVAL_FLUSH_INTERVAL_MS
        );
      }
    };

    const releaseHeldWalks = () => {
      awaitingCurrentBranchCutoff = false;
      for (const { payload, isParentResolution } of heldWalkQueue.release()) {
        isParentResolutionDispatch = isParentResolution;
        storeApi.dispatch(
          revisionHistoryRequested(boundWalk(payload, cutoffDate))
        );
        isParentResolutionDispatch = false;
      }
      const tips = tipsAwaitingCutoff;
      tipsAwaitingCutoff = [];
      for (const tip of tips) sendTipWalk(tip, false);
    };

    const dispatchParentWalks = (
      pending: IPendingParentWalk,
      branchId: string,
      personal: boolean
    ) => {
      isParentResolutionDispatch = true;
      isPersonalParentWalkDispatch = personal;
      const datePersonal = personal && isLocalOnly();
      for (const walk of pending.walks) {
        const payload = {
          revisionId: pending.parentRevisionId,
          ...(personal ? {} : { branchId }),
          ...walk,
        };
        storeApi.dispatch(
          revisionHistoryRequested(
            datePersonal ? boundWalk(payload, cutoffDate) : payload
          )
        );
      }
      isParentResolutionDispatch = false;
      isPersonalParentWalkDispatch = false;
      if (personal) return;
      for (const walk of pending.walks) {
        storeApi.dispatch(
          hiddenArchivedParentRegistered({
            branchId,
            revisionId: pending.parentRevisionId,
            ...walk,
          })
        );
      }
    };

    const resolveParentWalks = (
      pending: IPendingParentWalk,
      branchId: string
    ) => {
      const state = storeApi.getState();
      if (isListedBranch(state, branchId)) return;
      const category = parentWalkCategories.categoryOf(
        branchId,
        state.branchesSlice.archivedBranches
      );
      if (category) {
        const dropNonPersonal =
          isLocalOnly() &&
          category === "nonPersonal" &&
          !state.branchesSlice.archivedBranches[branchId];
        if (!dropNonPersonal) {
          dispatchParentWalks(pending, branchId, category === "personal");
        }
        return;
      }
      const isFirstForBranch = parentWalkCategories.enqueue(branchId, pending);
      if (isLocalOnly()) {
        if (isFirstForBranch) localOnly.resolveParentCategory(branchId);
        return;
      }
      if (!isFirstForBranch || pendingBranchInfoRequests.has(branchId)) return;
      detectionBranchInfoIds.add(branchId);
      storeApi.dispatch(branchInfoRequested(branchId));
    };

    const sendDatedEntryWalk = (walk: RevisionHistoryPayload) => {
      if (awaitingCurrentBranchCutoff) {
        heldWalkQueue.hold(walk, false);
      } else {
        storeApi.dispatch(
          revisionHistoryRequested(boundWalk(walk, cutoffDate))
        );
      }
    };

    const dispatchInitialCopyWalk = (
      branchId: string,
      location: LoreBranchLocation,
      isCurrent: boolean,
      latest?: string
    ) => {
      if (isCurrent && !currentBranchCommandId) {
        currentBranchEntrySeen = true;
        pendingCurrentBranchFetch = true;
        storeApi.dispatch(
          revisionHistoryRequested({
            branchId,
            onlyLocal: location === LoreBranchLocation.LOCAL,
            onlyRemote: location === LoreBranchLocation.REMOTE,
            length: configuredRevisionBatchSize ?? INITIAL_LOAD_REVISION_COUNT,
            onlyBranch: false,
          })
        );
        pendingCurrentBranchFetch = false;
      } else if (configuredRevisionBatchSize !== null) {
        // Dated as well as counted: thousands of copies each walking a full
        // batch past the window exhausted the renderer heap.
        sendDatedEntryWalk({
          branchId,
          onlyLocal: location === LoreBranchLocation.LOCAL,
          onlyRemote: location === LoreBranchLocation.REMOTE,
          length: configuredRevisionBatchSize,
          onlyBranch: true,
        });
      } else if (latest && !isEmptyOrZeros(latest)) {
        const tip = { branchId, location, revisionId: latest };
        if (awaitingCurrentBranchCutoff) {
          tipsAwaitingCutoff.push(tip);
        } else {
          sendTipWalk(tip, false);
        }
      } else {
        sendDatedEntryWalk({
          branchId,
          onlyLocal: location === LoreBranchLocation.LOCAL,
          onlyRemote: location === LoreBranchLocation.REMOTE,
          length: DATED_FETCH_CAP,
        });
      }
    };

    const settleParentWalks = (info: LoreBranchInfoEventData) => {
      const pending = parentWalkCategories.take(info.id);
      if (pending.length === 0) return;
      const state = storeApi.getState();
      if (isListedBranch(state, info.id)) return;
      const personal = isPersonal(info);
      if (!personal && !state.branchesSlice.archivedBranches[info.id]) {
        storeApi.dispatch(
          archivedBranchInfoReceived(remoteArchivedEntryFromInfo(info))
        );
      }
      for (const walk of pending) {
        dispatchParentWalks(walk, info.id, personal);
      }
    };

    const hasBranchInfoInFlight = (branchId: string) =>
      Object.values(branchInfoCommandBranchIds).includes(branchId);

    const releaseBranchInfoRequest = (branchId: string) => {
      pendingBranchInfoRequests.delete(branchId);
      detectionBranchInfoIds.delete(branchId);
    };

    const settleParentWalksWithoutInfo = (
      commandId: string,
      branchId: string
    ) => {
      const pending = parentWalkCategories.take(branchId);
      if (pending.length === 0) return;
      if (isListedBranch(storeApi.getState(), branchId)) return;
      console.warn(
        `[IpcMiddleware] BRANCH_INFO for ${branchId} ended without data; walking its merge parents bounded by the cutoff. commandId=${commandId}`
      );
      for (const walk of pending) {
        dispatchParentWalks(walk, branchId, false);
      }
    };

    // A busy branch whose newest batch of revisions are all newer
    // than the cutoff renders as a lane cut off mid-screen — progressive load
    // only triggers off the global leftmost node, so it never fills the gap.
    // Walk such a lane once more, bounded by the cutoff. The request carries a
    // revisionId, so it takes the "other" shape: not buffered, not progressive,
    // so an empty result cannot cascade.
    const requestCutoffTopUps = (
      targets?: Array<{ branchId: string; location: LoreBranchLocation }>
    ) => {
      if (cutoffDate === null) return;
      const cutoff = cutoffDate;
      const state = storeApi.getState();
      const resolved = targets ?? [
        ...state.branchesSlice.list.local.map((b) => ({
          branchId: b.id,
          location: LoreBranchLocation.LOCAL,
        })),
        ...state.branchesSlice.list.remote.map((b) => ({
          branchId: b.id,
          location: LoreBranchLocation.REMOTE,
        })),
      ];
      const copiesById = {
        local: indexBranchCopies(state.branchesSlice.list.local),
        remote: indexBranchCopies(state.branchesSlice.list.remote),
      };

      for (const { branchId, location } of resolved) {
        if (!branchId) continue;
        const locKey = locationKey(location);
        const key = `${locKey}:${branchId}`;
        if (cutoffTopUpKeys.has(key)) continue;
        const entryCount = datedFetchEntryCounts[key];
        if (
          entryCount !== undefined &&
          entryCount < (configuredRevisionBatchSize ?? DATED_FETCH_CAP)
        ) {
          continue;
        }
        // Initial fetch hasn't landed yet; its flush re-checks this branch.
        if (!state.revisionsSlice.revisionsLoaded[locKey][branchId]) continue;
        const copy = copiesById[locKey][branchId];
        if (!copy) continue;
        const revisions = state.revisionsSlice.list;
        if (isCopyComplete(revisions, location, copy)) continue;
        const start = walkStartForCopy(revisions, location, copy);
        if (!start) continue;
        const oldest =
          revisions.local[branchId]?.[start] ??
          revisions.remote[branchId]?.[start];
        if (!oldest || oldest.metadata.timestamp <= cutoff) continue;
        cutoffTopUpKeys.add(key);
        storeApi.dispatch(
          revisionHistoryRequested({
            branchId,
            revisionId: start,
            onlyLocal: location === LoreBranchLocation.LOCAL,
            onlyRemote: location === LoreBranchLocation.REMOTE,
            date: cutoff,
            onlyBranch: true,
          })
        );
      }
    };

    const applyBranchInfo = (
      commandId: string,
      info: LoreBranchInfoEventData
    ) => {
      const branchId = info.id;
      path3BranchInfoCommandIds.delete(commandId);
      archiveResolutionCommandIds.delete(commandId);

      if (!pendingBranchInfoRequests.has(branchId)) {
        return;
      }
      pendingBranchInfoRequests.delete(branchId);
      branchesWithKnownCategory.add(branchId);
      const isDetection = detectionBranchInfoIds.delete(branchId);
      const isRestore = pendingRestoreBranchIds.delete(branchId);
      const isRemoteArchiveDetection =
        remoteArchiveDetectionIds.delete(branchId);
      const isArchiveResolution = archiveResolutionPendingIds.delete(branchId);

      if (isRestore) {
        storeApi.dispatch(loreBranchInfo(info));
        return;
      }

      if (isRemoteArchiveDetection) {
        const hasRemoteRevision = !isEmptyOrZeros(info.latestRemote);
        const currentState = storeApi.getState();
        const alreadyArchived =
          !!currentState.branchesSlice.archivedBranches[branchId];
        const localEntry = currentState.branchesSlice.list.local.find(
          (b) => b.id === branchId
        );

        if (!alreadyArchived && hasRemoteRevision && localEntry) {
          storeApi.dispatch(
            archivedBranchInfoReceived({
              ...localEntry,
              location: LoreBranchLocation.REMOTE,
              latest: info.latestRemote,
            })
          );
          storeApi.dispatch(branchCategoryResolved(branchId));
          storeApi.dispatch(branchArchived(branchId));
        } else {
          storeApi.dispatch(remoteArchiveDetectionResolved(branchId));
        }
        return;
      }

      if (isArchiveResolution) {
        const hasLocalRevision = !isEmptyOrZeros(info.latest);
        const isLocallyArchived = info.archived === true;
        if (hasLocalRevision && !isLocallyArchived && !isPersonal(info)) {
          const synthesizedEntry: LoreBranchListEntryEventData = {
            location: LoreBranchLocation.LOCAL,
            id: info.id,
            name: info.name,
            category: info.category,
            latest: info.latest,
            stack: info.stack,
            creator: info.creator,
            created: info.created,
            isCurrent: false,
            archived: true,
          };
          storeApi.dispatch(archivedBranchInfoReceived(synthesizedEntry));
          storeApi.dispatch(branchCategoryResolved(branchId));
        }
        storeApi.dispatch(branchArchived(branchId));
        return;
      }

      if (isDetection) {
        if (isListedBranch(storeApi.getState(), branchId)) return;
        if (!isPersonal(info)) {
          storeApi.dispatch(
            archivedBranchInfoReceived(remoteArchivedEntryFromInfo(info))
          );
        }
        return;
      }

      // Only the restore path may unarchive via loreBranchInfo's self-cleanup.
      const guardState = storeApi.getState();
      if (guardState.branchesSlice.archivedBranches[branchId]) {
        return;
      }

      storeApi.dispatch(loreBranchInfo(info));
      // Only set current branch for the current user during initial load
      const state = storeApi.getState();
      const hasNoCurrentBranch = !state.branchesSlice.currentBranchId;
      const isCreatedByCurrentUser =
        info.creator === state.usersSlice.currentUserId;
      if (hasNoCurrentBranch && isCreatedByCurrentUser) {
        storeApi.dispatch(setCurrentBranchId(branchId));
      }
    };

    const handleBranchInfoReply = (
      commandId: string,
      info: LoreBranchInfoEventData
    ) => {
      delete branchInfoCommandBranchIds[commandId];
      if (isPersonal(info)) parentWalkCategories.markPersonal(info.id);
      applyBranchInfo(commandId, info);
      settleParentWalks(info);
    };

    const parentResolutionBatches = createBatchCoalescer<IPartialRevisionEntry>(
      (entries) =>
        storeApi.dispatch(
          loreRevisionHistoryBatch({ entries, isParentResolution: true })
        ),
      ARRIVAL_FLUSH_INTERVAL_MS
    );

    // One merged batch, then per-branch bookkeeping: the cutoff top-up reads
    // the store, so it has to run after the merged batch has landed.
    const flushBranchArrivals = () => {
      arrivalFlushTimeoutId = null;
      const arrivals = bufferedBranchArrivals;
      bufferedBranchArrivals = [];
      if (arrivals.length === 0) return;

      const entries = arrivals.flatMap((arrival) => arrival.batch);
      if (entries.length > 0) {
        storeApi.dispatch(loreRevisionHistoryBatch({ entries }));
      }

      const settled = arrivals.filter((arrival) => !arrival.deferred);

      const loaded = settled.filter(({ branchId }) => branchId);
      if (loaded.length > 0) {
        storeApi.dispatch(
          revisionsForBranchesLoaded(
            loaded.map(({ branchId, location }) => ({ location, branchId }))
          )
        );
      }

      for (const { batch, location, branchId } of settled) {
        if (!branchId) continue;
        datedFetchEntryCounts[`${locationKey(location)}:${branchId}`] =
          batch.length;
      }
      requestCutoffTopUps(
        settled.map(({ branchId, location }) => ({ branchId, location }))
      );
    };

    // Per-entry dispatches copy the growing list each time, O(n²) in the branch
    // count. A host that replays the whole list in one task (Lore Desktop) lands
    // in two dispatches: the leading entry, then the rest on BRANCH_LIST_END.
    const branchListEntryBatches =
      createBatchCoalescer<LoreBranchListEntryEventData>((entries) => {
        storeApi.dispatch(loreBranchListEntries(entries));
        for (const entry of entries) {
          dispatchInitialCopyWalk(
            entry.id,
            entry.location,
            entry.isCurrent,
            entry.latest
          );
        }
      }, ARRIVAL_FLUSH_INTERVAL_MS);

    const finishProgressiveCommand = (commandId: string) => {
      progressiveCommandIds.delete(commandId);
      if (progressiveCommandIds.size > 0) return;
      if (pendingProgressiveCutoff !== null) {
        cutoffDate = pendingProgressiveCutoff;
        storeApi.dispatch(setCurrentCutoffDate(pendingProgressiveCutoff));
        pendingProgressiveCutoff = null;
      }

      const revisionsAdded = progressiveRevisionsAdded;
      progressiveRevisionsAdded = 0;
      if (progressiveStep !== null) {
        progressiveStep = scaleProgressiveStep(progressiveStep, revisionsAdded);
      }
      if (
        revisionsAdded === 0 &&
        cutoffDate !== null &&
        cutoffDate > 0 &&
        // Hidden graph: stand down instead of retrying with walks nobody is
        // watching; the visibility effect resumes on show.
        storeApi.getState().revisionsSlice.graphVisible
      ) {
        storeApi.dispatch(progressiveLoadRequested());
      } else {
        storeApi.dispatch(setProgressiveLoadStatus("idle"));
      }
    };

    ipcProvider.on((payload: IpcCallbackPayload) => {
      // Every other event may read the list (BRANCH_LIST_END does), so the
      // buffered entries land first.
      if (
        !isLoreEvent(payload) ||
        payload.event.tag !== LoreEventTag.BRANCH_LIST_ENTRY
      ) {
        branchListEntryBatches.flush();
      }
      if (isLoreEvent(payload)) {
        // TODO: refactor the lore event handlers out of this callback
        if (payload.event.tag === LoreEventTag.BRANCH_LIST_BEGIN) {
          storeApi.dispatch(loreBranchListBegin());
        }
        if (
          isLocalOnly() &&
          (payload.event.tag === LoreEventTag.BRANCH_LIST_ENTRY ||
            payload.event.tag === LoreEventTag.BRANCH_LIST_END) &&
          payload.event.data.location === LoreBranchLocation.REMOTE
        ) {
          if (!remoteListEventWarned) {
            remoteListEventWarned = true;
            console.warn(
              `[IpcMiddleware] REMOTE branch list event received in local-only mode; dropped. commandId=${payload.commandId}`
            );
          }
          return;
        }
        if (payload.event.tag === LoreEventTag.BRANCH_LIST_ENTRY) {
          branchListEntryBatches.push([payload.event.data]);
        }
        if (payload.event.tag === LoreEventTag.BRANCH_LIST_END) {
          branchListEndsSeen.add(payload.event.data.location);
          const localOnlyMode = isLocalOnly();
          const bothEndsSeen =
            branchListEndsSeen.has(LoreBranchLocation.LOCAL) &&
            (localOnlyMode ||
              branchListEndsSeen.has(LoreBranchLocation.REMOTE));
          const isSecondEnd =
            !localOnlyMode && !remoteArchiveDetectionTriggered && bothEndsSeen;
          if (bothEndsSeen) recordBranchListEnded();
          if (
            bothEndsSeen &&
            awaitingCurrentBranchCutoff &&
            !currentBranchEntrySeen
          ) {
            releaseHeldWalks();
          }

          if (localOnlyMode) localOnly.onLocalListEnd();
          // Seed pending state before loreBranchListEnd dispatch, else the overlay gate opens for one tick.
          const path3Candidates: string[] = [];
          if (isSecondEnd) {
            remoteArchiveDetectionTriggered = true;
            const preState = storeApi.getState();
            const remoteIds = new Set(
              preState.branchesSlice.list.remote.map((b) => b.id)
            );
            const preArchivedMap = preState.branchesSlice.archivedBranches;
            for (const localEntry of preState.branchesSlice.list.local) {
              if (remoteIds.has(localEntry.id)) continue;
              if (isPersonal(localEntry)) continue;
              if (branchesWithKnownCategory.has(localEntry.id)) continue;
              if (pendingBranchInfoRequests.has(localEntry.id)) continue;
              if (preArchivedMap[localEntry.id]) continue;
              path3Candidates.push(localEntry.id);
            }
            if (path3Candidates.length > 0) {
              storeApi.dispatch(remoteArchiveDetectionStarted(path3Candidates));
            }
          }

          storeApi.dispatch(loreBranchListEnd(payload.event.data));

          // Path 2 re-runs on every END once both streams have landed (idempotent, unlike Path 3's one-shot gate above).
          if (bothEndsSeen && !localOnlyMode) {
            const endState = storeApi.getState();
            const activeBranchIdSet = new Set<string>([
              ...endState.branchesSlice.list.local.map((b) => b.id),
              ...endState.branchesSlice.list.remote.map((b) => b.id),
            ]);
            const allActiveBranches = [
              ...endState.branchesSlice.list.local,
              ...endState.branchesSlice.list.remote,
            ];
            const archivedBranchMap = endState.branchesSlice.archivedBranches;
            for (const branch of allActiveBranches) {
              for (const stackEntry of branch.stack) {
                const ancestorId = stackEntry.branch;
                if (!ancestorId) continue;
                if (isEmptyOrZeros(ancestorId)) continue;
                if (activeBranchIdSet.has(ancestorId)) continue;
                if (branchesWithKnownCategory.has(ancestorId)) continue;
                if (pendingBranchInfoRequests.has(ancestorId)) continue;
                if (archivedBranchMap[ancestorId]) continue;
                detectionBranchInfoIds.add(ancestorId);
                storeApi.dispatch(branchInfoRequested(ancestorId));
              }
            }
          }

          for (const branchId of path3Candidates) {
            remoteArchiveDetectionIds.add(branchId);
            isPath3BranchInfoDispatch = true;
            storeApi.dispatch(branchInfoRequested(branchId));
            isPath3BranchInfoDispatch = false;
          }
        }
        if (payload.event.tag === LoreEventTag.BRANCH_INFO) {
          if (isLocalOnly()) {
            localOnly.onReply(payload.commandId, payload.event.data);
          } else {
            handleBranchInfoReply(payload.commandId, payload.event.data);
          }
        }
        if (payload.event.tag === LoreEventTag.REVISION_INFO) {
          if (
            currentRevisionCommandId &&
            payload.commandId === currentRevisionCommandId
          ) {
            storeApi.dispatch(setCurrentRevision(payload.event.data.revision));
            currentRevisionCommandId = null;
          }
        }
        if (payload.event.tag === LoreEventTag.AUTH_USER_INFO) {
          if (payload.commandId === currentUserCommandId) {
            storeApi.dispatch(setCurrentUserId(payload.event.data));
          }
          storeApi.dispatch(loreUserInfoEntry(payload.event.data));
          const pending = pendingUserInfoRequests.get(payload.commandId);
          if (pending) {
            pending.delete(payload.event.data.id);
          }
        }
        if (payload.event.tag === LoreEventTag.COMPLETE) {
          if (isLocalOnly()) {
            localOnly.onTerminal(payload.commandId, undefined);
          }
          const path3BranchId = path3BranchInfoCommandIds.get(
            payload.commandId
          );
          if (path3BranchId !== undefined) {
            path3BranchInfoCommandIds.delete(payload.commandId);
            const reason = "terminated with no data event";
            console.warn(
              `[IpcMiddleware] Path 3 BRANCH_INFO ${reason} for branch ${path3BranchId} — overlay may hang. commandId=${payload.commandId}`
            );
          }
          const archiveResolutionBranchId = archiveResolutionCommandIds.get(
            payload.commandId
          );
          if (archiveResolutionBranchId !== undefined) {
            archiveResolutionCommandIds.delete(payload.commandId);
            // No branch info means no local copy survives: same outcome as
            // the data path's no-local-revision case.
            if (archiveResolutionPendingIds.has(archiveResolutionBranchId)) {
              storeApi.dispatch(branchArchived(archiveResolutionBranchId));
            }
          }
          const branchInfoBranchId =
            branchInfoCommandBranchIds[payload.commandId];
          if (branchInfoBranchId !== undefined) {
            delete branchInfoCommandBranchIds[payload.commandId];
            if (!hasBranchInfoInFlight(branchInfoBranchId)) {
              releaseBranchInfoRequest(branchInfoBranchId);
              settleParentWalksWithoutInfo(
                payload.commandId,
                branchInfoBranchId
              );
            }
          }
        }
        if (payload.event.tag === LoreEventTag.COMPLETE) {
          const pending = pendingUserInfoRequests.get(payload.commandId);
          // Must drain on every terminal event: labels stay suppressed while a
          // creator has no usersSlice entry, so a stranded id means no label ever.
          if (pending) {
            // Cache unresolved IDs as unknown (resolved ones were already removed above)
            for (const id of pending) {
              storeApi.dispatch(
                loreUserInfoEntry({
                  id,
                  name: unresolvedUserName(),
                  isUnresolved: true,
                })
              );
            }
            pendingUserInfoRequests.delete(payload.commandId);
          }
        }
        const tip = tipWalks[payload.commandId];
        if (tip) {
          if (
            payload.event.tag === LoreEventTag.METADATA &&
            payload.event.data.key === "timestamp"
          ) {
            tip.timestamp ??= Number(payload.event.data.value.data);
          }
          if (payload.event.tag === LoreEventTag.COMPLETE) {
            delete tipWalks[payload.commandId];
            if (tip.timestamp) {
              unloadedRevisionTimestamps[tip.revisionId] = tip.timestamp;
            }
            if (tip.isProgressive) {
              finishProgressiveCommand(payload.commandId);
            } else {
              settleInitialTip(tip);
            }
            recordRevisionFetchCompleted(payload.commandId);
          }
          return;
        }
        const probe = parentRevisionProbes[payload.commandId];
        if (probe) {
          if (
            payload.event.tag === LoreEventTag.METADATA &&
            payload.event.data.key === "branch"
          ) {
            const branchId = payload.event.data.value.data;
            if (typeof branchId === "string" && branchId.length > 0) {
              probe.branchId = branchId;
            }
          }
          if (payload.event.tag === LoreEventTag.COMPLETE) {
            delete parentRevisionProbes[payload.commandId];
            const branchId = probe.branchId;
            if (branchId) {
              resolveParentWalks(
                {
                  parentRevisionId: probe.parentRevisionId,
                  walks: probe.walks,
                },
                branchId
              );
            }
          }
          return;
        }
        if (payload.event.tag === LoreEventTag.REVISION_HISTORY_ENTRY) {
          const partial = partialRevisionEntries[payload.commandId];
          if (!partial) return;

          if (partial.event) {
            if (!batchedRevisionEntries[payload.commandId]) {
              batchedRevisionEntries[payload.commandId] = [];
            }
            batchedRevisionEntries[payload.commandId].push(partial);
          }
          partialRevisionEntries[payload.commandId] = {
            location: partial.location,
            event: payload.event.data,
            metadata: {} as IRevisionMetadata,
            branchId: partial.branchId,
          };
        } else if (partialRevisionEntries[payload.commandId]) {
          if (payload.event.tag === LoreEventTag.METADATA) {
            // Normalize timestamp from string to number if needed
            const value =
              payload.event.data.key === "timestamp"
                ? Number(payload.event.data.value.data)
                : payload.event.data.value.data;
            partialRevisionEntries[payload.commandId] = {
              location: partialRevisionEntries[payload.commandId].location,
              event: partialRevisionEntries[payload.commandId].event,
              metadata: {
                ...partialRevisionEntries[payload.commandId].metadata,
                [payload.event.data.key]: value,
              },
              branchId: partialRevisionEntries[payload.commandId].branchId,
            };
            // Missing-parent detection — fetch BRANCH_INFO for unknown branches.
            if (payload.event.data.key === "branch") {
              const candidate = payload.event.data.value.data;
              if (typeof candidate === "string" && candidate.length > 0) {
                if (
                  !isListedBranch(storeApi.getState(), candidate) &&
                  !branchesWithKnownCategory.has(candidate)
                ) {
                  if (isLocalOnly()) {
                    localOnly.resolve(candidate, "list");
                  } else if (!pendingBranchInfoRequests.has(candidate)) {
                    detectionBranchInfoIds.add(candidate);
                    storeApi.dispatch(branchInfoRequested(candidate));
                  }
                }
              }
            }
          }
          if (payload.event.tag === LoreEventTag.COMPLETE) {
            const isProgressiveCmd = progressiveCommandIds.has(
              payload.commandId
            );
            const isParentResolutionCmd = parentResolutionCommandIds.has(
              payload.commandId
            );
            // Only the initial branch-phase fetches are coalesced. The current
            // branch gates the cutoff, and progressive/parent commands carry
            // their own post-processing, so all of those stay on the arrival path.
            const isBufferedBranchArrival =
              branchShapeCommandIds.has(payload.commandId) &&
              !isProgressiveCmd &&
              !isParentResolutionCmd;
            branchShapeCommandIds.delete(payload.commandId);

            const firstLoad = firstLoadRequests[payload.commandId];
            delete firstLoadRequests[payload.commandId];
            if (firstLoad) delete firstLoadKeys[firstLoadKey(firstLoad.args)];
            const deferFirstLoad =
              !!firstLoad &&
              !isProgressiveCmd &&
              !isParentResolutionCmd &&
              !storeApi.getState().revisionsSlice.graphVisible;
            if (deferFirstLoad) deferredFirstLoads.push(firstLoad);

            if (partialRevisionEntries[payload.commandId].event) {
              if (!batchedRevisionEntries[payload.commandId]) {
                batchedRevisionEntries[payload.commandId] = [];
              }
              batchedRevisionEntries[payload.commandId].push(
                partialRevisionEntries[payload.commandId]
              );
            }
            const batch = batchedRevisionEntries[payload.commandId];

            if (isBufferedBranchArrival) {
              const { location, branchId } =
                partialRevisionEntries[payload.commandId];
              // Captured before the per-command cleanup below: the flush runs
              // long after these records are deleted.
              bufferedBranchArrivals.push({
                batch: batch ?? [],
                location,
                branchId,
                deferred: deferFirstLoad,
              });
              if (arrivalFlushTimeoutId === null) {
                arrivalFlushTimeoutId = setTimeout(
                  flushBranchArrivals,
                  ARRIVAL_FLUSH_INTERVAL_MS
                );
              }
              // Stays at arrival time so durations still measure the host walk.
              recordRevisionFetchCompleted(payload.commandId);
              delete partialRevisionEntries[payload.commandId];
              delete batchedRevisionEntries[payload.commandId];
              return;
            }

            const entriesToStore =
              isParentResolutionCmd && batch
                ? batch.filter(
                    (entry) =>
                      !isListedBranch(
                        storeApi.getState(),
                        entry.metadata.branch
                      )
                  )
                : batch;
            if (entriesToStore?.length && !isProgressiveCmd) {
              if (isParentResolutionCmd) {
                parentResolutionBatches.push(entriesToStore);
              } else {
                storeApi.dispatch(
                  loreRevisionHistoryBatch({ entries: entriesToStore })
                );
              }
            }
            if (isParentResolutionCmd) {
              parentResolutionCommandIds.delete(payload.commandId);
              const hiddenParentWalkKey =
                hiddenParentWalkKeys[payload.commandId];
              if (hiddenParentWalkKey) {
                delete hiddenParentWalkKeys[payload.commandId];
                if (--hiddenParentWalksInFlight[hiddenParentWalkKey] <= 0) {
                  delete hiddenParentWalksInFlight[hiddenParentWalkKey];
                }
              }
            }
            if (
              partialRevisionEntries[payload.commandId].branchId &&
              !deferFirstLoad
            ) {
              storeApi.dispatch(
                revisionsForBranchLoaded({
                  location: partialRevisionEntries[payload.commandId].location,
                  branchId: partialRevisionEntries[payload.commandId].branchId,
                })
              );
            }

            if (
              deferFirstLoad &&
              currentBranchCommandId &&
              payload.commandId === currentBranchCommandId
            ) {
              // A truncated batch must not seed the cutoff; the replay will.
              currentBranchCommandId = null;
            } else if (
              // Current branch's COMPLETE seeds the progressive-load cutoff.
              currentBranchCommandId &&
              payload.commandId === currentBranchCommandId
            ) {
              currentBranchCommandId = null;
              if (batch?.length) {
                let oldestTimestamp = Infinity;
                let newestTimestamp = -Infinity;
                for (const entry of batch) {
                  const ts = entry.metadata.timestamp;
                  if (ts && ts < oldestTimestamp) oldestTimestamp = ts;
                  if (ts && ts > newestTimestamp) newestTimestamp = ts;
                }
                if (oldestTimestamp < Infinity) {
                  cutoffDate = oldestTimestamp;
                  storeApi.dispatch(setCurrentCutoffDate(oldestTimestamp));
                  requestCutoffTopUps();
                  if (newestTimestamp > -Infinity) {
                    storeApi.dispatch(
                      setInitialTimeSpan(newestTimestamp - oldestTimestamp)
                    );
                  }
                }
              }
              releaseHeldWalks();
            }

            const isProgressiveCommand = progressiveCommandIds.has(
              payload.commandId
            );
            const revisionsAddedBefore = progressiveRevisionsAdded;
            if (isProgressiveCommand && batch?.length) {
              const { branchId } = partialRevisionEntries[payload.commandId];
              if (branchId && isParentResolutionCmd) {
                const known =
                  storeApi.getState().revisionsSlice.parentResolutionRevisions;
                const entries = entriesToStore ?? [];
                if (entries.length > 0) {
                  storeApi.dispatch(
                    loreRevisionHistoryBatch({
                      entries,
                      isParentResolution: true,
                    })
                  );
                  progressiveRevisionsAdded += entries.filter(
                    ({ event }) => !known[event.revision]
                  ).length;
                }
              } else if (branchId) {
                const loaded = storeApi.getState().revisionsSlice.list;
                progressiveRevisionsAdded += batch.filter(
                  ({ event, metadata }) =>
                    !!metadata.branch &&
                    !loaded.local[metadata.branch]?.[event.revision] &&
                    !loaded.remote[metadata.branch]?.[event.revision]
                ).length;
                storeApi.dispatch(loreRevisionHistoryBatch({ entries: batch }));
              }
            }
            const tipAfterEmptyWalk = tipsAfterEmptyWalk[payload.commandId];
            delete tipsAfterEmptyWalk[payload.commandId];
            if (
              tipAfterEmptyWalk &&
              progressiveRevisionsAdded === revisionsAddedBefore
            ) {
              sendTipWalk(tipAfterEmptyWalk, isProgressiveCommand);
            }
            if (isProgressiveCommand) {
              finishProgressiveCommand(payload.commandId);
            }

            recordRevisionFetchCompleted(payload.commandId);
            storeApi.dispatch(
              parentFetchSettled({ commandId: payload.commandId })
            );
            delete partialRevisionEntries[payload.commandId];
            delete batchedRevisionEntries[payload.commandId];
          }
        }
      } else if (isPlatformEvent(payload)) {
        const platformEvent = parsePlatformEventJSON(payload.event);
        if (!platformEvent) {
          const tagName = extractPlatformEventTagName(payload.event);
          if (
            tagName === undefined ||
            !EXTERNALLY_HANDLED_PLATFORM_TAGS.has(tagName)
          ) {
            console.warn(
              "[IPC] Failed to parse platform event:",
              payload.event
            );
          }
          return;
        }

        if (
          platformEvent.tagName === PlatformEventTag.BRANCH_ARCHIVED ||
          platformEvent.tagName === PlatformEventTag.BRANCH_DELETED
        ) {
          parentResolutionBatches.flush();
        }

        if (
          platformEvent.tagName === PlatformEventTag.BRANCH_CREATED ||
          platformEvent.tagName === PlatformEventTag.BRANCH_COMMITTED ||
          platformEvent.tagName === PlatformEventTag.BRANCH_PUSHED ||
          platformEvent.tagName === PlatformEventTag.BRANCH_ARCHIVED ||
          platformEvent.tagName === PlatformEventTag.BRANCH_DELETED
        ) {
          localOnly.markStale(platformEvent.data.branchId);
        }

        if (
          platformEvent.tagName === PlatformEventTag.SELECTED_REVISION &&
          platformEvent.data.branchId.trim()
        ) {
          handleFocusRevision.cancel();
        }

        const handler =
          platformEvent.tagName === PlatformEventTag.FOCUS_REVISION
            ? handleFocusRevision
            : platformEventHandlers[platformEvent.tagName];
        if (handler) {
          handler(platformEvent, storeApi);
        }
      }
    });
    return (next) => async (action) => {
      next(action);

      if (
        setSelection.match(action) ||
        clearSelectedRevision.match(action) ||
        branchLaneSelected.match(action) ||
        (focusRequestDropped.match(action) && action.payload === undefined)
      ) {
        handleFocusRevision.cancel();
      }

      if (branchArchived.match(action)) {
        pendingBranchInfoRequests.delete(action.payload);
        remoteArchiveDetectionIds.delete(action.payload);
        archiveResolutionPendingIds.delete(action.payload);
        localOnly.cancel(action.payload);
      }

      if (archivedBranchCleared.match(action)) {
        localOnly.markStale(action.payload);
      }

      if (unlistedBranchResolveRequested.match(action)) {
        localOnly.resolve(action.payload.branchId, action.payload.source);
      }

      if (localOnlyBranchInfoRequested.match(action)) {
        const { branchId, purpose, markerForced, entry } = action.payload;
        localOnly.requestInfo(
          branchId,
          purpose,
          entry ? { markerForced: !!markerForced, entry } : undefined
        );
      }

      if (cancelPendingBranchInfo.match(action)) {
        pendingBranchInfoRequests.delete(action.payload);
        remoteArchiveDetectionIds.delete(action.payload);
        archiveResolutionPendingIds.delete(action.payload);
        localOnly.cancel(action.payload);
      }

      if (setGraphVisibility.match(action) && action.payload) {
        const replays = deferredFirstLoads;
        deferredFirstLoads = [];
        for (const { args, isCurrent } of replays) {
          pendingCurrentBranchFetch = isCurrent;
          storeApi.dispatch(revisionHistoryRequested(args));
          pendingCurrentBranchFetch = false;
        }
        const tips = tipsAwaitingShow;
        tipsAwaitingShow = [];
        for (const tip of tips) settleInitialTip(tip);
      }

      if (branchListRequested.match(action)) {
        branchListEntryBatches.reset();
        pendingBranchInfoRequests.clear();
        branchesWithKnownCategory.clear();
        detectionBranchInfoIds.clear();
        remoteArchiveDetectionIds.clear();
        path3BranchInfoCommandIds.clear();
        archiveResolutionCommandIds.clear();
        branchListEndsSeen.clear();
        remoteListEventWarned = false;
        localOnly.reset();
        remoteArchiveDetectionTriggered = false;
        pendingRestoreBranchIds.clear();
        archiveResolutionPendingIds.clear();
        currentBranchCommandId = null;
        pendingCurrentBranchFetch = false;
        currentBranchEntrySeen = false;
        cutoffDate = null;
        awaitingCurrentBranchCutoff = true;
        heldWalkQueue.reset();
        parentWalkCategories.reset();
        for (const key of Object.keys(branchInfoCommandBranchIds)) {
          delete branchInfoCommandBranchIds[key];
        }
        for (const key of Object.keys(datedFetchEntryCounts)) {
          delete datedFetchEntryCounts[key];
        }
        cutoffTopUpKeys.clear();
        progressiveCommandIds.clear();
        parentResolutionCommandIds.clear();
        for (const commandId of Object.keys(hiddenParentWalkKeys)) {
          delete hiddenParentWalkKeys[commandId];
        }
        for (const key of Object.keys(hiddenParentWalksInFlight)) {
          delete hiddenParentWalksInFlight[key];
        }
        // Drop a pending flush so branches from the previous load never land in
        // the new one.
        branchShapeCommandIds.clear();
        for (const commandId of Object.keys(firstLoadRequests)) {
          delete firstLoadRequests[commandId];
        }
        for (const key of Object.keys(firstLoadKeys)) {
          delete firstLoadKeys[key];
        }
        deferredFirstLoads = [];
        bufferedBranchArrivals = [];
        if (arrivalFlushTimeoutId !== null) {
          clearTimeout(arrivalFlushTimeoutId);
          arrivalFlushTimeoutId = null;
        }
        parentResolutionBatches.reset();
        for (const commandId of Object.keys(parentRevisionProbes)) {
          delete parentRevisionProbes[commandId];
        }
        for (const commandId of Object.keys(tipWalks)) {
          delete tipWalks[commandId];
        }
        for (const commandId of Object.keys(tipsAfterEmptyWalk)) {
          delete tipsAfterEmptyWalk[commandId];
        }
        for (const revisionId of Object.keys(unloadedRevisionTimestamps)) {
          delete unloadedRevisionTimestamps[revisionId];
        }
        tipsAwaitingCutoff = [];
        tipsAwaitingShow = [];
        progressiveRevisionsAdded = 0;
        progressiveStep = null;
        isProgressiveDispatch = false;
        isParentResolutionDispatch = false;
        isPersonalParentWalkDispatch = false;
        pendingProgressiveCutoff = null;
        configuredRevisionBatchSize = toRevisionBatchSize(
          action.payload?.revisionBatchSize
        );
        resetRevisionFetchTelemetry();
        ipcProvider.send(correlationId(), LoreCommands.BRANCH_LIST, {
          Local: true,
        });
        if (action.payload?.remoteBranchesEnabled !== false) {
          ipcProvider.send(correlationId(), LoreCommands.BRANCH_LIST, {
            Remote: true,
          });
        }
      } else if (branchInfoRequested.match(action)) {
        const branchId = action.payload;
        pendingBranchInfoRequests.add(branchId);
        const commandId = correlationId();
        if (isPath3BranchInfoDispatch) {
          path3BranchInfoCommandIds.set(commandId, branchId);
        }
        branchInfoCommandBranchIds[commandId] = branchId;
        if (archiveResolutionPendingIds.has(branchId)) {
          archiveResolutionCommandIds.set(commandId, branchId);
        }
        ipcProvider.send(commandId, LoreCommands.BRANCH_INFO, {
          Branch: branchId,
        });
      } else if (branchMarkedRestorationPending.match(action)) {
        pendingRestoreBranchIds.add(action.payload);
      } else if (branchArchiveResolutionPending.match(action)) {
        archiveResolutionPendingIds.add(action.payload);
      } else if (branchCategoryResolved.match(action)) {
        branchesWithKnownCategory.add(action.payload);
      } else if (revisionHistoryRequested.match(action)) {
        let walk = action.payload;
        if (!isBoundedWalk(walk) && !isPersonalParentWalkDispatch) {
          if (awaitingCurrentBranchCutoff) {
            heldWalkQueue.hold(walk, isParentResolutionDispatch);
            return;
          }
          walk = boundWalk(walk, cutoffDate);
        }
        const {
          branchId,
          onlyLocal,
          onlyRemote,
          revisionId,
          date,
          length,
          onlyBranch,
        } = walk;
        const commandId = correlationId();
        partialRevisionEntries[commandId] = {
          location: onlyLocal
            ? LoreBranchLocation.LOCAL
            : LoreBranchLocation.REMOTE,
          branchId: branchId || "",
        } as IPartialRevisionEntry;
        const isUncapped = length === undefined || length === -1;
        const commandArgs: Record<string, unknown> = {
          Revision: revisionId,
          Remote: onlyRemote,
          Local: onlyLocal,
          Length: isUncapped ? LORE_MAX_WALK_LENGTH : length,
          only_branch: onlyBranch ?? true,
          date,
        };
        if (branchId && !revisionId) {
          commandArgs.Branch = branchId;
        }
        // A walk already bounded by the cutoff needs no top-up.
        if (
          branchId &&
          isUncapped &&
          date !== undefined &&
          cutoffDate !== null &&
          date <= cutoffDate
        ) {
          cutoffTopUpKeys.add(`${onlyLocal ? "local" : "remote"}:${branchId}`);
        }
        if (pendingCurrentBranchFetch) {
          currentBranchCommandId = commandId;
        }
        if (isProgressiveDispatch) {
          progressiveCommandIds.add(commandId);
        }
        if (tipIfWalkIsEmpty) {
          tipsAfterEmptyWalk[commandId] = tipIfWalkIsEmpty;
        }
        if (isParentResolutionDispatch) {
          parentResolutionCommandIds.add(commandId);
          if (branchId && revisionId) {
            const key = `${branchId}:${revisionId}`;
            hiddenParentWalkKeys[commandId] = key;
            hiddenParentWalksInFlight[key] =
              (hiddenParentWalksInFlight[key] ?? 0) + 1;
          }
        }
        const shape: RevisionFetchShape = pendingCurrentBranchFetch
          ? "current"
          : isProgressiveDispatch
            ? "progressive"
            : isParentResolutionDispatch
              ? "parent"
              : branchId && !revisionId
                ? "branch"
                : "other";
        if (shape === "branch") {
          branchShapeCommandIds.add(commandId);
        }
        if (shape === "current" || shape === "branch") {
          firstLoadKeys[firstLoadKey(action.payload)] = true;
          firstLoadRequests[commandId] = {
            args: action.payload,
            isCurrent: shape === "current",
          };
        }
        recordRevisionFetchStarted(commandId, shape);
        if (shape === "parent") {
          storeApi.dispatch(parentFetchStarted({ commandId }));
        }
        ipcProvider.send(commandId, LoreCommands.REVISION_HISTORY, commandArgs);
      } else if (getMissingParentRevisions.match(action)) {
        for (const [parentRevisionId, revisionId] of Object.entries(
          action.payload
        )) {
          if (!isEmptyOrZeros(parentRevisionId)) {
            storeApi.dispatch(
              revisionHistoryForRevision({ revisionId, parentRevisionId })
            );
          }
        }
      } else if (revisionHistoryForRevision.match(action)) {
        const { parentRevisionId, revisionId } = action.payload;
        const sliceState = storeApi.getState().revisionsSlice;
        const revisions = sliceState.list;
        const revisionsLoading = sliceState.parentRevisionsLoading;
        const parentResolutionRevisions = sliceState.parentResolutionRevisions;
        if (revisionsLoading[parentRevisionId] !== "loading") return;
        const walks: IParentRevisionProbe["walks"] = [];
        // Same child revisionId can appear in both local and remote branch maps;
        // stop after the first match so we don't fetch the parent twice.
        outer: for (const location of Object.keys(revisions)) {
          const typedLocation = location as LoreLocation;
          for (const branchId of Object.keys(revisions[typedLocation])) {
            if (revisions[typedLocation][branchId][revisionId]) {
              walks.push({
                onlyLocal: typedLocation === LoreLocation.LOCAL,
                onlyRemote: typedLocation === LoreLocation.REMOTE,
              });
              break outer;
            }
          }
        }
        // Child sits in parentResolutionRevisions (bridge case).
        if (walks.length === 0 && parentResolutionRevisions[revisionId]) {
          walks.push({ onlyRemote: true });
        }
        if (walks.length === 0) return;
        const commandId = correlationId();
        parentRevisionProbes[commandId] = { parentRevisionId, walks };
        storeApi.dispatch(parentRevisionProbeRequested(parentRevisionId));
        ipcProvider.send(commandId, LoreCommands.REVISION_INFO, {
          Revision: parentRevisionId,
        });
      } else if (progressiveLoadRequested.match(action)) {
        const state = storeApi.getState();
        const { initialTimeSpan, currentCutoffDate } = state.revisionsSlice;
        if (currentCutoffDate === null) return;
        progressiveStep ??= firstProgressiveStep(
          initialTimeSpan,
          Object.keys(selectRevisionsById(state)).length
        );
        const step = progressiveStep;

        const revisions = state.revisionsSlice.list;
        const branchList = state.branchesSlice.list;
        const { archivedBranches } = state.branchesSlice;
        const revealedArchivedBranchIds =
          selectRevealedArchivedBranchIds(state);
        const localCopiesById = indexBranchCopies(branchList.local);
        const copies = [
          ...branchList.local.map((copy) => ({
            copy,
            location: LoreBranchLocation.LOCAL,
          })),
          ...branchList.remote.map((copy) => ({
            copy,
            location: LoreBranchLocation.REMOTE,
          })),
          ...revealedArchivedBranchIds.flatMap((id) => {
            const copy = archivedBranches[id];
            return copy && !isEmptyArchivedBranch(copy)
              ? [
                  {
                    copy,
                    location: isLocalOnly()
                      ? copy.location
                      : LoreBranchLocation.REMOTE,
                  },
                ]
              : [];
          }),
        ];

        const hiddenParentWalks = pendingHiddenArchivedParentWalks({
          hiddenArchivedParents: state.branchesSlice.hiddenArchivedParents,
          archivedBranches,
          revealedArchivedBranchIds,
          revisions,
          parentResolutionRevisions:
            state.revisionsSlice.parentResolutionRevisions,
        }).filter(
          ({ branchId, revisionId }) =>
            !hiddenParentWalksInFlight[`${branchId}:${revisionId}`]
        );

        const unfinished = unfinishedCopyWalks(
          revisions,
          copies,
          localCopiesById,
          unloadedRevisionTimestamps
        );
        if (hiddenParentWalks.length === 0 && unfinished.length === 0) return;
        let nextCutoffDate = currentCutoffDate - step;
        const isInWindow = ({ bound }: IUnfinishedCopyWalk) =>
          bound === undefined || bound >= nextCutoffDate;
        if (
          hiddenParentWalks.length === 0 &&
          unfinished.length > 0 &&
          !unfinished.some(isInWindow)
        ) {
          const newest = newestBound(unfinished);
          nextCutoffDate = newest > step ? newest - step : newest;
        }
        if (nextCutoffDate <= 0) {
          if (currentCutoffDate <= 1) {
            storeApi.dispatch(setProgressiveLoadStatus("idle"));
            return;
          }
          nextCutoffDate = 1;
        }
        storeApi.dispatch(setProgressiveLoadStatus("loading"));
        pendingProgressiveCutoff = nextCutoffDate;

        isProgressiveDispatch = true;
        isParentResolutionDispatch = true;
        for (const walk of hiddenParentWalks) {
          storeApi.dispatch(
            revisionHistoryRequested({ ...walk, date: nextCutoffDate })
          );
        }
        isParentResolutionDispatch = false;
        for (const walk of unfinished) {
          if (!isInWindow(walk)) continue;
          if (walk.nextUnknown) {
            tipIfWalkIsEmpty = {
              branchId: walk.copy.id,
              location: walk.location,
              revisionId: walk.nextUnknown,
            };
          }
          storeApi.dispatch(
            revisionHistoryRequested({
              branchId: walk.copy.id,
              revisionId: walk.start,
              onlyLocal: walk.location === LoreBranchLocation.LOCAL,
              onlyRemote: walk.location === LoreBranchLocation.REMOTE,
              date: nextCutoffDate,
            })
          );
          tipIfWalkIsEmpty = null;
        }
        isProgressiveDispatch = false;

        if (progressiveCommandIds.size === 0) {
          storeApi.dispatch(setProgressiveLoadStatus("idle"));
        }
      } else if (userInfoRequested.match(action)) {
        const { userIds } = action.payload;
        const existingUsers =
          storeApi.getState().usersSlice.list || Object.create(null);
        const inFlightUserIds = new Set(
          Array.from(pendingUserInfoRequests.values()).flatMap((s) =>
            Array.from(s)
          )
        );
        const idsToRequest = userIds.filter(
          (userId) => !existingUsers[userId] && !inFlightUserIds.has(userId)
        );
        if (idsToRequest.length === 0) return;
        const commandId = correlationId();
        pendingUserInfoRequests.set(commandId, new Set(idsToRequest));
        ipcProvider.send(commandId, LoreCommands.USER_INFO, {
          Ids: idsToRequest,
        });
      } else if (currentUserInfoRequested.match(action)) {
        const commandId = correlationId();
        currentUserCommandId = commandId;
        ipcProvider.send(commandId, LoreCommands.USER_INFO);
      } else if (revisionInfoRequested.match(action)) {
        const commandId = correlationId();
        if (action.payload.isCurrentRevision) {
          currentRevisionCommandId = commandId;
        }
        ipcProvider.send(commandId, LoreCommands.REVISION_INFO);
      }
    };
  };
