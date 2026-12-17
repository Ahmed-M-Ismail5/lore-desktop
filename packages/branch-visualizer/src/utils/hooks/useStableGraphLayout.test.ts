// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

/**
 * @vitest-environment jsdom
 */
import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { renderHook } from "@testing-library/react";

import { useStableGraphLayout } from "./useStableGraphLayout";
import { GraphNodeType } from "../../types/types";
import { NODE_DISTANCE } from "../graph/constants";
import { materializeGraphView } from "../graph/graphView";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";

const makeBranch = (
  overrides: Partial<IBranchListEntry> & { id: string; name: string }
): IBranchListEntry => ({
  location: LoreBranchLocation.LOCAL,
  category: "default",
  latest: "",
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  displayName: overrides.name,
  archived: false,
  ...overrides,
});

const makeRevision = (
  revision: string,
  branch: string,
  parent: [string, string] = ["", ""]
): IRevisionData =>
  ({
    revision,
    revisionNumber: Number(revision) || 0,
    parent,
    metadata: {
      branch,
      timestamp: 1700000000,
      message: `rev ${revision}`,
      "committed-by": "user-1",
      "created-by": "user-1",
      "reviewed-by": "",
      "merged-by": "",
      "change-request": "",
      "status-checks": "",
    } as IRevisionMetadata,
  }) as IRevisionData;

