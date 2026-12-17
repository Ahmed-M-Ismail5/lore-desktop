// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import type { IRevisionMetadata } from "../../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../../state/selectors/selectBranches";
import type { IRevisionData } from "../../../state/slices/revisionsSlice";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const ROOT = "0".repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;
const START_MS = 1_700_000_000_000;

export interface ISyntheticHistory {
  branches: IBranchListEntry[];
  archivedBranches: Record<string, LoreBranchListEntryEventData>;
  // Every revision of a listed or archived branch, newest last.
  revisionsByBranch: Record<string, IRevisionData[]>;
  hiddenArchivedIds: string[];
  revealableArchivedIds: string[];
}

export interface ISyntheticParams {
  branchCount: number;
  revisionsPerBranch: number;
  seed: number;
  spanDays?: number;
}

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

// Branches fork from earlier branches, merge from main and from each other,
// include personal branches and archived ones (some hidden, reachable only
// through merge parents, some revealable).
export const generateSyntheticHistory = ({
  branchCount,
  revisionsPerBranch,
  seed,
  spanDays = 120,
}: ISyntheticParams): ISyntheticHistory => {
  const rng = mulberry32(seed);
  const span = spanDays * DAY_MS;
  let revisionCounter = 0;
  const revisionId = () => `${hex(seed, 8)}${hex(++revisionCounter, 56)}`;
  const branchIds: string[] = [];
  const entries: LoreBranchListEntryEventData[] = [];
  const revisionsByBranch: Record<string, IRevisionData[]> =
    Object.create(null);

  const latestBefore = (branchId: string, timestamp: number) => {
    let found: IRevisionData | undefined;
    for (const revision of revisionsByBranch[branchId] ?? []) {
      if (revision.metadata.timestamp >= timestamp) break;
      found = revision;
    }
    return found;
  };

  for (let i = 0; i < branchCount; i++) {
    const id = i === 0 ? "main-id" : `branch-${hex(i, 24)}`;
    const parentIndex = i === 0 ? -1 : rng() < 0.5 ? 0 : Math.floor(rng() * i);
    const parentId = parentIndex < 0 ? undefined : branchIds[parentIndex];
    const forkAt =
      i === 0 ? START_MS : START_MS + Math.floor(rng() * span * 0.9) + 1;
    const fork = parentId ? latestBefore(parentId, forkAt) : undefined;
    const count =
      i === 0
        ? revisionsPerBranch * 20
        : Math.max(1, Math.floor(revisionsPerBranch * (0.25 + rng() * 1.5)));
    const personal = i > 0 && rng() < 0.15;
    const revisions: IRevisionData[] = [];
    let timestamp = forkAt;
    let previous = fork?.revision ?? ROOT;
    const step =
      i === 0 ? span / count : ((START_MS + span - forkAt) / count) * rng();
    for (let r = 0; r < count; r++) {
      timestamp += Math.max(1, Math.floor(step * (0.5 + rng())));
      let mergeParent = ROOT;
      if (r > 0 && rng() < 0.12) {
        const source = branchIds[Math.floor(rng() * branchIds.length)];
        const merged = source && latestBefore(source, timestamp);
        if (merged && source !== id) mergeParent = merged.revision;
      }
      const revision = revisionId();
      revisions.push({
        revision,
        revisionNumber: r,
        parent: [previous, mergeParent],
        metadata: {
          timestamp,
          message: `Change ${r} on ${id}`,
          branch: id,
          "merged-by": "",
          "created-by": `user-${i % 50}`,
          "committed-by": `user-${i % 50}`,
          "reviewed-by": "",
          "change-request": "",
          "status-checks": "",
        } satisfies IRevisionMetadata,
      } as IRevisionData);
      previous = revision;
    }
    revisionsByBranch[id] = revisions;
    branchIds.push(id);
    entries.push({
      id,
      name: i === 0 ? "main" : `feature/team-${i % 30}/task-${i}`,
      location: LoreBranchLocation.REMOTE,
      category: i === 0 ? "default" : personal ? "personal" : "feature",
      latest: revisions[revisions.length - 1].revision,
      stack: parentId
        ? [{ branch: parentId, revision: fork?.revision ?? "" }]
        : [],
      creator: `user-${i % 50}`,
      created: forkAt,
      isCurrent: i === 0,
      archived: false,
    } as LoreBranchListEntryEventData);
  }

  const archivedBranches: Record<string, LoreBranchListEntryEventData> =
    Object.create(null);
  const hiddenArchivedIds: string[] = [];
  const revealableArchivedIds: string[] = [];
  const branches: IBranchListEntry[] = [];
  entries.forEach((entry, i) => {
    if (i > 0 && i % 13 === 5) {
      archivedBranches[entry.id] = { ...entry, archived: true };
      (i % 2 ? hiddenArchivedIds : revealableArchivedIds).push(entry.id);
      return;
    }
    branches.push({ ...entry, displayName: entry.name });
  });
  return {
    branches,
    archivedBranches,
    revisionsByBranch,
    hiddenArchivedIds,
    revealableArchivedIds,
  };
};

