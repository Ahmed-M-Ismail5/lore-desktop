// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

/**
 * @vitest-environment jsdom
 */
import { NODE_DISTANCE } from "./constants";
import {
  branchMembershipKey,
  nextDateAxisPartition,
} from "./dateAxisPartition";
import { groupNodesByDay } from "./groupNodesByDay";
import { clearLabelWidthCache } from "./measureLabelWidth";
import { walkDays } from "./walkDays";
import { GraphNodeType } from "../../types/types";

import type { IDateBucket } from "./walkDays";
import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { TGraphNode } from "../../types/types";

// jsdom has no 2D context, so the real measurer returns 0 and everything fits.
// The layout sends one day grouping per build; reuse it per nodes object so
// "same layout" keeps the same days reference, as one build does.
const daysByNodes = new WeakMap<object, ReturnType<typeof groupNodesByDay>>();
const daysOf = (nodes: Record<string, TGraphNode>) => {
  let days = daysByNodes.get(nodes);
  if (!days) {
    days = groupNodesByDay(nodes);
    daysByNodes.set(nodes, days);
  }
  return days;
};
const partitionOf = (
  nodes: Record<string, TGraphNode>,
  ...rest: Parameters<typeof nextDateAxisPartition> extends [
    unknown,
    ...infer R,
  ]
    ? R
    : never
) => nextDateAxisPartition(daysOf(nodes), ...rest);

const PX_PER_CHAR = 7;

