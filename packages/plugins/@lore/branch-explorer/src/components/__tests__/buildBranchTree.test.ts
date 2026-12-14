// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  buildBranchTree,
  type BranchInfo,
  type BranchTreeNode,
  type UsersById,
} from "../buildBranchTree";

const ZERO_BRANCH_ID = "00000000000000000000000000000000";

// Build a BranchInfo. `parentId` becomes the single-element ancestor chain
// that drives the tree lineage; omit it (or pass the zero sentinel) to make
// the branch a root. For multi-ancestor cases (e.g. a deleted middle
// ancestor) construct the BranchInfo inline with an explicit `ancestors`.
function b(name: string, parentId?: string, isCurrent = false): BranchInfo {
  return {
    id: name,
    name,
    isCurrent,
    ...(parentId ? { ancestors: [parentId] } : {}),
  };
}

// Flatten a tree into ["depth.kind label[/children...]"] for easy snapshot
// assertions without binding tests to React render output.
function flatten(
  nodes: readonly BranchTreeNode[],
  depth = 0
): readonly string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(`${depth}.${n.kind} ${n.label}`);
    out.push(...flatten(n.children, depth + 1));
  }
  return out;
}

describe("buildBranchTree", () => {
  it("returns an empty array when no branches are supplied", () => {
    expect(buildBranchTree([])).toEqual([]);
  });

  it("keeps a single flat branch at the root", () => {
    expect(flatten(buildBranchTree([b("main")]))).toEqual(["0.branch main"]);
  });

  it("nests children under their parent by parentId", () => {
    const tree = buildBranchTree([
      b("mk-feat"),
      b("foo", "mk-feat"),
      b("bar", "mk-feat"),
      b("mk-poc"),
      b("baz", "mk-poc"),
    ]);
    // Siblings are sorted alphabetically by label at every level; all nodes
    // are kind "branch" (no virtual folders in the parent-id model).
    expect(flatten(tree)).toEqual([
      "0.branch mk-feat",
      "1.branch bar",
      "1.branch foo",
      "0.branch mk-poc",
      "1.branch baz",
    ]);
  });

  it("attaches a child to its real parent branch", () => {
    const tree = buildBranchTree([b("dev"), b("foo", "dev")]);
    expect(flatten(tree)).toEqual(["0.branch dev", "1.branch foo"]);
    expect(tree[0].kind).toBe("branch");
  });

  it("nests all children that point at the same parent branch", () => {
    const tree = buildBranchTree([
      b("main"),
      b("dev"),
      b("dev-cshark", "dev"),
      b("dev-lem0nz3st", "dev"),
      b("dev-peely", "dev"),
      b("dev-techypizza", "dev"),
    ]);
    expect(flatten(tree)).toEqual([
      "0.branch dev",
      "1.branch dev-cshark",
      "1.branch dev-lem0nz3st",
      "1.branch dev-peely",
      "1.branch dev-techypizza",
      "0.branch main",
    ]);
  });

  it("follows multi-level parent lineage (grandparent → parent → child)", () => {
    const tree = buildBranchTree([
      b("dev"),
      b("dev-foo", "dev"),
      b("dev-foo-bar", "dev-foo"),
      b("dev-foo-baz", "dev-foo"),
    ]);
    expect(flatten(tree)).toEqual([
      "0.branch dev",
      "1.branch dev-foo",
      "2.branch dev-foo-bar",
      "2.branch dev-foo-baz",
    ]);
  });

  it("keeps branches flat when their parentId is not in the branch set", () => {
    // No `dev` branch in the set — `dev-foo` and `dev-bar` declare an
    // absent parent, so both become top-level roots (alpha-sorted).
    const tree = buildBranchTree([b("dev-foo", "dev"), b("dev-bar", "dev")]);
    expect(flatten(tree)).toEqual(["0.branch dev-bar", "0.branch dev-foo"]);
  });

  it("re-parents an orphan to its nearest surviving ancestor (deleted middle branch)", () => {
    // main -> nested-1 -> nested-2, then nested-1 is deleted. nested-2's
    // ancestor chain still lists [nested-1, main]; it must attach to main
    // rather than appear as a second root.
    const tree = buildBranchTree([
      { id: "main", name: "main", isCurrent: false },
      {
        id: "nested-2",
        name: "nested-2",
        isCurrent: false,
        ancestors: ["nested-1", "main"],
      },
    ]);
    expect(flatten(tree)).toEqual(["0.branch main", "1.branch nested-2"]);
  });

  it("becomes a root only when no ancestor in the chain survives", () => {
    const tree = buildBranchTree([
      {
        id: "orphan",
        name: "orphan",
        isCurrent: false,
        ancestors: ["gone-1", "gone-2"],
      },
    ]);
    expect(flatten(tree)).toEqual(["0.branch orphan"]);
  });

  it("treats the zero-id sentinel parent as a root", () => {
    const tree = buildBranchTree([b("main", ZERO_BRANCH_ID), b("dev", "main")]);
    expect(flatten(tree)).toEqual(["0.branch main", "1.branch dev"]);
  });

  it("builds a deep multi-level lineage and sorts each level", () => {
    const tree = buildBranchTree([
      b("mk"),
      b("feat", "mk"),
      b("plugin-arch-2-main", "feat"),
      b("plugin-arch-1-sdk", "feat"),
      b("fix", "mk"),
      b("plugin-icon-tab-classname", "fix"),
      b("poc", "mk"),
      b("plugin-system", "poc"),
      b("plugin-system-bridge", "plugin-system"),
    ]);
    expect(flatten(tree)).toEqual([
      "0.branch mk",
      "1.branch feat",
      "2.branch plugin-arch-1-sdk",
      "2.branch plugin-arch-2-main",
      "1.branch fix",
      "2.branch plugin-icon-tab-classname",
      "1.branch poc",
      "2.branch plugin-system",
      "3.branch plugin-system-bridge",
    ]);
  });

  it("preserves the BranchInfo on branch nodes", () => {
    const tree = buildBranchTree([b("main", undefined, true), b("dev")]);
    const main = tree.find((n) => n.label === "main");
    expect(main?.kind).toBe("branch");
    if (main?.kind === "branch") {
      expect(main.branch.id).toBe("main");
      expect(main.branch.isCurrent).toBe(true);
    }
  });

  it("labels a personal branch as <author>+<last4> when the creator resolves", () => {
    const branch: BranchInfo = {
      id: "abcd1234ef567890",
      name: "abcd1234ef567890",
      isCurrent: false,
      category: "personal",
      creator: "user-1",
    };
    const usersById: UsersById = { "user-1": { name: "jdoe" } };
    const tree = buildBranchTree([branch], usersById);
    expect(tree[0].label).toBe("jdoe+7890");
  });

  it("falls back to the raw name for personal branches with an unresolved creator", () => {
    const branch: BranchInfo = {
      id: "feature-x",
      name: "feature-x",
      isCurrent: false,
      category: "personal",
      creator: "user-missing",
    };
    expect(buildBranchTree([branch], {})[0].label).toBe("feature-x");
  });

  it("uses the raw name for non-personal branches regardless of usersById", () => {
    const branch: BranchInfo = {
      id: "main",
      name: "main",
      isCurrent: false,
      category: "team",
      creator: "user-1",
    };
    const usersById: UsersById = { "user-1": { name: "jdoe" } };
    expect(buildBranchTree([branch], usersById)[0].label).toBe("main");
  });
});