export interface IStreamingStep {
  revisions: IRevisionData[];
  branches: IBranchListEntry[];
  edgeOnlyRevisions: Record<string, IRevisionData>;
  archivedBranches: Record<string, LoreBranchListEntryEventData>;
  revealedArchivedBranchIds: string[];
  anchorNodeId?: string;
}

const byTimestamp = (a: IRevisionData, b: IRevisionData) =>
  a.metadata.timestamp - b.metadata.timestamp;

// Walks load each branch from its tip backwards. Step `k` of `count` holds the
// newest k/count of every branch; the step after the last full one drops a
// share of the branches (a shrink), and later steps reveal an archived branch
// and set a layout anchor.
export const streamingSteps = (
  history: ISyntheticHistory,
  count: number
): IStreamingStep[] => {
  const steps: IStreamingStep[] = [];
  // Stable objects across steps, as the store keeps them.
  const archivedBranches = history.archivedBranches;
  const hiddenRevisions = (fraction: number) => {
    const edgeOnly: Record<string, IRevisionData> = Object.create(null);
    for (const id of history.hiddenArchivedIds) {
      const list = history.revisionsByBranch[id];
      for (const revision of list.slice(
        list.length - Math.ceil(list.length * fraction)
      )) {
        edgeOnly[revision.revision] = revision;
      }
    }
    return edgeOnly;
  };
  const listed = (
    fraction: number,
    branches: IBranchListEntry[],
    revealed: string[]
  ) => {
    const revisions: IRevisionData[] = [];
    for (const id of [...branches.map((b) => b.id), ...revealed]) {
      const list = history.revisionsByBranch[id];
      revisions.push(
        ...list.slice(list.length - Math.ceil(list.length * fraction))
      );
    }
    return revisions.sort(byTimestamp);
  };

  for (let k = 1; k <= count; k++) {
    const fraction = k / count;
    const branches =
      k === 1
        ? history.branches.slice(0, Math.ceil(history.branches.length / 2))
        : history.branches;
    steps.push({
      revisions: listed(fraction, branches, []),
      branches,
      edgeOnlyRevisions: hiddenRevisions(fraction),
      archivedBranches,
      revealedArchivedBranchIds: [],
    });
  }
  const shrunk = history.branches.filter((_branch, i) => i % 7 !== 3);
  steps.push({
    revisions: listed(1, shrunk, []),
    branches: shrunk,
    edgeOnlyRevisions: hiddenRevisions(1),
    archivedBranches,
    revealedArchivedBranchIds: [],
  });
  const revealed = history.revealableArchivedIds.slice(0, 2);
  const withRevealed = listed(1, shrunk, revealed);
  steps.push({
    revisions: withRevealed,
    branches: shrunk,
    edgeOnlyRevisions: hiddenRevisions(1),
    archivedBranches,
    revealedArchivedBranchIds: revealed,
  });
  steps.push({
    revisions: withRevealed,
    branches: shrunk,
    edgeOnlyRevisions: hiddenRevisions(1),
    archivedBranches,
    revealedArchivedBranchIds: [],
    anchorNodeId: withRevealed[Math.floor(withRevealed.length / 2)].revision,
  });
  return steps;
};
