// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import { PlatformEventTag } from "../../../types/platformEvents";
import {
  branchInfoRequested,
  branchMarkedRestorationPending,
  localOnlyBranchInfoRequested,
  unlistedBranchResolveRequested,
} from "../../actions/branchList";
import { revisionHistoryRequested } from "../../actions/revisionHistory";
import { remoteBranchTipPushed } from "../../slices/branchesSlice";
import { branchRefreshStarted } from "../../slices/revisionsSlice";
import { isLocalOnlyMode } from "../localOnlyBranchInfo";

import type { PlatformEventHandler } from "./types";
import type { PlatformEvent } from "../../../types/platformEvents";
import type { RootState } from "../../store";

const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const hasLoadedRevisions = (
  revisions: Record<string, Record<string, unknown>>,
  branchId: string
): boolean =>
  hasOwn(revisions, branchId) && Object.keys(revisions[branchId]).length > 0;

const isBranchShown = (state: RootState, branchId: string): boolean => {
  const { branchesSlice, revisionsSlice, usersSlice } = state;
  if (branchesSlice.currentBranchId === branchId) return true;
  if (branchesSlice.viewedBranchId === branchId) return true;
  if (revisionsSlice.selectedBranchId === branchId) return true;
  if (branchesSlice.list.local.some((b) => b.id === branchId)) return true;
  const currentUserId = usersSlice.currentUserId;
  if (
    currentUserId &&
    branchesSlice.list.remote.some(
      (b) => b.id === branchId && b.creator === currentUserId
    )
  ) {
    return true;
  }
  return (
    hasLoadedRevisions(revisionsSlice.list.remote, branchId) ||
    hasLoadedRevisions(revisionsSlice.list.local, branchId)
  );
};

export const handleBranchPushed: PlatformEventHandler = (event, storeApi) => {
  const platformEvent = event as PlatformEvent;
  if (platformEvent.tagName !== PlatformEventTag.BRANCH_PUSHED) return;

  const state = storeApi.getState();
  const { branchId, revisionId } = platformEvent.data;
  const remoteRevisions = state.revisionsSlice.list.remote[branchId];
  const isActive =
    state.branchesSlice.list.local.some((b) => b.id === branchId) ||
    state.branchesSlice.list.remote.some((b) => b.id === branchId);
  const isArchived = hasOwn(state.branchesSlice.archivedBranches, branchId);

  // Idempotent skip: we already know this push for an active branch.
  if (isActive && remoteRevisions?.[revisionId]) {
    return;
  }

  const localOnly = isLocalOnlyMode(state);
  if (
    !isArchived &&
    (isActive || !localOnly) &&
    !isBranchShown(state, branchId)
  ) {
    storeApi.dispatch(remoteBranchTipPushed({ branchId, revisionId }));
    return;
  }

  if (localOnly) {
    if (!isActive && !isArchived) {
      storeApi.dispatch(
        unlistedBranchResolveRequested({ branchId, source: "notify" })
      );
      return;
    }
    storeApi.dispatch(
      localOnlyBranchInfoRequested({
        branchId,
        purpose: isArchived ? "restore" : "refreshPush",
      })
    );
    if (isArchived) return;
  } else {
    if (isArchived) {
      storeApi.dispatch(branchMarkedRestorationPending(branchId));
    }
    storeApi.dispatch(branchInfoRequested(branchId));
  }

  storeApi.dispatch(
    branchRefreshStarted({ branchId, location: LoreBranchLocation.REMOTE })
  );
  storeApi.dispatch(revisionHistoryRequested({ branchId, onlyRemote: true }));
};