// Archived tombstone → `[Archived] {name}` virtual node.
function arch(name: string, parentId?: string): BranchInfo {
  return {
    id: name,
    name,
    isCurrent: false,
    archived: true,
    ...(parentId ? { ancestors: [parentId] } : {}),
  };
}

describe("buildBranchTree — archived grouping (ref 20999)", () => {
  it("groups an orphan under an [Archived] node at the root", () => {
    const tree = buildBranchTree([b("child", "gone")], {}, [arch("gone")]);
    expect(flatten(tree)).toEqual([
      "0.virtual [Archived] gone",
      "1.branch child",
    ]);
  });

  it("groups siblings of the same deleted parent under a single node", () => {
    const tree = buildBranchTree(
      [b("child-a", "gone"), b("child-b", "gone")],
      {},
      [arch("gone")]
    );
    expect(flatten(tree)).toEqual([
      "0.virtual [Archived] gone",
      "1.branch child-a",
      "1.branch child-b",
    ]);
  });

  it("nests an archived group under its surviving live ancestor", () => {
    const tree = buildBranchTree([b("main"), b("child", "gone")], {}, [
      arch("gone", "main"),
    ]);
    expect(flatten(tree)).toEqual([
      "0.branch main",
      "1.virtual [Archived] gone",
      "2.branch child",
    ]);
  });

  it("nests chained deleted ancestors", () => {
    const tree = buildBranchTree([b("main"), b("child", "b")], {}, [
      arch("a", "main"),
      arch("b", "a"),
    ]);
    expect(flatten(tree)).toEqual([
      "0.branch main",
      "1.virtual [Archived] a",
      "2.virtual [Archived] b",
      "3.branch child",
    ]);
  });

  it("drops standalone tombstones with no live descendant", () => {
    const tree = buildBranchTree([b("main")], {}, [arch("gone")]);
    expect(flatten(tree)).toEqual(["0.branch main"]);
  });

  it("resolves the archived parent by id, labelling with its name", () => {
    const child: BranchInfo = {
      id: "c",
      name: "child",
      isCurrent: false,
      ancestors: ["gone-id"],
    };
    const gone: BranchInfo = {
      id: "gone-id",
      name: "gone-name",
      isCurrent: false,
      archived: true,
    };
    const tree = buildBranchTree([child], {}, [gone]);
    expect(flatten(tree)).toEqual([
      "0.virtual [Archived] gone-name",
      "1.branch child",
    ]);
  });

  it("lets a live branch shadow an archived entry with the same id", () => {
    const tree = buildBranchTree([b("dup")], {}, [arch("dup")]);
    expect(flatten(tree)).toEqual(["0.branch dup"]);
  });
});

