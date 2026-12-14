// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { GraphNodeType } from "../../types/types";

import type { IBranchRenderRecord } from "./renderTypes";
import type { FocusRequest } from "../../state/slices/revisionsSlice";
import type { TGraphNode } from "../../types/types";

type RevisionsByBranch = Record<string, Record<string, unknown>>;

export interface IResolveFocusRequestArgs {
  request: FocusRequest;
  currentBranchLoaded: boolean;
  allRevisionsLoaded: boolean;
  revisionLists: { local: RevisionsByBranch; remote: RevisionsByBranch };
  nodes: Record<string, TGraphNode>;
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

export const branchHead = (
  nodes: Record<string, TGraphNode>,
  branchId: string
): TGraphNode | undefined => {
  let head: TGraphNode | undefined;
  let label: TGraphNode | undefined;
  for (const node of Object.values(nodes)) {
    if (node.branchId !== branchId) continue;
    if (node.type === GraphNodeType.BRANCH_LABEL) label = node;
    else if (!head || node.x > head.x) head = node;
  }
  return head ?? label;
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
    const revisionNode =
      has(nodes, revisionId) &&
      nodes[revisionId].type === GraphNodeType.REVISION
        ? nodes[revisionId]
        : undefined;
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
    revisionId !== null && has(nodes, revisionId)
      ? nodes[revisionId]
      : revisionId === null
        ? branchHead(nodes, branchId)
        : undefined;
  if (!node) return { type: "wait" };

  return {
    type: "act",
    node,
    branchId,
    revisionId,
    pulse: revisionId === null,
  };
};
