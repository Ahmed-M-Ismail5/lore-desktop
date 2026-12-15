// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";

import { deriveRevisionTitle } from "./deriveRevisionTitle";
import { lastLoadedRepositorySelector } from "./lastLoadedRepositorySelector";
import { revisionsHistorySelectedBranchIdSelector } from "./revisionsHistorySelectedBranchIdSelector";
import { getBranchRevisions } from "../slices/revisionShards";

import type { RevisionHistoryMetadata } from "../actions/loreRevisionHistory";
import type { RootState } from "../store";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";

export type RevisionHistoryMetadataResolved = RevisionHistoryMetadata & {
  "committed-by-username"?: string;
  "reviewed-by-username"?: string;
  "created-by-username"?: string;
  "merged-by-username"?: string;
  mergeFrom?: string;
  mergeTo?: string;
  revertedFrom?: string;
  cherryPickedFrom?: string;
};

type RevisionEntry = LoreRevisionHistoryEntryEventData & {
  metadata: RevisionHistoryMetadata;
};

// Descending by revisionNumber (monotonic along a branch's lineage), newest
// first. Timestamp only breaks ties on equal revisionNumber.
const newestFirst = (a: RevisionEntry, b: RevisionEntry) => {
  const numberDelta = b.revisionNumber - a.revisionNumber;
  if (numberDelta !== 0) return numberDelta;
  return Number(b.metadata.timestamp) - Number(a.metadata.timestamp);
};

// Dedup by revision hash and sort newest first.
// Shared by the host's selected-branch selector and the per-branch factory below.
export function dedupAndSortRevisions(
  branchRevisions: Record<string, RevisionEntry> | undefined
): RevisionEntry[] {
  if (!branchRevisions) return [];

  const allRevisions = Object.values(branchRevisions);
  const byHash: Record<string, RevisionEntry> = Object.create(null);
  for (const rev of allRevisions) {
    byHash[rev.revision] = rev;
  }
  const revisions = Object.values(byHash);
  revisions.sort(newestFirst);
  return revisions;
}

// Scrolling back appends a page of older revisions to the bucket. When every
// previously sorted entry is still there unchanged and the new ones all sort
// after the last of them, append the sorted page instead of re-sorting
// everything loaded so far. Anything else falls back to the full sort.
export function createIncrementalRevisionSort(): (
  branchRevisions: Record<string, RevisionEntry> | undefined
) => RevisionEntry[] {
  let previousSorted: RevisionEntry[] = [];
  let previousEntries: Record<string, RevisionEntry> | undefined;

  return (branchRevisions) => {
    const sorted = sortIncrementally(
      branchRevisions,
      previousEntries,
      previousSorted
    );
    previousEntries = branchRevisions;
    previousSorted = sorted;
    return sorted;
  };
}

function sortIncrementally(
  branchRevisions: Record<string, RevisionEntry> | undefined,
  previousEntries: Record<string, RevisionEntry> | undefined,
  previousSorted: RevisionEntry[]
): RevisionEntry[] {
  if (!branchRevisions || !previousEntries || previousSorted.length === 0) {
    return dedupAndSortRevisions(branchRevisions);
  }
  // Dedup is by revision hash; a bucket keyed by anything else needs the full path.
  const added: RevisionEntry[] = [];
  // A page re-streams its anchor, replacing that entry; one whose sort key is
  // unchanged keeps its position.
  const replaced: Record<string, RevisionEntry> = Object.create(null);
  let hasReplaced = false;
  let kept = 0;
  for (const key in branchRevisions) {
    const entry = branchRevisions[key];
    const previous = previousEntries[key];
    if (entry.revision !== key) return dedupAndSortRevisions(branchRevisions);
    if (previous === undefined) {
      added.push(entry);
      continue;
    }
    if (previous !== entry) {
      if (newestFirst(previous, entry) !== 0) {
        return dedupAndSortRevisions(branchRevisions);
      }
      replaced[key] = entry;
      hasReplaced = true;
    }
    kept++;
  }
  if (kept !== previousSorted.length) {
    return dedupAndSortRevisions(branchRevisions);
  }
  if (added.length === 0 && !hasReplaced) return previousSorted;
  const base = hasReplaced
    ? previousSorted.map((entry) => replaced[entry.revision] ?? entry)
    : previousSorted;
  if (added.length === 0) return base;
  added.sort(newestFirst);
  if (newestFirst(base[base.length - 1], added[0]) > 0) {
    return dedupAndSortRevisions(branchRevisions);
  }
  return base.concat(added);
}

type BranchSelectorSlot = {
  repositoryId: string;
  branchId: string;
  sorted?: ReturnType<typeof createSelector>;
  projected?: ReturnType<typeof createSelector>;
};

// One slot per queried branch holds every derived selector, so evicting a
// branch releases its memoized results in one delete.
const branchSelectorSlots: Record<string, BranchSelectorSlot> =
  Object.create(null);
const repositorySelectorSlots: Record<
  string,
  { index?: (state: RootState) => unknown }
> = Object.create(null);

export function branchSelectorSlot(
  repositoryId: string,
  branchId: string
): BranchSelectorSlot {
  const key = `${repositoryId}:${branchId}`;
  return (branchSelectorSlots[key] ??= { repositoryId, branchId });
}

