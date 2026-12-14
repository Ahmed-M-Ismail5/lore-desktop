// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Parent-id-based tree builder using Lore lineage from `stack`.
//
// Algorithm:
//   1. Index live branches by id; index archived tombstones as virtual
//      `[Archived] {name}` nodes (ids shadowed by a live branch are skipped).
//   2. Attach each node to the first ancestor in its chain (nearest-first)
//      that resolves to a live branch or an archived tombstone, preserving
//      lineage; no resolvable ancestor → top-level root.
//   3. Drop archived groups with no live descendant (standalone tombstones).
//   4. Sort siblings alphabetically by label.
//
// Ancestor resolution is by id. Archived virtual nodes are non-interactive
// (BranchSidebar renders them without row affordances).

// Pure function, so no hook: translate off the plugin's instance directly.
// BranchSidebar re-runs this on i18n.language change.
import i18nInstance from "../i18n";

// Keep sameBranchInfo in sync when adding fields: it compares them by name.
export interface BranchInfo {
  readonly id: string;
  readonly name: string;
  readonly isCurrent: boolean;
  // Ancestor branch ids, nearest-first (the `stack` chain: index 0 is the
  // immediate parent). The builder attaches the branch to the first
  // ancestor present in the current set. The zero-string sentinel marks
  // lore root placeholders and is skipped during the walk.
  readonly ancestors?: readonly string[];
  // Optional metadata for personal-branch labels: `category === "personal"`
  // plus a resolved `creator` in `usersById` yields
  // `<authorName>+<last4OfBranchName>`; anything missing falls back to the
  // raw branch name.
  readonly category?: string;
  readonly creator?: string;
  readonly latest?: string;
  // Locally-deleted tombstone marker. Set on entries passed as
  // `archivedBranches`; live branches never carry it.
  readonly archived?: boolean;
}

// UserId → display name map. A null entry (or absent key) means "not
// resolved" — the tree falls back to the raw name for that branch.
export type UsersById = Readonly<
  Record<string, { readonly name: string } | null | undefined>
>;

export type BranchTreeNode = BranchTreeBranchNode | BranchTreeVirtualNode;

export interface BranchTreeBranchNode {
  readonly kind: "branch";
  readonly key: string;
  readonly label: string;
  readonly branch: BranchInfo;
  readonly children: readonly BranchTreeNode[];
}

// `[Archived] {name}` grouping node for a deleted parent. Non-interactive:
// no branch payload, so BranchSidebar renders it without row affordances.
export interface BranchTreeVirtualNode {
  readonly kind: "virtual";
  readonly key: string;
  readonly label: string;
  readonly children: readonly BranchTreeNode[];
}

const ZERO_BRANCH_ID = "00000000000000000000000000000000";

interface MutableBranchNode {
  kind: "branch";
  key: string;
  label: string;
  branch: BranchInfo;
  children: MutableNode[];
}

interface MutableVirtualNode {
  kind: "virtual";
  key: string;
  label: string;
  children: MutableNode[];
}

type MutableNode = MutableBranchNode | MutableVirtualNode;

export function buildBranchTree(
  branches: readonly BranchInfo[],
  usersById: UsersById = Object.create(null),
  archivedBranches: readonly BranchInfo[] = [],
  previous: readonly BranchTreeNode[] = []
): readonly BranchTreeNode[] {
  const language = i18nInstance.language;
  const labels = branches.map((b) => computeLabel(b, usersById));
  const last = lastInputs.get(previous);
  if (
    last &&
    last.language === language &&
    sameBranchList(last.branches, branches, last.labels, labels) &&
    sameBranchList(last.archived, archivedBranches)
  ) {
    return previous;
  }
  const tree = build(branches, labels, archivedBranches, previous);
  lastInputs.set(tree, {
    branches,
    archived: archivedBranches,
    labels,
    language,
  });
  return tree;
}

interface BuildInputs {
  readonly branches: readonly BranchInfo[];
  readonly archived: readonly BranchInfo[];
  readonly labels: readonly string[];
  readonly language: string;
}

// Keyed by the tree they produced, so a no-op emission skips the sort.
const lastInputs = new WeakMap<readonly BranchTreeNode[], BuildInputs>();

function sameBranchList(
  a: readonly BranchInfo[],
  b: readonly BranchInfo[],
  labelsA?: readonly string[],
  labelsB?: readonly string[]
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (info, i) =>
        sameBranchInfo(info, b[i]) && (!labelsA || labelsA[i] === labelsB?.[i])
    )
  );
}

