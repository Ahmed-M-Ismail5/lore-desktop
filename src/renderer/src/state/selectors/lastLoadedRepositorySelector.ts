// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";
import { viewRulesExcludeAnything } from "@renderer/utils/repositoryViewRules";
import { reconcileRemainingScanPaths } from "@renderer/utils/scanCoverage";
import { collectTopLevelScanPaths } from "@renderer/utils/scanScope";
import { STABLE_EMPTY_ARRAY } from "@renderer/utils/stableReferences";
import { filterViewEmptiedDeletedDirectories } from "@renderer/utils/viewEmptiedDirectories";
import { SCAN_AUTO_THRESHOLD } from "@shared/scan";

import type { BranchListStatus } from "../slices/branchesSlice";
import type { RootState } from "../store";
import type { BranchListLocation } from "@renderer/utils/branchListScope";
import type { FsNode } from "@shared/fs";

const EMPTY_FS_NODES: readonly FsNode[] = Object.freeze([]);

export const lastLoadedRepositorySelector = createSelector(
  [
    (state: RootState) => state.repositories.list,
    (state: RootState) => state.repositories.lastLoadedRepositoryHash,
  ],
  (list, lastLoadedRepositoryHash) => list[lastLoadedRepositoryHash]
);

// Pluck selectors. Immer preserves the reference of unmutated properties, so
// these give downstream selectors a memo key that doesn't invalidate on
// scanState / scanScopePath flips. Without them, the scan-pending reducer
// invalidates every selector taking `repository` as input, blocking the
// renderer for seconds on large statusFiles lists.
const lastLoadedRepositoryRawStatusFilesSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.statusFiles
);

// Filters out view-emptied deleted directories so they never appear in the
// submit list, status counts, or Stage all. Returns the raw array reference
// unchanged when nothing is filtered so downstream selectors stay memoized.
export const lastLoadedRepositoryStatusFilesSelector = createSelector(
  [
    lastLoadedRepositoryRawStatusFilesSelector,
    (state: RootState) => lastLoadedRepositorySelector(state)?.activeViewRules,
    (state: RootState) =>
      lastLoadedRepositorySelector(state)?.outOfViewPaths ?? STABLE_EMPTY_ARRAY,
  ],
  (statusFiles, activeViewRules, outOfViewPaths) =>
    statusFiles
      ? filterViewEmptiedDeletedDirectories(
          statusFiles,
          activeViewRules,
          outOfViewPaths
        )
      : statusFiles
);

// SDK-reported ignore paths; feeds the files-tree decoration and watcher-exclude middleware.
// Shared fallback instance: a fresh `[]` changes identity on every repository
// field change and invalidates the expensive file-tree selector downstream.
export const lastLoadedRepositoryIgnoredPathsSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.ignoredPaths ?? STABLE_EMPTY_ARRAY
);

// SDK-reported view-excluded paths; same shared-fallback rationale as above.
export const lastLoadedRepositoryOutOfViewPathsSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.outOfViewPaths ?? STABLE_EMPTY_ARRAY
);

export const lastLoadedRepositoryActiveViewRulesSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.activeViewRules
);

// Whether a view is narrowing this repository: "a view is excluding
// something", not "a view is set". The view file covers a clean --view clone
// with nothing out of view on disk; outOfViewPaths covers the file not having
// been read yet.
export const lastLoadedRepositoryHasActiveViewSelector = createSelector(
  [
    lastLoadedRepositoryActiveViewRulesSelector,
    lastLoadedRepositoryOutOfViewPathsSelector,
  ],
  (activeViewRules, outOfViewPaths) =>
    (!!activeViewRules && viewRulesExcludeAnything(activeViewRules)) ||
    outOfViewPaths.length > 0
);

export const lastLoadedRepositoryServerUrlSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.serverUrl ?? null
);

// No fallback: an unknown id can't be guessed, so callers compare by name
// instead (see isDefaultBranch).
export const lastLoadedRepositoryDefaultBranchIdSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.defaultBranch
);

// "main" fallback for a repo whose real value isn't known yet (not yet
// loaded, or a local-only repo — see SliceRepository).
export const lastLoadedRepositoryDefaultBranchNameSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.defaultBranchName ?? "main"
);

export const lastLoadedRepositoryStatusRevisionSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.statusRevision
);

// statusRevision is rebuilt on every status read, so subscribing to the object
// re-renders on every read. These primitive plucks are the stable handle.
export const lastLoadedRepositoryBranchNameSelector = createSelector(
  [lastLoadedRepositoryStatusRevisionSelector],
  (statusRevision) => statusRevision?.branchName
);

export const lastLoadedRepositoryBranchIdSelector = createSelector(
  [lastLoadedRepositoryStatusRevisionSelector],
  (statusRevision) => statusRevision?.branch
);

export const lastLoadedRepositoryRevisionSelector = createSelector(
  [lastLoadedRepositoryStatusRevisionSelector],
  (statusRevision) => statusRevision?.revision
);

export const lastLoadedRepositoryRevisionLocalSelector = createSelector(
  [lastLoadedRepositoryStatusRevisionSelector],
  (statusRevision) => statusRevision?.revisionLocal
);

export const lastLoadedRepositoryRepositoryPathSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.repositoryPath
);

export const lastLoadedRepositoryIdSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.id
);

export const hasLastLoadedRepositorySelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository !== undefined
);

