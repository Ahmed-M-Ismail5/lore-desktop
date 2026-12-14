// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import throttle from "lodash/throttle";

import { PlatformEventTag } from "../../../types/platformEvents";
import {
  branchInfoRequested,
  unlistedBranchResolveRequested,
} from "../../actions/branchList";
import { selectKnownBranchById } from "../../selectors/selectBranches";
import { viewedBranchChanged } from "../../slices/branchesSlice";
import { focusRequested } from "../../slices/revisionsSlice";
import { isLocalOnlyMode } from "../localOnlyBranchInfo";

import type { PlatformEventHandler } from "./types";
import type { PlatformEvent } from "../../../types/platformEvents";

export const applyEditorFocus = (
  branchId: string,
  revisionId: string,
  storeApi: Parameters<PlatformEventHandler>[1]
) => {
  const state = storeApi.getState();

  storeApi.dispatch(viewedBranchChanged(branchId));
  storeApi.dispatch(
    focusRequested({
      branchId,
      revisionId: revisionId?.trim() ? revisionId : null,
    })
  );

  if (isLocalOnlyMode(state)) {
    if (
      !state.branchesSlice.archivedBranches[branchId] &&
      !selectKnownBranchById(state, branchId)
    ) {
      storeApi.dispatch(
        unlistedBranchResolveRequested({ branchId, source: "view" })
      );
    }
    return;
  }
  if (!selectKnownBranchById(state, branchId)) {
    storeApi.dispatch(branchInfoRequested(branchId));
  }
};

const handleFocusRevisionImpl: PlatformEventHandler = (event, storeApi) => {
  const platformEvent = event as PlatformEvent;
  if (platformEvent.tagName !== PlatformEventTag.FOCUS_REVISION) return;

  const { branchId, revisionId } = platformEvent.data;
  if (!branchId || branchId.trim() === "") {
    console.warn("[FocusRevision] Invalid branchId: empty or whitespace");
    return;
  }

  applyEditorFocus(branchId, revisionId, storeApi);
};

// Trailing so the newest request in a burst still lands: dropping it left the
// graph on the previous branch while the host had already moved on. One per
// store, so visualizer instances never share a window or a queued call.
export const createFocusRevisionHandler = () =>
  throttle<PlatformEventHandler>(handleFocusRevisionImpl, 150, {
    leading: true,
    trailing: true,
  });