export function repositorySelectorSlot(repositoryId: string) {
  return (repositorySelectorSlots[repositoryId] ??= {});
}

// Drops memoized selector results for buckets that existed in `previous` and
// are gone from `state`, so evicted or pruned revisions are not kept alive by
// selector caches. Slots for branches that never had a bucket stay, so their
// selector identity holds while a load is pending.
export function releaseEvictedRevisionSelectors(
  previous: RootState,
  state: RootState
) {
  const before = previous.revisions.list;
  const list = state.revisions.list;
  for (const [key, slot] of Object.entries(branchSelectorSlots)) {
    if (
      getBranchRevisions(before[slot.repositoryId], slot.branchId) &&
      !getBranchRevisions(list[slot.repositoryId], slot.branchId)
    ) {
      delete branchSelectorSlots[key];
    }
  }
  for (const repositoryId of Object.keys(repositorySelectorSlots)) {
    if (before[repositoryId] && !list[repositoryId]) {
      delete repositorySelectorSlots[repositoryId];
    }
  }
}

export function selectRevisionsForBranch(
  state: RootState,
  repositoryId: string | undefined,
  branchId: string
): RevisionEntry[] {
  if (!repositoryId) return [];
  const slot = branchSelectorSlot(repositoryId, branchId);
  let selector = slot.sorted;
  if (!selector) {
    selector = createSelector(
      [
        (s: RootState) =>
          getBranchRevisions(s.revisions.list[repositoryId], branchId),
      ],
      dedupAndSortRevisions
    );
    slot.sorted = selector;
  }
  return (selector as (state: RootState) => RevisionEntry[])(state);
}

const selectRepositoryId = createSelector(
  lastLoadedRepositorySelector,
  (repo) => repo?.id
);

// Resolves the selected branch's revision map. Inputs are the repo id and
// selected branch id, so reselect recomputes only when one of those changes,
// not on every state.revisions.list mutation in other branches/repos.
const selectedBranchRevisionsSelector = createSelector(
  [
    selectRepositoryId,
    (state: RootState) => state.revisions.list,
    revisionsHistorySelectedBranchIdSelector,
  ],
  (repositoryId, list, selectedBranchId) => {
    if (!repositoryId || !selectedBranchId) return undefined;
    return getBranchRevisions(list[repositoryId], selectedBranchId);
  }
);

// Sort by the SDK's monotonic revisionNumber. Recomputes only when the selected
// branch's revision map reference changes.
const sortedRevisionsSelector = createSelector(
  [selectedBranchRevisionsSelector],
  createIncrementalRevisionSort()
);

type ResolvedRevision = RevisionEntry & {
  metadata: RevisionHistoryMetadataResolved;
};

// Rows keep their object while their entry and its four user names are the
// same, so RevisionHistoryItem's memo holds and only changed rows re-render.
const resolvedRowCache = new WeakMap<
  RevisionEntry,
  { names: (string | undefined)[]; row: ResolvedRevision }
>();

const sameNames = (a: (string | undefined)[], b: (string | undefined)[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

// Enrich with usernames. Cheap recompute when users change; skips the sort.
export const lastLoadedRepositoryRevisionsSelector = createSelector(
  [
    sortedRevisionsSelector,
    selectRepositoryId,
    (state: RootState) => state.users.list,
  ],
  (revisions, repositoryId, users) => {
    if (!repositoryId || revisions.length === 0) {
      return [];
    }

    const repositoryUsers = users[repositoryId] || {};

    return revisions.map((revision) => {
      const names = [
        repositoryUsers[revision.metadata["committed-by"]]?.name,
        repositoryUsers[revision.metadata["reviewed-by"]]?.name,
        repositoryUsers[revision.metadata["created-by"]]?.name,
        repositoryUsers[revision.metadata["merged-by"]]?.name,
      ];
      const cached = resolvedRowCache.get(revision);
      if (cached && sameNames(cached.names, names)) return cached.row;

      const {
        title,
        content,
        mergeFrom,
        mergeTo,
        revertedFrom,
        cherryPickedFrom,
      } = deriveRevisionTitle(revision);

      const committedById = revision.metadata["committed-by"];
      const createdById = revision.metadata["created-by"];

      // Resolve strictly from authorship ids. Missing/unresolved id leaves the
      // name undefined (UI shows "unknown user") rather than mis-attributing the
      // revision to the signed-in user.
      const committedByUsername = repositoryUsers[committedById]?.name;
      const createdByUsername = repositoryUsers[createdById]?.name;

      const row: ResolvedRevision = {
        ...revision,
        metadata: {
          ...revision.metadata,
          title,
          message: content,
          mergeFrom,
          mergeTo,
          revertedFrom,
          cherryPickedFrom,
          "committed-by": committedById || "",
          "created-by": createdById || "",
          "committed-by-username": committedByUsername,
          "reviewed-by-username":
            repositoryUsers[revision.metadata["reviewed-by"]]?.name,
          "created-by-username": createdByUsername,
          "merged-by-username":
            repositoryUsers[revision.metadata["merged-by"]]?.name,
          timestamp: Number(revision.metadata["timestamp"]),
        } as RevisionHistoryMetadataResolved,
      };
      resolvedRowCache.set(revision, { names, row });
      return row;
    });
  }
);
