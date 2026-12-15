// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice, original, prepareAutoBatched } from "@reduxjs/toolkit";

import {
  indexRevisionHashes,
  internRevisionMetadata,
  shareParentHashes,
} from "./revisionCompaction";
import {
  deleteBranchRevisions,
  ensureBranchRevisions,
  forEachBranchRevisions,
  getBranchRevisions,
  revisionShardOf,
} from "./revisionShards";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { loreRevisionHistory } from "../actions/loreRevisionHistory";
import { loreRevisionSync } from "../actions/loreRevisionSync";
import {
  repositoryStateRemoved,
  revisionBucketsPruned,
} from "../actions/repositoryState";
import { revisionHistoryGapDropped } from "../actions/revisionHistoryGapDropped";

import type { RevisionShards } from "./revisionShards";
import type { RevisionHistoryMetadata } from "../actions/loreRevisionHistory";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type { PayloadAction } from "@reduxjs/toolkit";

export type RevisionHistoryEntriesPayload = {
  entries: Array<{
    event: LoreRevisionHistoryEntryEventData;
    metadata: RevisionHistoryMetadata;
  }>;
};

export type RevisionListEntry = LoreRevisionHistoryEntryEventData & {
  metadata: RevisionHistoryMetadata;
};

export const MAX_REVISION_BRANCHES_PER_REPOSITORY = 4096;
// Evicting down to a low-water mark amortizes the O(branches) victim scan
// over many writes instead of running it on every write past the cap.
export const REVISION_BRANCH_EVICTION_TARGET = 3072;

// Per-repository LRU bookkeeping for the cached branch buckets. `lastUsed` is
// sharded by branch id like `list` so a single-branch write only copies one
// small shard under Immer instead of every tracked branch.
export type RevisionRecency = {
  tick: number;
  count: number;
  // Total buckets evicted; lets observers detect an eviction without scanning.
  evictions?: number;
  lastUsed: { [shard: string]: Record<string, number> };
};

export interface IInitialStateType {
  list: {
    [repositoryId: string]: RevisionShards<RevisionListEntry>;
  };
  // Tracks fresh revision hashes during a stale refresh so stale-only entries
  // can be pruned atomically once the fetch completes (no empty-list flash).
  staleBranches: Record<string, Record<string, true>>;
  selectedRevisionsBranchId?: string | null;
  // Repo the dropdown override belongs to, so a same-repo reload keeps it.
  selectedRevisionsRepositoryId?: string | null;
  isCommitting: boolean;
  // isCommitting is app-wide; this scopes "a commit is running" to its repo.
  committingRepositoryId?: string | null;
  isSyncing: boolean;
  isLoadingMore: boolean;
  // In-flight first-page reads of the revisions page per `repositoryId:branch`;
  // the list shows a loading row while the viewed branch's count is above zero
  // and it has no rows yet.
  pendingFirstPageReads: Record<string, number>;
  recency: Record<string, RevisionRecency>;
  // Branch the history view effectively shows (override or current branch);
  // mirrored by middleware because the slice can't see branch state.
  activeRevisionsBranch: { repositoryId: string; branchId: string } | null;
}

export const initialState: IInitialStateType = {
  list: {},
  staleBranches: {},
  selectedRevisionsBranchId: null,
  selectedRevisionsRepositoryId: null,
  isCommitting: false,
  committingRepositoryId: null,
  isSyncing: false,
  isLoadingMore: false,
  pendingFirstPageReads: {},
  recency: {},
  activeRevisionsBranch: null,
};

type FirstPageReadArg = {
  surface?: string;
  fromRevision?: string;
  repositoryId: string;
  branch?: string;
  branchKey?: string;
};

export const firstPageReadKey = (repositoryId: string, branchId: string) =>
  `${repositoryId}:${branchId}`;

const firstPageReadKeyOf = (arg: FirstPageReadArg) => {
  if (arg.surface !== "revisionsPage" || arg.fromRevision) return null;
  const branchId = arg.branchKey ?? arg.branch;
  return branchId ? firstPageReadKey(arg.repositoryId, branchId) : null;
};

const startFirstPageRead = (state: IInitialStateType, key: string | null) => {
  if (!key) return;
  state.pendingFirstPageReads[key] =
    (state.pendingFirstPageReads[key] ?? 0) + 1;
};

