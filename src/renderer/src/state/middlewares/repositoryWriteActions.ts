// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isAnyOf } from "@reduxjs/toolkit";

import { loreBranchCreate } from "../actions/loreBranchCreate";
import { loreBranchMerge } from "../actions/loreBranchMerge";
import { loreBranchMergeAbort } from "../actions/loreBranchMergeAbort";
import { loreBranchMergeResolve } from "../actions/loreBranchMergeResolve";
import { loreBranchMergeResolveMine } from "../actions/loreBranchMergeResolveMine";
import { loreBranchMergeResolveTheirs } from "../actions/loreBranchMergeResolveTheirs";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreFileReset } from "../actions/loreFileReset";
import { loreFileStage } from "../actions/loreFileStage";
import { loreFileUnstage } from "../actions/loreFileUnstage";
import { loreMarkDirty } from "../actions/loreMarkDirty";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { loreRevisionSync } from "../actions/loreRevisionSync";

// Writes whose post-write refresh must pass checkDirty so dirty flags on files
// that now match the tracked revision are cleared (e.g. a commit or sync leaves
// working-tree files unchanged on disk, and a reset restores them).
export const isCheckDirtyWrite = isAnyOf(
  loreFileReset.fulfilled,
  loreFileReset.rejected,
  loreRevisionCommit.fulfilled,
  loreRevisionCommit.rejected,
  loreRevisionSync.fulfilled,
  loreRevisionSync.rejected
);

// Writes confined to known paths, so their refresh only has to cover those.
// The resolve rejections stay because a failed resolve can leave partially
// written content on disk. They are unreachable while resolve is dispatched only
// from inside loreRevisionCommit, and kept for the planned resolve-from-panel
// call site (ref 21443).
export const isScopedWrite = isAnyOf(
  loreFileReset.fulfilled,
  loreFileReset.rejected,
  loreFileStage.fulfilled,
  loreFileUnstage.fulfilled,

  loreBranchMergeResolve.fulfilled,
  loreBranchMergeResolve.rejected,

  loreBranchMergeResolveMine.fulfilled,
  loreBranchMergeResolveMine.rejected,

  loreBranchMergeResolveTheirs.fulfilled,
  loreBranchMergeResolveTheirs.rejected
);

// Repo-wide by nature — no path to scope to.
//
// branchSwitch is here despite also mutating the tree, because it changes the
// current branch and the resulting status is needed before the watcher's
// debounce elapses.
//
// Every one of these keeps its rejection, deliberately rather than by
// inheritance. Failure is exactly when the watchers are least able to cover for
// us: repositoryFsMiddleware buffers fs batches while an operation flag is set
// (flushing them only after a repo-wide refresh read settles — the read these
// rejections produce), and repositoryMetaMiddleware bails out on the same
// flags. A write that dies mid-checkout therefore lands in a window where
// neither watcher will issue the read on its own.
//
// Listing the rejections avoids having to establish that each SDK call is
// atomic on failure — a claim the shipped package cannot support, since it is
// an FFI binding over a compiled library with no readable implementation.
// branchCreate shows why assuming would be unsafe: given a baseBranch it
// dispatches loreBranchSwitch and awaits it, so it performs a full checkout and
// can leave the tree modified despite sounding like a metadata-only write.
//
// A rejection that turns out to have changed nothing costs one redundant
// repo-wide read; the alternative is a tree that stays stale until the user
// happens to touch a file.
export const isRepoWideWrite = isAnyOf(
  loreBranchCreate.fulfilled,
  loreBranchCreate.rejected,

  // Both outcomes need the refresh: the fs middleware buffers watcher batches
  // while isMergingBranch is set and flushes only after this read. A rejected
  // merge may still have written files to disk.
  loreBranchMerge.fulfilled,
  loreBranchMerge.rejected,

  loreBranchMergeAbort.fulfilled,
  loreBranchMergeAbort.rejected,

  loreBranchSwitch.fulfilled,
  loreBranchSwitch.rejected,

  loreRevisionSync.fulfilled,
  loreRevisionSync.rejected,

  loreRevisionCommit.fulfilled,
  loreRevisionCommit.rejected
);

// Both groups plus the writes that drive their own refresh and so are absent
// from them. The metadata watcher cannot tell our own .lore write from a CLI
// commit, so it needs every write; anything missing here costs one redundant
// repo-wide read, never a stale tree.
export const isRepositoryWrite = isAnyOf(
  isScopedWrite,
  isRepoWideWrite,
  loreMarkDirty.fulfilled
);
