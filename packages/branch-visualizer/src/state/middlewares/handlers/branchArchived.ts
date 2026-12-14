// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { PlatformEventTag } from "../../../types/platformEvents";
import { isPersonal } from "../../../utils/isPersonal";
import {
  branchArchiveResolutionPending,
  branchCategoryResolved,
  branchInfoRequested,
  cancelPendingBranchInfo,
  localOnlyBranchInfoRequested,
} from "../../actions/branchList";
import {
  archivedBranchInfoReceived,
  branchArchived,
} from "../../slices/branchesSlice";
import { isLocalOnlyMode } from "../localOnlyBranchInfo";

import type { PlatformEventHandler } from "./types";
import type { PlatformEvent } from "../../../types/platformEvents";

export const handleBranchArchived: PlatformEventHandler = (event, storeApi) => {
  const platformEvent = event as PlatformEvent;
  if (
    platformEvent.tagName !== PlatformEventTag.BRANCH_ARCHIVED &&
    platformEvent.tagName !== PlatformEventTag.BRANCH_DELETED
  ) {
    return;
  }

  const state = storeApi.getState();
  const { branchId } = platformEvent.data;
  const entry =
    state.branchesSlice.list.remote.find((b) => b.id === branchId) ??
    state.branchesSlice.list.local.find((b) => b.id === branchId);

  if (!entry) {
    storeApi.dispatch(cancelPendingBranchInfo(branchId));
    return;
  }

  if (isPersonal(entry)) {
    storeApi.dispatch(branchArchived(branchId));
    return;
  }

  const hasChildren =
    state.branchesSlice.list.local.some(
      (b) => b.stack[0]?.branch === branchId
    ) ||
    state.branchesSlice.list.remote.some(
      (b) => b.stack[0]?.branch === branchId
    ) ||
    Object.values(state.branchesSlice.archivedBranches).some(
      (b) => b.stack[0]?.branch === branchId
    );

  const archivedRevisionIds = new Set<string>([
    ...Object.keys(state.revisionsSlice.list.local[branchId] ?? {}),
    ...Object.keys(state.revisionsSlice.list.remote[branchId] ?? {}),
  ]);
  const isMergeReferenceToArchived = (revision: {
    parent?: string[];
    metadata?: { branch?: string };
  }): boolean => {
    if (revision.metadata?.branch === branchId) return false;
    const mergeParent = revision.parent?.[1];
    return !!mergeParent && archivedRevisionIds.has(mergeParent);
  };
  // Hosts that merge through a personal branch land those revisions in `parentResolutionRevisions`, not `list.local/remote`.
  const hasMergeReference =
    archivedRevisionIds.size > 0 &&
    ((["local", "remote"] as const).some((location) =>
      Object.values(state.revisionsSlice.list[location]).some((byBranch) =>
        Object.values(byBranch).some(isMergeReferenceToArchived)
      )
    ) ||
      Object.values(state.revisionsSlice.parentResolutionRevisions).some(
        isMergeReferenceToArchived
      ));

  if (isLocalOnlyMode(state)) {
    storeApi.dispatch(
      localOnlyBranchInfoRequested({
        branchId,
        purpose: "archiveResolution",
        markerForced: hasChildren || hasMergeReference,
        entry,
      })
    );
    return;
  }

  if (hasChildren || hasMergeReference) {
    storeApi.dispatch(archivedBranchInfoReceived(entry));
    storeApi.dispatch(branchCategoryResolved(branchId));
    storeApi.dispatch(branchArchived(branchId));
    return;
  }

  // Defer branchArchived until BRANCH_INFO reveals whether the user has a local copy.
  storeApi.dispatch(branchArchiveResolutionPending(branchId));
  storeApi.dispatch(branchInfoRequested(branchId));
};
