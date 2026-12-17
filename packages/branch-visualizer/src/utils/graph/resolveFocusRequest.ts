// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { GraphNodeType } from "../../types/types";

import type { IBranchRenderRecord } from "./renderTypes";
import type { FocusRequest } from "../../state/slices/revisionsSlice";
import type { TGraphNode } from "../../types/types";

type RevisionsByBranch = Record<string, Record<string, unknown>>;

// Synchronous lookups into the whole layout, which the main thread holds only
// in compact form.
export interface INodeLookup {
  get(nodeId: string): TGraphNode | undefined;
  head(branchId: string): TGraphNode | undefined;
}

export interface IResolveFocusRequestArgs {
  request: FocusRequest;
  currentBranchLoaded: boolean;
  allRevisionsLoaded: boolean;
  revisionLists: { local: RevisionsByBranch; remote: RevisionsByBranch };
  nodes: INodeLookup;
  branchRecords: Record<string, IBranchRenderRecord>;
  listedBranchIds: string[];
  shownBranchIds: string[];
  parentByBranchId: Record<string, string | undefined>;
}

export type FocusResolution =
  | { type: "wait" }
  | { type: "drop"; warning?: string }
  | {
      type: "act";
      node: TGraphNode;
      branchId: string;
      revisionId: string | null;
      pulse: boolean;
    };

const has = (record: object, key: string) =>
  Object.prototype.hasOwnProperty.call(record, key);

const loadedUnder = (
  lists: IResolveFocusRequestArgs["revisionLists"],
  branchId: string,
  revisionId: string
) =>
  (has(lists.local, branchId) && has(lists.local[branchId], revisionId)) ||
  (has(lists.remote, branchId) && has(lists.remote[branchId], revisionId));

const isAncestor = (
  ancestorId: string,
  branchId: string,
  parentByBranchId: IResolveFocusRequestArgs["parentByBranchId"]
) => {
  const seen: Record<string, true> = Object.create(null);
  let cursor = parentByBranchId[branchId];
  while (cursor !== undefined && !seen[cursor]) {
    if (cursor === ancestorId) return true;
    seen[cursor] = true;
    cursor = has(parentByBranchId, cursor)
      ? parentByBranchId[cursor]
      : undefined;
  }
  return false;
};

export const resolveFocusRequest = ({
  request,
  currentBranchLoaded,
  allRevisionsLoaded,
  revisionLists,
  nodes,
  branchRecords,
  listedBranchIds,
  shownBranchIds,
  parentByBranchId,
}: IResolveFocusRequestArgs): FocusResolution => {
  if (!currentBranchLoaded) return { type: "wait" };

  const branchId = request.branchId;
  let revisionId = request.revisionId;

  if (
    revisionId !== null &&
    !loadedUnder(revisionLists, branchId, revisionId)
  ) {
    const candidate = nodes.get(revisionId);
    const revisionNode =
      candidate?.type === GraphNodeType.REVISION ? candidate : undefined;
    if (!revisionNode) {
      if (!allRevisionsLoaded) return { type: "wait" };
      revisionId = null;
    } else if (!has(parentByBranchId, branchId)) {
      return { type: "wait" };
    } else if (isAncestor(revisionNode.branchId, branchId, parentByBranchId)) {
      revisionId = null;
    } else {
      return {
        type: "drop",
        warning: `[FocusRevision] Revision ${revisionId} is not on branch ${branchId}`,
      };
    }
  }

  if (!has(branchRecords, branchId)) {
    if (
      listedBranchIds.includes(branchId) &&
      !shownBranchIds.includes(branchId)
    ) {
      return { type: "drop" };
    }
    return { type: "wait" };
  }

  const node =
    revisionId !== null ? nodes.get(revisionId) : nodes.head(branchId);
  if (!node) return { type: "wait" };

  return {
    type: "act",
    node,
    branchId,
    revisionId,
    pulse: revisionId === null,
  };
};