// Branch-list inputs keyed on this repository's entry only, so branch
// selectors survive repository-entry churn (status reads, scan flips) and
// other repositories' lists. local/remote also survive listing-flag flips.
export const lastLoadedRepositoryBranchListSelector = createSelector(
  [lastLoadedRepositoryIdSelector, (state: RootState) => state.branches.list],
  (repositoryId, list) => (repositoryId ? list[repositoryId] : undefined)
);

export const lastLoadedRepositoryLocalBranchesSelector = createSelector(
  [lastLoadedRepositoryBranchListSelector],
  (branchList) => branchList?.local
);

export const lastLoadedRepositoryRemoteBranchesSelector = createSelector(
  [lastLoadedRepositoryBranchListSelector],
  (branchList) => branchList?.remote
);

const NEVER_LISTED: BranchListStatus = Object.freeze({
  listing: false,
  completedOnce: false,
  error: null,
  listedAt: null,
});

export const lastLoadedRepositoryBranchListStatusSelector = (
  state: RootState,
  location: BranchListLocation
): BranchListStatus =>
  lastLoadedRepositoryBranchListSelector(state)?.listStatus?.[location] ??
  NEVER_LISTED;

const lastLoadedRepositoryBranchListIsListingSelector = createSelector(
  [lastLoadedRepositoryBranchListSelector],
  (branchList) => branchList?.isListingBranches ?? false
);

// Primitive so non-waiting callers never see the listing flag as an input.
export const lastLoadedRepositoryBranchListLoadingGateSelector = (
  state: RootState,
  waitForAllEntries = false
) =>
  waitForAllEntries
    ? lastLoadedRepositoryBranchListIsListingSelector(state)
    : false;

export const lastLoadedRepositoryUsersSelector = createSelector(
  [lastLoadedRepositoryIdSelector, (state: RootState) => state.users.list],
  (repositoryId, list) => (repositoryId ? list[repositoryId] : undefined)
);

export const lastLoadedRepositoryIsLocalOnlySelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.isLocalOnly
);

export const lastLoadedRepositoryIsVirtualizedSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.isVirtualized ?? false
);

export const lastLoadedRepositoryLocalIdentitySelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.localIdentity
);

export const repositoryNameSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.repositoryName ?? ""
);

export const repositoryOrgNameSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.orgName ?? null
);

export const repositoryPathSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.repositoryPath ?? null
);

// Drives the "Scan now" banner.
export const currentRepositoryScanStateSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.scanState
);

// commandId of the in-flight scan; drives Stop regardless of which component
// instance (or which mount of it) dispatched the scan.
export const currentRepositoryScanCommandIdSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.scanCommandId
);

// When the in-flight scan started (ms epoch); drives elapsed / ETA display.
export const currentRepositoryScanStartedAtSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.scanStartedAt
);

export const currentRepositoryScanEstimatedDurationMsSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.scanEstimatedDurationMs
);

// Repo-relative folder being scanned while scanState === "scanning-folder".
export const currentRepositoryScanScopePathSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.scanScopePath
);

// Root nodes of the active revision's loaded files tree; used to scope manual
// scans on repositories over SCAN_AUTO_THRESHOLD.
export const currentRepositoryFilesTreeNodesSelector = createSelector(
  [
    lastLoadedRepositoryRevisionLocalSelector,
    (state: RootState) => state.filesTree.list,
  ],
  (revisionLocal, filesList): readonly FsNode[] =>
    (revisionLocal ? filesList[revisionLocal] : undefined) ?? EMPTY_FS_NODES
);

export const currentRepositoryUnscannedChangesSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.unscannedChanges
);

export const currentRepositoryRemainingScanPathsSelector = createSelector(
  [
    currentRepositoryUnscannedChangesSelector,
    (state: RootState) => lastLoadedRepositorySelector(state)?.scanCoveredPaths,
    currentRepositoryFilesTreeNodesSelector,
  ],
  (unscannedChanges, coveredPaths, nodes) =>
    unscannedChanges?.remainingPaths
      ? reconcileRemainingScanPaths(
          unscannedChanges.remainingPaths,
          collectTopLevelScanPaths(nodes),
          coveredPaths ?? []
        )
      : undefined
);

// Durable "this repo has been scanned" signal; survives app restart.
export const currentRepositoryLastScannedAtSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.lastScannedAt
);

// Tracked-tree file count, or undefined before the count gate has run.
export const currentRepositoryFileCountSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => repository?.fileCount
);

// Big repos (over SCAN_AUTO_THRESHOLD) are never auto-scanned.
export const currentRepositoryIsBigRepoSelector = createSelector(
  [lastLoadedRepositorySelector],
  (repository) => (repository?.fileCount ?? 0) > SCAN_AUTO_THRESHOLD
);

// True once a FS scan has completed. Until then statusFiles only reflects
// staged state, so the commit button is gated on this.
export const currentRepositoryIsScannedSelector = createSelector(
  [currentRepositoryScanStateSelector],
  (scanState) => scanState === "scanned"
);

// True while any scan stage is in flight. Gates sync/push/submit-flow.
export const currentRepositoryIsScanInProgressSelector = createSelector(
  [currentRepositoryScanStateSelector],
  (scanState) =>
    scanState === "counting" ||
    scanState === "scanning" ||
    scanState === "scanning-folder"
);