const settleFirstPageRead = (state: IInitialStateType, key: string | null) => {
  if (!key) return;
  const next = (state.pendingFirstPageReads[key] ?? 0) - 1;
  if (next > 0) state.pendingFirstPageReads[key] = next;
  else delete state.pendingFirstPageReads[key];
};

// Created lazily so buckets restored from persistence are tracked too.
const recencyFor = (
  state: IInitialStateType,
  repositoryId: string
): RevisionRecency => {
  const existing = state.recency[repositoryId];
  if (existing) return existing;
  const lastUsed: { [shard: string]: Record<string, number> } =
    Object.create(null);
  let count = 0;
  forEachBranchRevisions(original(state)?.list[repositoryId], (branchId) => {
    const key = revisionShardOf(branchId);
    (lastUsed[key] ??= Object.create(null))[branchId] = 0;
    count++;
  });
  return (state.recency[repositoryId] = { tick: 0, count, lastUsed });
};

const touchBranch = (
  state: IInitialStateType,
  repositoryId: string,
  branchId: string
) => {
  const recency = recencyFor(state, repositoryId);
  const shardKey = revisionShardOf(branchId);
  const shard = (recency.lastUsed[shardKey] ??= Object.create(null));
  if (!(branchId in shard)) recency.count++;
  shard[branchId] = ++recency.tick;
};

const untrackBranch = (
  state: IInitialStateType,
  repositoryId: string,
  branchId: string
) => {
  const recency = state.recency[repositoryId];
  if (!recency) return;
  const shardKey = revisionShardOf(branchId);
  const shard = recency.lastUsed[shardKey];
  if (!shard || !(branchId in shard)) return;
  delete shard[branchId];
  if (Object.keys(shard).length === 0) delete recency.lastUsed[shardKey];
  recency.count--;
};

const evictLeastRecentlyUsed = (
  state: IInitialStateType,
  repositoryId: string,
  written: Record<string, true>
) => {
  const recency = state.recency[repositoryId];
  const buckets = state.list[repositoryId];
  if (
    !recency ||
    !buckets ||
    recency.count <= MAX_REVISION_BRANCHES_PER_REPOSITORY
  )
    return;

  const protectedIds: Record<string, true> = Object.assign(
    Object.create(null),
    written
  );
  if (
    state.selectedRevisionsRepositoryId === repositoryId &&
    state.selectedRevisionsBranchId
  ) {
    protectedIds[state.selectedRevisionsBranchId] = true;
  }
  const active = state.activeRevisionsBranch;
  if (active?.repositoryId === repositoryId) {
    protectedIds[active.branchId] = true;
  }
  const prefix = `${repositoryId}:`;
  for (const key of [
    ...Object.keys(state.staleBranches),
    ...Object.keys(state.pendingFirstPageReads),
  ]) {
    if (key.startsWith(prefix)) protectedIds[key.slice(prefix.length)] = true;
  }

  const candidates: Array<[string, number]> = [];
  for (const shard of Object.values(recency.lastUsed)) {
    for (const [branchId, tick] of Object.entries(shard)) {
      if (!protectedIds[branchId]) candidates.push([branchId, tick]);
    }
  }
  candidates.sort((a, b) => a[1] - b[1]);
  const excess = recency.count - REVISION_BRANCH_EVICTION_TARGET;
  const victims = candidates.slice(0, Math.max(excess, 0));
  for (const [branchId] of victims) {
    deleteBranchRevisions(buckets, branchId);
    untrackBranch(state, repositoryId, branchId);
  }
  recency.evictions = (recency.evictions ?? 0) + victims.length;
};

