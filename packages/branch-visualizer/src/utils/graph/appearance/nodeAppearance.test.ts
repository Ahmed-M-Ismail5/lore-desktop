// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { expectTypeOf } from "vitest";

import { buildAppearanceFixture } from "./appearanceFixture";
import { resolveNodeAppearance } from "./nodeAppearance";
import { GraphNodeType } from "../../../types/types";

import type { INodeAppearanceContext } from "./nodeAppearance";
import type { IRevisionNode } from "../../../types/types";

describe("resolveNodeAppearance", () => {
  const {
    layout,
    ctx,
    ctxRewound,
    ctxSelected,
    ctxSelectedOtherPersonal,
    cases,
    expected,
  } = buildAppearanceFixture();

  const revisionNode = (nodeId: string): IRevisionNode => {
    const node = layout.nodes[nodeId];
    if (node.type !== GraphNodeType.REVISION) {
      throw new Error(`${nodeId} is not a revision node`);
    }
    return node;
  };

  it("current personal radius 10, other personal 8, tracked regular 12 with initials; the pushed revision on the current personal branch is marked pushed and one on main is not; under ctxRewound the synced feature-t node shows the rewind icon; another user's revealed-archived personal node is not interactive", () => {
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.currentPersonal), ctx)
        ?.radius
    ).toBe(10);
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.otherPersonal), ctx)
        ?.radius
    ).toBe(8);
    const tracked = resolveNodeAppearance(
      revisionNode(cases.nodes.trackedRegular),
      ctx
    );
    expect(tracked?.radius).toBe(12);
    expect(tracked?.text).toBe("M");
    expect(
      resolveNodeAppearance(
        revisionNode(cases.nodes.currentPersonalPushed),
        ctx
      )?.isPushed
    ).toBe(true);
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.mainSynced), ctx)?.isPushed
    ).toBeUndefined();
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.feature), ctxRewound)
        ?.showRewindIcon
    ).toBe(true);
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.feature), ctxRewound)
        ?.showDot
    ).toBe(true);
    expect(
      resolveNodeAppearance(
        revisionNode(cases.nodes.revealedArchivedPersonal),
        ctx
      )?.interactive
    ).toBe(false);
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.otherPersonal), ctx)
        ?.interactive
    ).toBe(false);

    for (const [nodeId, want] of Object.entries(expected.nodes)) {
      expect(resolveNodeAppearance(revisionNode(nodeId), ctx), nodeId).toEqual(
        want
      );
    }
    for (const [nodeId, want] of Object.entries(expected.nodesRewound)) {
      expect(
        resolveNodeAppearance(revisionNode(nodeId), ctxRewound),
        nodeId
      ).toEqual(want);
    }
  });

  it("a selected node on a non-tracked branch is marked selected and shows its author initial while keeping its branch-coloured fill", () => {
    const unselected = resolveNodeAppearance(
      revisionNode(cases.nodes.feature),
      ctx
    );
    expect(unselected?.selected).toBe(false);
    expect(unselected?.text).toBeUndefined();
    const selected = resolveNodeAppearance(
      revisionNode(cases.nodes.feature),
      ctxSelected
    );
    expect(selected).toEqual({
      ...unselected,
      selected: true,
      text: "M",
    });
    expect(selected?.innerColor).toBeUndefined();
    expect(
      resolveNodeAppearance(revisionNode(cases.nodes.trackedRegular), ctx)
        ?.selected
    ).toBe(false);
  });

  it("only the selected node is selected, and another user's personal node is never selected", () => {
    expect(
      resolveNodeAppearance(
        revisionNode(cases.nodes.trackedRegular),
        ctxSelected
      )?.selected
    ).toBe(false);
    const other = resolveNodeAppearance(
      revisionNode(cases.nodes.otherPersonal),
      ctxSelectedOtherPersonal
    );
    expect(other?.selected).toBe(false);
    expect(other?.text).toBeUndefined();
  });

  it("a node that is both a branching and a merging point resolves to the pill shape, unless it shows the rewind icon", () => {
    const doubleEvent: IRevisionNode = {
      ...revisionNode(cases.nodes.feature),
      isBranchingPoint: true,
      isMergingPoint: true,
    };
    expect(resolveNodeAppearance(doubleEvent, ctx)?.shape).toBe("pill");
    expect(resolveNodeAppearance(doubleEvent, ctxRewound)?.shape).toBe(
      "circle"
    );
    expect(
      resolveNodeAppearance({ ...doubleEvent, isMergingPoint: false }, ctx)
        ?.shape
    ).toBe("circle");
  });

  it("returns null when the node's branch has no colour entry and drops interactivity when menus are disabled", () => {
    const node = revisionNode(cases.nodes.feature);
    const withoutFeature = {
      ...ctx,
      branchesWithColorById: Object.fromEntries(
        Object.entries(ctx.branchesWithColorById).filter(
          ([branchId]) => branchId !== "feature-t"
        )
      ),
    };
    expect(resolveNodeAppearance(node, withoutFeature)).toBeNull();
    expect(
      resolveNodeAppearance(node, { ...ctx, menuEnabled: false })?.interactive
    ).toBe(false);
    expect(
      resolveNodeAppearance(node, {
        ...ctx,
        menuEnabled: false,
        selectEnabled: true,
      })?.interactive
    ).toBe(true);
  });

  it("revision nodes receive primitives only: no vars, attrs or tooltip metadata", () => {
    for (const nodeId of Object.values(cases.nodes)) {
      const appearance = resolveNodeAppearance(revisionNode(nodeId), ctx);
      expect(Object.keys(appearance ?? {}).sort(), nodeId).toEqual([
        "color",
        "innerColor",
        "interactive",
        "isPushed",
        "radius",
        "selected",
        "shape",
        "showDot",
        "showRewindIcon",
        "text",
      ]);
    }
  });

  it("a selected revision on a non-tracked branch is selected, shows its author initial from revisionUserDataById and keeps the otherwise-resolved fill and push state", () => {
    const node = revisionNode(cases.nodes.feature);
    const before = resolveNodeAppearance(node, ctx);
    const after = resolveNodeAppearance(node, {
      ...ctx,
      selectedRevisionId: node.id,
    });
    expect(before?.selected).toBe(false);
    expect(before?.text).toBeUndefined();
    expect(after?.selected).toBe(true);
    expect(after?.text).toBe(ctx.revisionUserDataById[node.id].initial);
    expect(after?.innerColor).toBe(before?.innerColor);
    expect(after?.isPushed).toBe(before?.isPushed);
    expect(after?.color).toBe(before?.color);
  });

  it("only the matching revision is selected; a null selection selects nothing", () => {
    const selectedCtx = {
      ...ctx,
      selectedRevisionId: cases.nodes.trackedRegular,
    };
    for (const nodeId of Object.values(cases.nodes)) {
      expect(
        resolveNodeAppearance(revisionNode(nodeId), selectedCtx)?.selected,
        nodeId
      ).toBe(nodeId === cases.nodes.trackedRegular);
      expect(
        resolveNodeAppearance(revisionNode(nodeId), ctx)?.selected,
        nodeId
      ).toBe(false);
    }
  });

  it("a selected revision on another user's personal branch stays non-interactive and unselected", () => {
    const node = revisionNode(cases.nodes.otherPersonal);
    const appearance = resolveNodeAppearance(node, {
      ...ctx,
      selectedRevisionId: node.id,
    });
    expect(appearance?.interactive).toBe(false);
    expect(appearance?.selected).toBe(false);
  });

  it("a selected revealed-archived revision shows its initial but keeps no fill or push state", () => {
    const node = revisionNode(cases.nodes.revealedArchivedRegular);
    const appearance = resolveNodeAppearance(node, {
      ...ctx,
      selectedRevisionId: node.id,
    });
    expect(appearance?.selected).toBe(true);
    expect(appearance?.text).toBe(ctx.revisionUserDataById[node.id].initial);
    expect(appearance?.innerColor).toBeUndefined();
    expect(appearance?.isPushed).toBeUndefined();
  });

  it("revisions of the viewed branch show their author initial and colour; a viewed revealed-archived branch keeps the archived look; a null viewed branch changes nothing", () => {
    const feature = revisionNode(cases.nodes.feature);
    const viewed = resolveNodeAppearance(feature, {
      ...ctx,
      viewedBranchId: feature.branchId,
    });
    expect(viewed?.text).toBe(ctx.revisionUserDataById[feature.id].initial);
    expect(viewed?.innerColor).toBe(ctx.revisionUserDataById[feature.id].color);

    const archived = revisionNode(cases.nodes.revealedArchivedRegular);
    const viewedArchived = resolveNodeAppearance(archived, {
      ...ctx,
      viewedBranchId: archived.branchId,
    });
    expect(viewedArchived?.text).toBeUndefined();
    expect(viewedArchived?.innerColor).toBeUndefined();

    for (const nodeId of Object.values(cases.nodes)) {
      expect(
        resolveNodeAppearance(revisionNode(nodeId), {
          ...ctx,
          viewedBranchId: null,
        }),
        nodeId
      ).toEqual(resolveNodeAppearance(revisionNode(nodeId), ctx));
    }
  });

  it("id membership uses a lookup record, not an array", () => {
    expectTypeOf<
      INodeAppearanceContext["revealedArchivedBranchIds"]
    >().toEqualTypeOf<Record<string, true>>();
    expectTypeOf<
      INodeAppearanceContext["otherUsersPersonalBranchIds"]
    >().toEqualTypeOf<Record<string, true>>();
  });
});