function build(
  branches: readonly BranchInfo[],
  labels: readonly string[],
  archivedBranches: readonly BranchInfo[],
  previous: readonly BranchTreeNode[]
): readonly BranchTreeNode[] {
  const nodesById: Record<string, MutableBranchNode> = Object.create(null);
  branches.forEach((b, i) => {
    if (nodesById[b.id]) return;
    nodesById[b.id] = {
      kind: "branch",
      key: b.id,
      label: labels[i],
      branch: b,
      children: [],
    };
  });

  // Archived tombstones become virtual nodes, keyed by id; ids shadowed by a
  // live branch are skipped. archivedInfoById keeps their lineage for placement.
  const archivedById: Record<string, MutableVirtualNode> = Object.create(null);
  const archivedInfoById: Record<string, BranchInfo> = Object.create(null);
  for (const a of archivedBranches) {
    if (nodesById[a.id] || archivedById[a.id]) continue;
    archivedById[a.id] = {
      kind: "virtual",
      key: `archived:${a.id}`,
      label: i18nInstance.t("sidebar.archivedLabel", { name: a.name }),
      children: [],
    };
    archivedInfoById[a.id] = a;
  }

  const roots: MutableNode[] = [];

  // Live branches attach to the nearest resolvable ancestor (live or
  // archived), so an orphan nests under its deleted parent's group.
  for (const node of Object.values(nodesById)) {
    const parent = findNearestAncestorNode(
      node.branch.ancestors,
      node.key,
      nodesById,
      archivedById
    );
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  // Archived groups attach by their own tombstone lineage, so chained
  // deleted ancestors nest (main → [Archived] a → [Archived] b → child).
  for (const id of Object.keys(archivedById)) {
    const parent = findNearestAncestorNode(
      archivedInfoById[id].ancestors,
      id,
      nodesById,
      archivedById
    );
    if (parent) parent.children.push(archivedById[id]);
    else roots.push(archivedById[id]);
  }

  const pruned = pruneEmptyVirtual(roots);
  sortRecursive(pruned);
  const previousByKey: Record<string, BranchTreeNode> = Object.create(null);
  indexByKey(previous, previousByKey);
  const next = reconcile(pruned, previousByKey);
  return sameChildren(previous, next) ? previous : next;
}

function indexByKey(
  nodes: readonly BranchTreeNode[],
  out: Record<string, BranchTreeNode>
): void {
  for (const n of nodes) {
    out[n.key] = n;
    indexByKey(n.children, out);
  }
}

function sameStrings(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function sameBranchInfo(a: BranchInfo, b: BranchInfo): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.name === b.name &&
      a.isCurrent === b.isCurrent &&
      a.category === b.category &&
      a.creator === b.creator &&
      a.latest === b.latest &&
      a.archived === b.archived &&
      sameStrings(a.ancestors, b.ancestors))
  );
}

function sameChildren(
  a: readonly BranchTreeNode[],
  b: readonly BranchTreeNode[]
): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

// First ancestor (nearest-first) resolving to a live branch or archived
// tombstone, or undefined for roots and fully-orphaned branches. Skips the
// zero sentinel and any self-reference (defensive against malformed lineage).
function findNearestAncestorNode(
  ancestors: readonly string[] | undefined,
  selfId: string,
  nodesById: Record<string, MutableBranchNode>,
  archivedById: Record<string, MutableVirtualNode>
): MutableNode | undefined {
  if (!ancestors) return;
  for (const id of ancestors) {
    if (!id || id === ZERO_BRANCH_ID || id === selfId) continue;
    const live = nodesById[id];
    if (live) return live;
    const archived = archivedById[id];
    if (archived) return archived;
  }
  return;
}

// Drop archived groups that ended up with no live descendant (standalone
// tombstones). Branch nodes are never removed, so after pruning children a
// virtual node is empty iff its whole subtree was tombstones.
function pruneEmptyVirtual(nodes: MutableNode[]): MutableNode[] {
  const out: MutableNode[] = [];
  for (const n of nodes) {
    n.children = pruneEmptyVirtual(n.children);
    if (n.kind === "virtual" && n.children.length === 0) continue;
    out.push(n);
  }
  return out;
}

function sortRecursive(nodes: MutableNode[]): void {
  nodes.sort((a, b) => a.label.localeCompare(b.label));
  for (const n of nodes) sortRecursive(n.children);
}

// Reuses the previous node when label, branch fields and (reused) children
// are unchanged, so memoized rows see the same object across emissions.
function reconcile(
  nodes: readonly MutableNode[],
  previousByKey: Record<string, BranchTreeNode>
): BranchTreeNode[] {
  return nodes.map((node) => {
    const children = reconcile(node.children, previousByKey);
    const prev = previousByKey[node.key];
    if (node.kind === "virtual") {
      if (
        prev?.kind === "virtual" &&
        prev.label === node.label &&
        sameChildren(prev.children, children)
      ) {
        return prev;
      }
      return { kind: "virtual", key: node.key, label: node.label, children };
    }
    if (
      prev?.kind === "branch" &&
      prev.label === node.label &&
      sameBranchInfo(prev.branch, node.branch) &&
      sameChildren(prev.children, children)
    ) {
      return prev;
    }
    return {
      kind: "branch",
      key: node.key,
      label: node.label,
      branch: node.branch,
      children,
    };
  });
}

// Mirrors @lore-vcs/branch-visualizer's isPersonal, which the package doesn't export.
export function isPersonalBranch(
  branch: Pick<BranchInfo, "category">
): boolean {
  return branch.category === "personal";
}

// Personal-branch label shape `${authorName}+${branchName.slice(-4)}`
// when the creator is resolved; raw branch name otherwise.
function computeLabel(branch: BranchInfo, usersById: UsersById): string {
  if (!isPersonalBranch(branch)) return branch.name;
  const creator = branch.creator;
  if (!creator) return branch.name;
  const entry = usersById[creator];
  if (!entry) return branch.name;
  return `${entry.name}+${branch.name.slice(-4)}`;
}