const revisionsSlice = createSlice({
  name: "revisionsSlice",
  initialState,
  reducers: {
    selectRevisionsBranch: (state, action: PayloadAction<string | null>) => {
      state.selectedRevisionsBranchId = action.payload;
      const repositoryId = state.selectedRevisionsRepositoryId;
      if (
        action.payload &&
        repositoryId &&
        getBranchRevisions(state.list[repositoryId], action.payload)
      ) {
        touchBranch(state, repositoryId, action.payload);
      }
    },
    activeRevisionsBranchChanged: (
      state,
      action: PayloadAction<{ repositoryId: string; branchId: string } | null>
    ) => {
      state.activeRevisionsBranch = action.payload;
      if (action.payload) {
        const { repositoryId, branchId } = action.payload;
        if (getBranchRevisions(state.list[repositoryId], branchId)) {
          touchBranch(state, repositoryId, branchId);
        }
      }
    },
    // Empty a branch's revision bucket synchronously. Dispatched before an
    // onlyBranch refetch so full-ancestry entries left by earlier
    // non-onlyBranch fetches don't linger (the entry reducer only upserts, and
    // its writes are auto-batched, so a prune-after-fetch can't reliably clear
    // them).
    clearBranchRevisions: (
      state,
      action: PayloadAction<{ repositoryId: string; branchId: string }>
    ) => {
      const { repositoryId, branchId } = action.payload;
      const branchMap = getBranchRevisions(state.list[repositoryId], branchId);
      if (branchMap) {
        for (const hash of Object.keys(branchMap)) {
          delete branchMap[hash];
        }
      }
    },
    markBranchRevisionsStale: (
      state,
      action: PayloadAction<{ repositoryId: string; branchId: string }>
    ) => {
      const { repositoryId, branchId } = action.payload;
      state.staleBranches[`${repositoryId}:${branchId}`] = {};
      if (getBranchRevisions(state.list[repositoryId], branchId)) {
        touchBranch(state, repositoryId, branchId);
      }
    },
    pruneStaleBranchRevisions: (
      state,
      action: PayloadAction<{ repositoryId: string; branchId: string }>
    ) => {
      const { repositoryId, branchId } = action.payload;
      const staleKey = `${repositoryId}:${branchId}`;
      const freshRevisions = state.staleBranches[staleKey];
      if (!freshRevisions) return;

      // A failed refetch (e.g. "not found" when the branch isn't locally
      // resolvable) streams no entries, leaving the fresh set empty. Don't
      // prune then — it would wipe the whole cached list. Keep the stale data
      // until a successful refetch replaces it.
      const branchMap = getBranchRevisions(state.list[repositoryId], branchId);
      if (branchMap && Object.keys(freshRevisions).length > 0) {
        for (const hash of Object.keys(branchMap)) {
          if (!freshRevisions[hash]) {
            delete branchMap[hash];
          }
        }
      }

      delete state.staleBranches[staleKey];
    },
    // One action per IPC flush rather than per revision. Each entry carries its
    // own metadata because loreMiddleware folds trailing METADATA events into
    // the entry they amend.
    loreRevisionHistoryEntries: {
      prepare: prepareAutoBatched<RevisionHistoryEntriesPayload>(),
      reducer(state, action: PayloadAction<RevisionHistoryEntriesPayload>) {
        const byHash = indexRevisionHashes(action.payload.entries);
        const writtenByRepo: Record<
          string,
          Record<string, true>
        > = Object.create(null);
        for (const { event, metadata } of action.payload.entries) {
          const { repositoryId, branchKey: branchKeyMeta, branch } = metadata;
          const { revision } = event;

          // Inherited revisions report their original branch via
          // metadata.branch, so key by the viewed branch (branchKey) to keep
          // storage and selector lookups in sync.
          const branchKey = branchKeyMeta ?? branch;
          if (!branchKey) continue;

          const staleKey = `${repositoryId}:${branchKey}`;
          if (state.staleBranches[staleKey]) {
            state.staleBranches[staleKey][revision] = true;
          }

          // Track before creating the bucket so a lazy seed sees only
          // buckets that already existed.
          touchBranch(state, repositoryId, branchKey);
          (writtenByRepo[repositoryId] ??= Object.create(null))[branchKey] =
            true;
          const repoShards = (state.list[repositoryId] ??= Object.create(null));
          const branchMap = ensureBranchRevisions(repoShards, branchKey);

          branchMap[revision] = {
            ...event,
            ...(event.parent && {
              parent: shareParentHashes(event.parent, byHash),
            }),
            metadata: internRevisionMetadata(metadata),
          };
        }
        for (const [repositoryId, written] of Object.entries(writtenByRepo)) {
          evictLeastRecentlyUsed(state, repositoryId, written);
        }
      },
    },
  },
  extraReducers(builder) {
    builder.addCase(repositoryStateRemoved, (state, action) => {
      const { repositoryId } = action.payload;
      delete state.list[repositoryId];
      delete state.recency[repositoryId];
      if (state.activeRevisionsBranch?.repositoryId === repositoryId) {
        state.activeRevisionsBranch = null;
      }
      for (const key of Object.keys(state.staleBranches)) {
        if (key.startsWith(`${repositoryId}:`)) delete state.staleBranches[key];
      }
    });
    builder.addCase(revisionBucketsPruned, (state, action) => {
      const { repositoryId, keepBranchIds } = action.payload;
      const buckets = state.list[repositoryId];
      if (!buckets) return;
      const keep = new Set(keepBranchIds);
      const dropped: string[] = [];
      // Walk the original: reading every bucket through the draft makes Immer
      // copy each shard and proxy each bucket, O(branches) per prune.
      forEachBranchRevisions(original(buckets), (branchId) => {
        if (!keep.has(branchId)) dropped.push(branchId);
      });
      for (const branchId of dropped) {
        deleteBranchRevisions(buckets, branchId);
        untrackBranch(state, repositoryId, branchId);
      }
    });
    builder.addCase(revisionHistoryGapDropped, (state, action) => {
      const { repositoryId, branchId, hashes } = action.payload;
      const branchMap = getBranchRevisions(state.list[repositoryId], branchId);
      if (!branchMap) return;
      for (const hash of hashes) {
        delete branchMap[hash];
      }
    });
    // Reset manual branch override whenever the global branch changes so the
    // revisions tab stays in sync with the rest of the UI.
    builder.addMatcher(loreBranchSwitch.pending.match, (state) => {
      state.selectedRevisionsBranchId = null;
    });
    builder.addMatcher(loreLoadRepository.fulfilled.match, (state, action) => {
      const { payload, meta } = action as ReturnType<
        typeof loreLoadRepository.fulfilled
      >;
      // Import loads don't make a repo active; keep the current selection.
      if (meta.arg.activate === false) return;
      // Clear the override only when the active repo actually changes, so
      // same-repo background refreshes keep the user's branch selection.
      const loadedRepositoryId = payload.id;
      if (state.selectedRevisionsRepositoryId !== loadedRepositoryId) {
        state.selectedRevisionsBranchId = null;
        state.selectedRevisionsRepositoryId = loadedRepositoryId;
      }
    });
    builder.addMatcher(loreRevisionCommit.pending.match, (state, action) => {
      state.isCommitting = true;
      state.committingRepositoryId = action.meta.arg.repositoryId;
    });
    builder.addMatcher(loreRevisionCommit.fulfilled.match, (state) => {
      state.isCommitting = false;
      state.committingRepositoryId = null;
    });
    builder.addMatcher(loreRevisionCommit.rejected.match, (state) => {
      state.isCommitting = false;
      state.committingRepositoryId = null;
    });
    builder.addMatcher(loreRevisionSync.pending.match, (state) => {
      state.isSyncing = true;
    });
    builder.addMatcher(loreRevisionSync.fulfilled.match, (state) => {
      state.isSyncing = false;
    });
    builder.addMatcher(loreRevisionSync.rejected.match, (state) => {
      state.isSyncing = false;
    });
    // Only track progress for remote (showProgress) load-more calls
    builder.addMatcher(loreRevisionHistory.pending.match, (state, action) => {
      if (action.meta.arg.showProgress) {
        state.isLoadingMore = true;
      }
      startFirstPageRead(state, firstPageReadKeyOf(action.meta.arg));
    });
    builder.addMatcher(loreRevisionHistory.fulfilled.match, (state, action) => {
      if (action.meta.arg.showProgress) {
        state.isLoadingMore = false;
      }
      settleFirstPageRead(state, firstPageReadKeyOf(action.meta.arg));
    });
    builder.addMatcher(loreRevisionHistory.rejected.match, (state, action) => {
      if (action.meta.arg.showProgress) {
        state.isLoadingMore = false;
      }
      settleFirstPageRead(state, firstPageReadKeyOf(action.meta.arg));
    });
  },
});

export const {
  selectRevisionsBranch,
  activeRevisionsBranchChanged,
  clearBranchRevisions,
  markBranchRevisionsStale,
  pruneStaleBranchRevisions,
  loreRevisionHistoryEntries,
} = revisionsSlice.actions;
export default revisionsSlice.reducer;