describe("useStableGraphLayout", () => {
  it.each([false, true])(
    "picks up a newly listed branch when only the branches input changes (reuseLanes=%s)",
    (reuseLanes) => {
      const main = makeBranch({ id: "main", name: "main", created: 100 });
      const feature = makeBranch({
        id: "feature",
        name: "feature",
        stack: [{ branch: "main", revision: "r1" }],
        created: 200,
      });
      const revisions = [
        makeRevision("r1", "main"),
        makeRevision("r2", "main", ["r1", ""]),
        makeRevision("f1", "feature", ["r1", ""]),
        makeRevision("r3", "main", ["r2", "bridge"]),
      ];
      const edgeOnlyRevisions = {
        bridge: makeRevision("bridge", "deleted-personal", ["r1", "f1"]),
      };

      const { result, rerender } = renderHook(
        ({ branches }: { branches: IBranchListEntry[] }) =>
          useStableGraphLayout(
            revisions,
            branches,
            null,
            edgeOnlyRevisions,
            undefined,
            undefined,
            null,
            null,
            reuseLanes
          ),
        { initialProps: { branches: [main] } }
      );

      expect(materializeGraphView(result.current).nodes.f1).toBeUndefined();
      expect(
        materializeGraphView(result.current).edges.some((e) => e.to === "f1")
      ).toBe(false);

      rerender({ branches: [main, feature] });

      expect(materializeGraphView(result.current).nodes.f1).toBeDefined();
      expect(
        materializeGraphView(result.current).edges.some(
          (e) => e.from === "r3" && e.to === "f1" && e.isMergeEdge
        )
      ).toBe(true);
    }
  );

  it("rebuilds with packed lanes when reuseLanes is switched on", () => {
    const branches = [
      makeBranch({ id: "a", name: "a", created: 1 }),
      makeBranch({ id: "s", name: "s", created: 2 }),
      makeBranch({ id: "b", name: "b", created: 3 }),
    ];
    const revisions = [
      makeRevision("a1", "a"),
      makeRevision("s1", "s"),
      makeRevision("s2", "s", ["s1", ""]),
      makeRevision("s3", "s", ["s2", ""]),
      makeRevision("s4", "s", ["s3", ""]),
      makeRevision("s5", "s", ["s4", ""]),
      makeRevision("b1", "b"),
    ];

    const { result, rerender } = renderHook(
      ({ reuseLanes }: { reuseLanes: boolean }) =>
        useStableGraphLayout(
          revisions,
          branches,
          null,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          reuseLanes
        ),
      { initialProps: { reuseLanes: false } }
    );
    expect(result.current.branchLanes.b).toBe(2);

    rerender({ reuseLanes: true });

    // b starts well past a's only node, so it reuses a's lane.
    expect(result.current.branchLanes.b).toBe(0);
  });

  it("first render: applies first-build seed (newest at X = 0)", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    const { result } = renderHook(() =>
      useStableGraphLayout(revisions, [mainBranch], null)
    );

    expect(materializeGraphView(result.current).nodes["3"].x).toBe(0);
    expect(materializeGraphView(result.current).nodes["2"].x).toBe(
      -NODE_DISTANCE
    );
    expect(materializeGraphView(result.current).nodes["1"].x).toBe(
      -2 * NODE_DISTANCE
    );
  });

  it("subsequent render: preserves existing positions when older revisions are prepended", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const initialRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    const { result, rerender } = renderHook(
      ({ revisions }: { revisions: IRevisionData[] }) =>
        useStableGraphLayout(revisions, [mainBranch], null),
      { initialProps: { revisions: initialRevisions } }
    );

    // Capture positions from first render
    const firstRenderPositions = {
      "1": materializeGraphView(result.current).nodes["1"].x,
      "2": materializeGraphView(result.current).nodes["2"].x,
      "3": materializeGraphView(result.current).nodes["3"].x,
    };

    // Rerender with older revision prepended
    const expandedRevisions = [makeRevision("0", "b1"), ...initialRevisions];
    rerender({ revisions: expandedRevisions });

    // Existing positions preserved exactly across renders
    expect(materializeGraphView(result.current).nodes["1"].x).toBe(
      firstRenderPositions["1"]
    );
    expect(materializeGraphView(result.current).nodes["2"].x).toBe(
      firstRenderPositions["2"]
    );
    expect(materializeGraphView(result.current).nodes["3"].x).toBe(
      firstRenderPositions["3"]
    );
    // New older revision extends further left
    expect(materializeGraphView(result.current).nodes["0"].x).toBe(
      firstRenderPositions["1"] - NODE_DISTANCE
    );
  });

  it("empty rebuild clears ref so next non-empty build re-seeds", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const initialRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    const { result, rerender } = renderHook(
      ({ revisions }: { revisions: IRevisionData[] }) =>
        useStableGraphLayout(revisions, [mainBranch], null),
      { initialProps: { revisions: initialRevisions } }
    );

    // Empty rebuild simulates branchListRequested clearing state
    rerender({ revisions: [] });
    expect(
      Object.keys(materializeGraphView(result.current).nodes)
    ).toHaveLength(0);

    // Next non-empty rebuild with different revisions — fresh seed
    const newRevisions = [
      makeRevision("a", "b1"),
      makeRevision("b", "b1", ["a", ""]),
    ];
    rerender({ revisions: newRevisions });

    // Fresh seed: newest ("b") at X = 0 regardless of prior state
    expect(materializeGraphView(result.current).nodes.b.x).toBe(0);
    expect(materializeGraphView(result.current).nodes.a.x).toBe(-NODE_DISTANCE);
  });

  it("filter cycles: branches toggled on/off repeatedly without crashing or corrupting positions", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const featureBranch = makeBranch({
      id: "b2",
      name: "feature",
      latest: "F1",
      stack: [{ branch: "b1", revision: "2" }],
      created: 2000,
    });
    const mainOnly = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];
    const withFeature = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("F1", "b2", ["2", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    type Props = {
      revisions: IRevisionData[];
      branches: IBranchListEntry[];
    };

    const { result, rerender } = renderHook(
      ({ revisions, branches }: Props) =>
        useStableGraphLayout(revisions, branches, null),
      {
        initialProps: {
          revisions: mainOnly,
          branches: [mainBranch],
        },
      }
    );

    const initialMainThreeX = materializeGraphView(result.current).nodes["3"].x;

    // Cycle: filter-on, filter-off, filter-on, filter-off
    rerender({ revisions: withFeature, branches: [mainBranch, featureBranch] });
    expect(materializeGraphView(result.current).nodes["3"].x).toBe(
      initialMainThreeX
    ); // newest-of-overlap preserved

    rerender({ revisions: mainOnly, branches: [mainBranch] });
    expect(materializeGraphView(result.current).nodes["3"].x).toBe(
      initialMainThreeX
    );
    expect(materializeGraphView(result.current).nodes.F1).toBeUndefined();

    rerender({ revisions: withFeature, branches: [mainBranch, featureBranch] });
    expect(materializeGraphView(result.current).nodes["3"].x).toBe(
      initialMainThreeX
    );

    rerender({ revisions: mainOnly, branches: [mainBranch] });
    expect(materializeGraphView(result.current).nodes["3"].x).toBe(
      initialMainThreeX
    );
    // All three main revisions still positioned after filter cycles
    expect(materializeGraphView(result.current).nodes["1"]).toBeDefined();
    expect(materializeGraphView(result.current).nodes["2"]).toBeDefined();
    expect(materializeGraphView(result.current).nodes["3"]).toBeDefined();
  });

  it("keeps a branch label at its offset from the parent revision when older revisions are prepended", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "2" });
    const emptyBranch = makeBranch({
      id: "e1",
      name: "empty-feature",
      latest: "2",
      stack: [{ branch: "b1", revision: "2" }],
      created: 1800000000,
    });
    const initialRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
    ];

    const { result, rerender } = renderHook(
      ({ revisions }: { revisions: IRevisionData[] }) =>
        useStableGraphLayout(revisions, [mainBranch, emptyBranch], null),
      { initialProps: { revisions: initialRevisions } }
    );

    // Find label node on first render
    const firstLabel = Object.values(
      materializeGraphView(result.current).nodes
    ).find((n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "e1");
    expect(firstLabel).toBeDefined();
    const firstLabelX = firstLabel!.x;
    const firstRevisionX = materializeGraphView(result.current).nodes["2"].x;

    // Rerender with older revision prepended
    const expanded = [makeRevision("0", "b1"), ...initialRevisions];
    rerender({ revisions: expanded });

    const secondLabel = Object.values(
      materializeGraphView(result.current).nodes
    ).find((n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "e1");
    expect(secondLabel).toBeDefined();

    // Label preserves relative offset from its parent revision ("2")
    expect(
      secondLabel!.x - materializeGraphView(result.current).nodes["2"].x
    ).toBe(firstLabelX - firstRevisionX);
  });

  describe("layout anchor", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const archivedBranches = {
      "arch-1": {
        location: LoreBranchLocation.REMOTE,
        id: "arch-1",
        name: "feature-x",
        category: "default",
        latest: "11",
        stack: [{ branch: "b1", revision: "2" }],
        creator: "user-1",
        created: 1700000000,
        isCurrent: false,
        archived: false,
      },
    };
    const hiddenRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];
    const revealedRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("10", "arch-1", ["2", ""]),
      makeRevision("11", "arch-1", ["10", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];
    const laterRevisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("10", "arch-1", ["2", ""]),
      makeRevision("11", "arch-1", ["10", ""]),
      makeRevision("12", "arch-1", ["11", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    interface IProps {
      revisions: IRevisionData[];
      revealed: string[];
      layoutAnchorNodeId: string | null;
    }

    const renderLayout = (initialProps: IProps) =>
      renderHook(
        ({ revisions, revealed, layoutAnchorNodeId }: IProps) =>
          useStableGraphLayout(
            revisions,
            [mainBranch],
            null,
            undefined,
            archivedBranches,
            revealed,
            null,
            null,
            false,
            layoutAnchorNodeId
          ),
        { initialProps }
      );

    it("keeps the anchor revision in place while the same anchor stays set, including when the revealed branch's revisions arrive later", () => {
      const anchor = "2";
      const { result, rerender } = renderLayout({
        revisions: hiddenRevisions,
        revealed: [],
        layoutAnchorNodeId: null,
      });
      const hiddenX2 = materializeGraphView(result.current).nodes["2"].x;
      const hiddenX3 = materializeGraphView(result.current).nodes["3"].x;

      rerender({
        revisions: revealedRevisions,
        revealed: ["arch-1"],
        layoutAnchorNodeId: anchor,
      });
      expect(materializeGraphView(result.current).nodes["2"].x).toBe(hiddenX2);
      expect(materializeGraphView(result.current).nodes["3"].x).not.toBe(
        hiddenX3
      );

      rerender({
        revisions: laterRevisions,
        revealed: ["arch-1"],
        layoutAnchorNodeId: anchor,
      });
      expect(materializeGraphView(result.current).nodes["2"].x).toBe(hiddenX2);
    });

    it("holds an icon anchored on the parent's label node when the fork revision is outside the loaded window", () => {
      const featureBranch = makeBranch({
        id: "b2",
        name: "feature-a",
        latest: "21",
        stack: [{ branch: "b1", revision: "1" }],
        created: 1700000100,
      });
      const forkOutsideWindow = {
        "arch-1": {
          ...archivedBranches["arch-1"],
          stack: [{ branch: "b2", revision: "19" }],
        },
      };
      const loaded = [
        makeRevision("1", "b1"),
        makeRevision("20", "b2", ["1", ""]),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("21", "b2", ["20", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const withArchived = [
        makeRevision("1", "b1"),
        makeRevision("20", "b2", ["1", ""]),
        makeRevision("30", "arch-1", ["19", ""]),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("31", "arch-1", ["30", ""]),
        makeRevision("21", "b2", ["20", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const render = (initialProps: IProps) =>
        renderHook(
          ({ revisions, revealed, layoutAnchorNodeId }: IProps) =>
            useStableGraphLayout(
              revisions,
              [mainBranch, featureBranch],
              null,
              undefined,
              forkOutsideWindow,
              revealed,
              null,
              null,
              false,
              layoutAnchorNodeId
            ),
          { initialProps }
        );

      const { result, rerender } = render({
        revisions: loaded,
        revealed: [],
        layoutAnchorNodeId: null,
      });
      const icon = result.current.archiveIcons[0];
      expect(icon.branchPointRevisionId).toBe("label:b2");
      const labelX = materializeGraphView(result.current).nodes["label:b2"].x;

      rerender({
        revisions: loaded,
        revealed: ["arch-1"],
        layoutAnchorNodeId: icon.branchPointRevisionId,
      });
      rerender({
        revisions: withArchived,
        revealed: ["arch-1"],
        layoutAnchorNodeId: icon.branchPointRevisionId,
      });
      expect(materializeGraphView(result.current).nodes["label:b2"].x).toBe(
        labelX
      );
      expect(result.current.archiveIcons[0].x).toBe(icon.x);
    });
  });
});