const stubTextMetrics = () => {
  const ctx = {
    font: "",
    measureText: (text: string) => ({ width: text.length * PX_PER_CHAR }),
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
};

const day = (m: number, d: number) => new Date(2024, m - 1, d);
// Intl emits thin spaces around the en dash.
const EN_DASH = "\u2009\u2013\u2009";

// A rebuild, for comparing against what the partition chose.
const computeDateBuckets = (
  nodes: Record<string, TGraphNode>,
  scale: number,
  locale: string
) => walkDays(groupNodesByDay(nodes), scale, locale);

const revisionNode = (id: string, x: number, date: Date): TGraphNode =>
  ({
    id,
    type: GraphNodeType.REVISION,
    x,
    y: 0,
    lane: 0,
    branchId: "b1",
    isBranchingPoint: false,
    isMergingPoint: false,
    revision: {
      revision: id,
      parent: ["", ""],
      metadata: { timestamp: date.getTime() } as IRevisionMetadata,
    },
  }) as TGraphNode;

// Oldest at x = 0, one slot per commit, in the order buildGraphLayout emits.
const nodesFor = (spec: [Date, number][]): Record<string, TGraphNode> => {
  const nodes: TGraphNode[] = [];
  let x = 0;
  for (const [date, commits] of [...spec].reverse()) {
    for (let i = 0; i < commits; i += 1) {
      nodes.push(revisionNode(`r${nodes.length}`, x, date));
      x += NODE_DISTANCE;
    }
  }
  return Object.fromEntries(nodes.map((n) => [n.id, n]));
};

const BASE: [Date, number][] = [
  [day(8, 7), 4],
  [day(8, 2), 4],
  [day(8, 1), 4],
];

// Three buckets at scale 1 in en-US, but only two once the labels get wider or
// the graph gets narrower — so it can tell a stale partition from a fresh one.
const NARROW: [Date, number][] = [
  [day(2, 25), 1],
  [day(2, 24), 3],
  [day(2, 19), 3],
  [day(2, 12), 2],
];

describe("nextDateAxisPartition", () => {
  beforeEach(() => {
    clearLabelWidthCache();
    stubTextMetrics();
  });

  it("walks from scratch with no previous partition", () => {
    const nodes = nodesFor(BASE);

    expect(partitionOf(nodes, 1, "en-US").buckets).toEqual(
      computeDateBuckets(nodes, 1, "en-US")
    );
  });

  it("patches when revisions arrive, keeping the pinned membership", () => {
    const first = partitionOf(nodesFor(BASE), 1, "en-US");

    // A teammate's Aug 4 commit lands inside the middle bucket's coverage.
    clearLabelWidthCache();
    const withArrival = nodesFor([
      [day(8, 7), 4],
      [day(8, 4), 1],
      [day(8, 2), 4],
      [day(8, 1), 4],
    ]);
    const patched = partitionOf(withArrival, 1, "en-US", [], first).buckets;

    expect(patched.length).toBe(first.buckets.length);
    expect(patched[1].label).toBe(`Aug 2${EN_DASH}4, 2024`);
    // A rebuild would re-partition; patching pins each bucket's own start.
    expect(patched.map((b: IDateBucket) => b.startDay)).toEqual(
      first.buckets.map((b: IDateBucket) => b.startDay)
    );
  });

  it("rebuilds on a zoom settle rather than patching the old partition", () => {
    const first = partitionOf(nodesFor(BASE), 1, "en-US");
    const nodes = nodesFor(BASE);

    clearLabelWidthCache();
    const zoomed = partitionOf(nodes, 0.2, "en-US", [], first);

    clearLabelWidthCache();
    expect(zoomed.buckets).toEqual(computeDateBuckets(nodes, 0.2, "en-US"));
  });

  it("rebuilds on a locale change, since label widths move the boundaries", () => {
    const first = partitionOf(nodesFor(NARROW), 1, "en-US");
    expect(first.buckets.map((b: IDateBucket) => b.label)).toEqual([
      `Feb 24${EN_DASH}25, 2024`,
      "Feb 19, 2024",
      "Feb 12, 2024",
    ]);

    // `2024/02/24\u301c2024/02/25` is wider than `Feb 24 - 25, 2024`, so one
    // fewer bucket fits. Relabelling in place would leave three narrow panels.
    clearLabelWidthCache();
    const nodes = nodesFor(NARROW);
    const translated = partitionOf(nodes, 1, "ja", [], first);

    expect(translated.buckets).toHaveLength(2);
    clearLabelWidthCache();
    expect(translated.buckets).toEqual(computeDateBuckets(nodes, 1, "ja"));
  });

  it("rebuilds when a day disappears, since pinned membership no longer holds", () => {
    // Hiding an archived branch or deleting a branch removes commits.
    const first = partitionOf(nodesFor(NARROW), 1, "en-US");
    const fewer = nodesFor(
      NARROW.filter(([d]) => d.getTime() !== day(2, 24).getTime())
    );

    clearLabelWidthCache();
    const rebuilt = partitionOf(fewer, 1, "en-US", [], first);

    // Patching would have kept all three labels, including `Feb 24 - 25` for a
    // day that no longer holds a commit, on panels three slots narrower.
    expect(rebuilt.buckets.map((b: IDateBucket) => b.label)).toEqual([
      `Feb 18${EN_DASH}25, 2024`,
      "Feb 12, 2024",
    ]);
    clearLabelWidthCache();
    expect(rebuilt.buckets).toEqual(computeDateBuckets(fewer, 1, "en-US"));
  });

  it("treats a view-dep list of a different length as a change", () => {
    const marker = ["b9"];
    const first = partitionOf(nodesFor(BASE), 1, "en-US", [marker]);
    // Same scale and locale, so the dep list is the only thing that changed.
    const appended = nodesFor([[day(8, 8), 1], ...BASE]);

    // Growing the list has to count too: comparing only the shorter list's
    // entries would report a match and patch a partition built without the dep.
    clearLabelWidthCache();
    const grown = partitionOf(appended, 1, "en-US", [marker, marker], first);

    expect(grown.viewDeps).toHaveLength(2);
    clearLabelWidthCache();
    expect(grown.buckets).toEqual(computeDateBuckets(appended, 1, "en-US"));
  });

  it("rebuilds when a view input changes even though the day set only grew", () => {
    // Revealing an archived branch adds commits with no revision arriving, so
    // the day set alone cannot tell it apart from a background arrival.
    const noneRevealed: string[] = [];
    const revealed = ["b9"];
    const first = partitionOf(nodesFor(BASE), 1, "en-US", [noneRevealed]);
    // An appended day is where pinning provably diverges from a rebuild: it
    // earns its own panel, where a rebuild would fold it into a week.
    const withRevealed = nodesFor([[day(8, 8), 1], ...BASE]);

    clearLabelWidthCache();
    const patchedAnyway = partitionOf(
      withRevealed,
      1,
      "en-US",
      [noneRevealed],
      first
    );
    clearLabelWidthCache();
    const rebuilt = partitionOf(withRevealed, 1, "en-US", [revealed], first);

    clearLabelWidthCache();
    expect(rebuilt.buckets).toEqual(
      computeDateBuckets(withRevealed, 1, "en-US")
    );
    // The same nodes patched instead, so the two paths are genuinely distinct.
    expect(patchedAnyway.buckets).not.toEqual(rebuilt.buckets);
  });

  it("reuses the day grouping when the layout has not changed", () => {
    const nodes = nodesFor(NARROW);
    const first = partitionOf(nodes, 1, "en-US");

    clearLabelWidthCache();
    const zoomed = partitionOf(nodes, 0.6, "en-US", [], first);

    // Same reference, so grouping is skipped rather than repeated.
    expect(zoomed.days).toBe(first.days);
    clearLabelWidthCache();
    expect(zoomed.buckets).toEqual(computeDateBuckets(nodes, 0.6, "en-US"));
  });

  it("regroups when the layout changed, so geometry never goes stale", () => {
    const first = partitionOf(nodesFor(NARROW), 1, "en-US");
    // Feb 12 goes from two commits to five, shifting everything newer three slots.
    const moved = nodesFor([
      [day(2, 25), 1],
      [day(2, 24), 3],
      [day(2, 19), 3],
      [day(2, 12), 5],
    ]);

    clearLabelWidthCache();
    const patched = partitionOf(moved, 1, "en-US", [], first);

    expect(patched.days).not.toBe(first.days);
    expect(patched.days[0].maxX).toBe(first.days[0].maxX + 3 * NODE_DISTANCE);
    // Carrying the old reference forward would make the next call reuse a
    // grouping built for a layout two steps back.
    expect(patched.days).toBe(daysOf(moved));
  });

  describe("branchMembershipKey", () => {
    it("ignores a moved latest pointer", () => {
      // `loreBranchInfo` replaces the branch entry on every commit, so keying on
      // the selector's output would rebuild instead of patching.
      expect(
        branchMembershipKey([
          { id: "b1", latest: "r1" },
          { id: "b2", latest: "r9" },
        ] as unknown as { id: string }[])
      ).toBe(
        branchMembershipKey([
          { id: "b1", latest: "r2" },
          { id: "b2", latest: "r9" },
        ] as unknown as { id: string }[])
      );
    });

    it("changes when a branch appears or disappears", () => {
      const two = branchMembershipKey([{ id: "b1" }, { id: "b2" }]);

      expect(branchMembershipKey([{ id: "b1" }])).not.toBe(two);
      expect(
        branchMembershipKey([{ id: "b1" }, { id: "b2" }, { id: "b3" }])
      ).not.toBe(two);
      // One deleted and one created in the same tick leaves the count alone.
      expect(branchMembershipKey([{ id: "b1" }, { id: "b3" }])).not.toBe(two);
    });

    it("ignores ordering, which only moves lanes", () => {
      expect(branchMembershipKey([{ id: "b2" }, { id: "b1" }])).toBe(
        branchMembershipKey([{ id: "b1" }, { id: "b2" }])
      );
    });
  });

  it("patches a commit even though the branch list object changed", () => {
    const first = partitionOf(nodesFor(BASE), 1, "en-US", [
      branchMembershipKey([{ id: "b1" }]),
    ]);
    const appended = nodesFor([[day(8, 8), 1], ...BASE]);

    clearLabelWidthCache();
    const patched = partitionOf(
      appended,
      1,
      "en-US",
      // A fresh array with the same membership, as a commit produces.
      [branchMembershipKey([{ id: "b1" }])],
      first
    );

    // The new day keeps its own panel. Rebuilding folds it into a week
    // and merges the previously-newest day backwards into its older neighbour.
    expect(patched.buckets[0].label).toBe("Aug 8, 2024");
    expect(patched.buckets[0].isNewest).toBe(true);
    clearLabelWidthCache();
    expect(patched.buckets).not.toEqual(
      computeDateBuckets(appended, 1, "en-US")
    );
  });

  it("carries its inputs forward so the next call can compare against them", () => {
    const nodes = nodesFor(BASE);
    const partition = partitionOf(nodes, 0.4, "ja", [1, 2]);

    expect(partition.scale).toBe(0.4);
    expect(partition.locale).toBe("ja");
    expect(partition.viewDeps).toEqual([1, 2]);
    expect(partition.days).toBe(daysOf(nodes));
    expect(partition.days.map((d) => d.dayMs)).toEqual([
      day(8, 7).getTime(),
      day(8, 2).getTime(),
      day(8, 1).getTime(),
    ]);
  });
});
