// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { handleBranchArchived } from "./branchArchived";
import { handleBranchCommitted } from "./branchCommitted";
import { handleBranchCreated } from "./branchCreated";
import { handleBranchPushed } from "./branchPushed";
import { handleBranchSwitched } from "./branchSwitched";
import { handleBranchSynced } from "./branchSynced";
import { handleBranchUnarchived } from "./branchUnarchived";
import { handleFilter } from "./filter";
import { handleLanguageChanged } from "./languageChanged";
import { handleRewoundStateChanged } from "./rewoundStateChanged";
import { handleSelectedRevision } from "./selectedRevision";
import { handleVisibleArchivedBranches } from "./visibleArchivedBranches";
import { PlatformEventTag } from "../../../types/platformEvents";

import type { PlatformEventHandler } from "./types";

// FOCUS_REVISION is absent: its handler is throttled, so the IPC middleware
// creates one per store (createFocusRevisionHandler).
export const platformEventHandlers: Record<
  Exclude<PlatformEventTag, PlatformEventTag.FOCUS_REVISION>,
  PlatformEventHandler
> = {
  [PlatformEventTag.BRANCH_SWITCHED]: handleBranchSwitched,
  [PlatformEventTag.BRANCH_CREATED]: handleBranchCreated,
  [PlatformEventTag.BRANCH_COMMITTED]: handleBranchCommitted,
  [PlatformEventTag.BRANCH_PUSHED]: handleBranchPushed,
  [PlatformEventTag.BRANCH_ARCHIVED]: handleBranchArchived,
  [PlatformEventTag.BRANCH_DELETED]: handleBranchArchived,
  [PlatformEventTag.BRANCH_SYNCED]: handleBranchSynced,
  [PlatformEventTag.REWOUND_STATE_CHANGED]: handleRewoundStateChanged,
  [PlatformEventTag.LANGUAGE_CHANGED]: handleLanguageChanged,
  [PlatformEventTag.FILTER]: handleFilter,
  [PlatformEventTag.VISIBLE_ARCHIVED_BRANCHES]: handleVisibleArchivedBranches,
  [PlatformEventTag.BRANCH_UNARCHIVED]: handleBranchUnarchived,
  [PlatformEventTag.SELECTED_REVISION]: handleSelectedRevision,
};
