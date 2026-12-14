// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { expectTypeOf } from "vitest";

import { GraphNodeType } from "../../../types/types";
import { GRAPH_WHITE } from "../constants";
import { TEXT_ON_PERSONAL_BRANCH_HEX } from "../getColorFromString";
import { buildAppearanceFixture } from "./appearanceFixture";
import { resolveLabelAppearance } from "./labelAppearance";

import type {
  ILabelAppearance,
  ILabelAppearanceContext,
} from "./labelAppearance";

describe("resolveLabelAppearance", () => {
  const {
    layout,
    labels,
    ctx,
    ctxSyncedBranch,
    ctxSyncedRoot,
    cases,
    expected,
  } = buildAppearanceFixture();

  const floating = (labelKey: string, context = ctx) => {
    const label = labels.find(
      (candidate) =>
        `${candidate.branchId}:${candidate.leftNodeId}` === labelKey
    );
    if (!label) throw new Error(`no floating label ${labelKey}`);
    return resolveLabelAppearance(label, context);
  };

  const project = (appearance: ILabelAppearance | null) =>
    appearance && {
      displayedName: appearance.displayedName,
      color: appearance.color,
      contrastText: appearance.contrastText,
      isRevealedArchived: appearance.isRevealedArchived,
      showSyncedCheck: appearance.showSyncedCheck,
    };

  const permanent = (nodeId: string, context = ctx) => {
    const node = layout.nodes[nodeId];
    if (node.type !== GraphNodeType.BRANCH_LABEL) {
      throw new Error(`${nodeId} is not a label node`);
    }
    return resolveLabelAppearance(node, context);
  };

  it("floating and permanent revealed-archive labels are both localised; personal-other's floating label carries the pending-creator ellipsis and feature-t's labels show its name; revealed-archived personal label has no contrast text", () => {
    expect(floating(cases.labels.revealedArchivedRegular)?.displayedName).toBe(
      "archived_old-archived"
    );
    expect(permanent(cases.permanentLabelArchived)?.displayedName).toBe(
      "archived_old-archived"
    );
    expect(floating(cases.labels.otherPersonal)?.displayedName).toBe("…");
    expect(permanent(cases.permanentLabelPendingCreator)?.displayedName).toBe(
      "…"
    );
    expect(floating(cases.labels.featureT)?.displayedName).toBe("feature-t");
    expect(permanent(cases.permanentLabel)?.displayedName).toBe("feature-t");
    expect(floating(cases.labels.revealedArchivedPersonal)?.contrastText).toBe(
      false
    );
    expect(floating(cases.labels.myPersonal)?.contrastText).toBe(true);

    for (const labelKey of Object.values(cases.labels)) {
      expect(project(floating(labelKey)), labelKey).toEqual(
        expected.labels[labelKey]
      );
    }
    for (const nodeId of [
      cases.permanentLabel,
      cases.permanentLabelArchived,
      cases.permanentLabelPendingCreator,
    ]) {
      expect(project(permanent(nodeId)), nodeId).toEqual(
        expected.labels[nodeId]
      );
    }
  });

  it("returns null when the label's branch has no colour entry", () => {
    const withoutFeature = {
      ...ctx,
      branchesWithColorById: Object.fromEntries(
        Object.entries(ctx.branchesWithColorById).filter(
          ([branchId]) => branchId !== "feature-t"
        )
      ),
    };
    expect(
      resolveLabelAppearance(
        { branchId: "feature-t", branchName: "feature-t" },
        withoutFeature
      )
    ).toBeNull();
  });

  it("vars equal today's tag fill and text fill for every fixture label; attrs carry personal, revealed-archived and interactive; only another user's personal label is not interactive", () => {
    for (const labelKey of Object.values(cases.labels)) {
      const want = expected.labels[labelKey];
      const appearance = floating(labelKey);
      expect(appearance?.vars["--label-fill"], labelKey).toBe(want.color);
      expect(appearance?.vars["--label-text"], labelKey).toBe(
        want.contrastText ? TEXT_ON_PERSONAL_BRANCH_HEX : GRAPH_WHITE
      );
    }
    const attrKeys = (labelKey: string) =>
      Object.keys(floating(labelKey)?.attrs ?? {}).sort();
    expect(attrKeys(cases.labels.main)).toEqual(["data-interactive"]);
    expect(attrKeys(cases.labels.featureT)).toEqual(["data-interactive"]);
    expect(attrKeys(cases.labels.myPersonal)).toEqual([
      "data-interactive",
      "data-personal",
    ]);
    expect(attrKeys(cases.labels.otherPersonal)).toEqual(["data-personal"]);
    expect(attrKeys(cases.labels.revealedArchivedPersonal)).toEqual([
      "data-personal",
      "data-revealed-archived",
    ]);
    expect(attrKeys(cases.labels.revealedArchivedRegular)).toEqual([
      "data-interactive",
      "data-revealed-archived",
    ]);
    expect(Object.keys(permanent(cases.permanentLabel)?.attrs ?? {})).toEqual([
      "data-interactive",
    ]);
    expect(permanent(cases.permanentLabelPendingCreator)?.interactive).toBe(
      false
    );
  });

  it("labels stay interactive with only the switch callback, and lose interactivity when neither menu nor switch is wired", () => {
    const switchOnly = { ...ctx, menuEnabled: false };
    const neither = { ...ctx, menuEnabled: false, switchEnabled: false };
    expect(floating(cases.labels.featureT, switchOnly)?.interactive).toBe(true);
    expect(floating(cases.labels.featureT, neither)?.interactive).toBe(false);
    expect(floating(cases.labels.otherPersonal, switchOnly)?.interactive).toBe(
      false
    );
    expect(permanent(cases.permanentLabel, neither)?.attrs).toEqual({});
  });

  it("both label kinds stay interactive, so they show the pointer, with only the label-click callback", () => {
    const selectOnly = {
      ...ctx,
      menuEnabled: false,
      switchEnabled: false,
      selectEnabled: true,
    };
    expect(floating(cases.labels.featureT, selectOnly)?.attrs).toEqual({
      "data-interactive": "",
    });
    expect(permanent(cases.permanentLabel, selectOnly)?.attrs).toEqual({
      "data-interactive": "",
    });
    expect(floating(cases.labels.otherPersonal, selectOnly)?.interactive).toBe(
      false
    );
  });

  it("synced check lands on every label of the synced branch, permanent and floating, and on no other branch", () => {
    for (const labelKey of Object.values(cases.labels)) {
      expect(
        floating(labelKey, ctxSyncedBranch)?.showSyncedCheck,
        labelKey
      ).toBe(expected.syncedCheckBranch.floating[labelKey]);
    }
    for (const nodeId of [
      cases.permanentLabel,
      cases.permanentLabelArchived,
      cases.permanentLabelPendingCreator,
    ]) {
      expect(permanent(nodeId, ctxSyncedBranch)?.showSyncedCheck, nodeId).toBe(
        expected.syncedCheckBranch.permanent[nodeId]
      );
    }
  });

  it("every label of the viewed branch carries the eye, other branches' labels do not, and the synced branch keeps the check alone", () => {
    const viewed = { ...ctx, viewedBranchId: "feature-t" };
    expect(permanent(cases.permanentLabel, viewed)).toMatchObject({
      showViewedEye: true,
      showSyncedCheck: false,
      attrs: { "data-viewed": "" },
    });
    for (const labelKey of Object.values(cases.labels)) {
      expect(floating(labelKey, viewed)?.showViewedEye, labelKey).toBe(
        labelKey.startsWith("feature-t:")
      );
    }
    expect(permanent(cases.permanentLabel)?.showViewedEye).toBe(false);

    const viewedAndSynced = { ...ctxSyncedBranch, viewedBranchId: "feature-t" };
    expect(permanent(cases.permanentLabel, viewedAndSynced)).toMatchObject({
      showViewedEye: false,
      showSyncedCheck: true,
    });
    expect(
      permanent(cases.permanentLabel, viewedAndSynced)?.attrs
    ).not.toHaveProperty("data-viewed");
    for (const labelKey of Object.values(cases.labels)) {
      expect(floating(labelKey, viewedAndSynced)?.showViewedEye, labelKey).toBe(
        false
      );
    }
  });

  it("a synced root branch, which has no permanent label, gets the check on its floating labels only", () => {
    for (const labelKey of Object.values(cases.labels)) {
      expect(floating(labelKey, ctxSyncedRoot)?.showSyncedCheck, labelKey).toBe(
        labelKey === cases.labels.main
      );
    }
    for (const nodeId of [
      cases.permanentLabel,
      cases.permanentLabelArchived,
      cases.permanentLabelPendingCreator,
    ]) {
      expect(permanent(nodeId, ctxSyncedRoot)?.showSyncedCheck, nodeId).toBe(
        false
      );
    }
  });

  it("showSyncedCheck is false everywhere when no branch is synced, and data-synced is emitted only on the checked labels", () => {
    for (const labelKey of Object.values(cases.labels)) {
      expect(floating(labelKey)?.showSyncedCheck, labelKey).toBe(false);
      expect(
        "data-synced" in (floating(labelKey, ctxSyncedBranch)?.attrs ?? {}),
        labelKey
      ).toBe(labelKey === cases.labels.featureT);
    }
    expect(permanent(cases.permanentLabel)?.attrs).not.toHaveProperty(
      "data-synced"
    );
    expect(
      permanent(cases.permanentLabel, ctxSyncedBranch)?.attrs
    ).toHaveProperty("data-synced");
  });

  it("id membership uses a lookup record, not an array", () => {
    expectTypeOf<
      ILabelAppearanceContext["revealedArchivedBranchIds"]
    >().toEqualTypeOf<Record<string, true>>();
  });
});