describe("buildBranchTree — node identity across emissions", () => {
  it("reuses every node when re-emitted branches are equal by value", () => {
    const first = buildBranchTree([b("main"), b("a", "main"), b("c", "main")]);
    const second = buildBranchTree(
      [b("main"), b("a", "main"), b("c", "main")],
      {},
      [],
      first
    );
    expect(second[0]).toBe(first[0]);
    expect(second[0].children[0]).toBe(first[0].children[0]);
  });

  it("replaces a changed node and its ancestors only", () => {
    const first = buildBranchTree([
      b("main"),
      b("a", "main"),
      b("c", "main"),
      b("other"),
    ]);
    const second = buildBranchTree(
      [b("main"), b("a", "main"), b("c", "main", true), b("other")],
      {},
      [],
      first
    );
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].children[0]).toBe(first[0].children[0]);
    expect(second[0].children[1]).not.toBe(first[0].children[1]);
    expect(second[1]).toBe(first[1]);
  });

  it("replaces a node whose child set changed", () => {
    const first = buildBranchTree([b("main"), b("a", "main")]);
    const second = buildBranchTree(
      [b("main"), b("a", "main"), b("z", "main")],
      {},
      [],
      first
    );
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].children[0]).toBe(first[0].children[0]);
  });

  it("reuses virtual group nodes when unchanged", () => {
    const child: BranchInfo = {
      id: "child",
      name: "child",
      isCurrent: false,
      ancestors: ["gone"],
    };
    const gone: BranchInfo = {
      id: "gone",
      name: "gone",
      isCurrent: false,
      archived: true,
    };
    const first = buildBranchTree([child], {}, [gone]);
    const second = buildBranchTree([{ ...child }], {}, [{ ...gone }], first);
    expect(second[0]).toBe(first[0]);
  });

  it("updates label and sibling order on a same-ID rename while keeping unaffected nodes", () => {
    const first = buildBranchTree([
      b("main"),
      { id: "b1", name: "alpha", isCurrent: false, ancestors: ["main"] },
      { id: "b1-child", name: "leaf", isCurrent: false, ancestors: ["b1"] },
      b("mike", "main"),
      b("other"),
    ]);
    const second = buildBranchTree(
      [
        b("main"),
        { id: "b1", name: "zulu", isCurrent: false, ancestors: ["main"] },
        { id: "b1-child", name: "leaf", isCurrent: false, ancestors: ["b1"] },
        b("mike", "main"),
        b("other"),
      ],
      {},
      [],
      first
    );
    expect(flatten(second)).toEqual([
      "0.branch main",
      "1.branch mike",
      "1.branch zulu",
      "2.branch leaf",
      "0.branch other",
    ]);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].children[1]).not.toBe(first[0].children[0]);
    expect(second[0].children[0]).toBe(first[0].children[1]);
    expect(second[0].children[1].children[0]).toBe(
      first[0].children[0].children[0]
    );
    expect(second[1]).toBe(first[1]);
  });

  it("updates topology when an archived parent appears and disappears while keeping unaffected nodes", () => {
    const makeBranches = (): BranchInfo[] => [
      b("main"),
      {
        id: "child",
        name: "child",
        isCurrent: false,
        ancestors: ["gone", "main"],
      },
      b("keep", "main"),
      b("other"),
    ];
    const first = buildBranchTree(makeBranches());

    const withArchived = buildBranchTree(
      makeBranches(),
      {},
      [arch("gone", "main")],
      first
    );
    expect(flatten(withArchived)).toEqual([
      "0.branch main",
      "1.virtual [Archived] gone",
      "2.branch child",
      "1.branch keep",
      "0.branch other",
    ]);
    expect(withArchived).not.toBe(first);
    expect(withArchived[0]).not.toBe(first[0]);
    expect(withArchived[0].children[0].children[0]).toBe(first[0].children[0]);
    expect(withArchived[0].children[1]).toBe(first[0].children[1]);
    expect(withArchived[1]).toBe(first[1]);

    const withoutArchived = buildBranchTree(
      makeBranches(),
      {},
      [],
      withArchived
    );
    expect(flatten(withoutArchived)).toEqual([
      "0.branch main",
      "1.branch child",
      "1.branch keep",
      "0.branch other",
    ]);
    expect(withoutArchived).not.toBe(withArchived);
    expect(withoutArchived[0]).not.toBe(withArchived[0]);
    expect(withoutArchived[0].children[0]).toBe(
      withArchived[0].children[0].children[0]
    );
    expect(withoutArchived[0].children[1]).toBe(withArchived[0].children[1]);
    expect(withoutArchived[1]).toBe(withArchived[1]);
  });

  it("removes a branch and replaces only its ancestors", () => {
    const first = buildBranchTree([
      b("main"),
      b("parent", "main"),
      b("a", "parent"),
      b("c", "parent"),
      b("sibling", "main"),
      b("other"),
    ]);
    const second = buildBranchTree(
      [
        b("main"),
        b("parent", "main"),
        b("a", "parent"),
        b("sibling", "main"),
        b("other"),
      ],
      {},
      [],
      first
    );
    expect(flatten(second)).toEqual([
      "0.branch main",
      "1.branch parent",
      "2.branch a",
      "1.branch sibling",
      "0.branch other",
    ]);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].children[0]).not.toBe(first[0].children[0]);
    expect(second[0].children[0].children[0]).toBe(
      first[0].children[0].children[0]
    );
    expect(second[0].children[1]).toBe(first[0].children[1]);
    expect(second[1]).toBe(first[1]);
  });

  it("reuses the tree when a reordered emission produces the same sorted order", () => {
    const first = buildBranchTree([
      b("main"),
      b("a", "main"),
      b("c", "main"),
      b("other"),
    ]);
    const second = buildBranchTree(
      [b("other"), b("c", "main"), b("a", "main"), b("main")],
      {},
      [],
      first
    );
    expect(flatten(second)).toEqual([
      "0.branch main",
      "1.branch a",
      "1.branch c",
      "0.branch other",
    ]);
    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[0].children[0]).toBe(first[0].children[0]);
    expect(second[0].children[1]).toBe(first[0].children[1]);
    expect(second[1]).toBe(first[1]);
  });

  it("updates order and replaces ancestors when same-label siblings swap in a reordered emission", () => {
    const dup1: BranchInfo = {
      id: "id-1",
      name: "dup",
      isCurrent: false,
      ancestors: ["main"],
    };
    const dup2: BranchInfo = {
      id: "id-2",
      name: "dup",
      isCurrent: false,
      ancestors: ["main"],
    };
    const first = buildBranchTree([b("main"), dup1, dup2, b("other")]);
    const second = buildBranchTree(
      [b("main"), { ...dup2 }, { ...dup1 }, b("other")],
      {},
      [],
      first
    );
    expect(second[0].children.map((n) => n.key)).toEqual(["id-2", "id-1"]);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].children[0]).toBe(first[0].children[1]);
    expect(second[0].children[1]).toBe(first[0].children[0]);
    expect(second[1]).toBe(first[1]);
  });
});

describe("buildBranchTree — no-op emissions", () => {
  it("returns the previous root array when nothing changed", () => {
    const make = () => [b("main"), b("a", "main"), b("c", "main")];
    const first = buildBranchTree(make());
    expect(buildBranchTree(make(), undefined, [], first)).toBe(first);
  });

  it("returns the previous root array for 9000 unchanged branches", () => {
    const make = () => [
      b("main"),
      ...Array.from({ length: 9000 }, (_, i) => b(`br-${i}`, "main")),
    ];
    const first = buildBranchTree(make());
    expect(buildBranchTree(make(), undefined, [], first)).toBe(first);
  });

  it("builds a new tree when a personal creator resolves", () => {
    const branches: BranchInfo[] = [
      b("main"),
      { ...b("p-branch", "main"), category: "personal", creator: "u1" },
    ];
    const first = buildBranchTree(branches, {});
    const next = buildBranchTree(branches, { u1: { name: "Ann" } }, [], first);
    expect(next).not.toBe(first);
    expect(flatten(next)).toContain("1.branch Ann+anch");
  });

  it("does not attach a duplicated id twice", () => {
    const tree = buildBranchTree([b("main"), b("a", "main"), b("a", "main")]);
    expect(flatten(tree)).toEqual(["0.branch main", "1.branch a"]);
  });
});
