// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import {
  loreBranchListEntry,
  archivedBranchInfoReceived,
  visibleArchivedBranchesReceived,
} from "../../state/slices/branchesSlice";
import { setFilter } from "../../state/slices/filtersSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import {
  loreUserInfoEntry,
  setCurrentUserId,
} from "../../state/slices/usersSlice";
import { rootReducer } from "../../state/store";
import { BranchCategory } from "../../types/types";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type {
  BranchLabelClickHandler,
  MenuRenderFunction,
  SwitchBranchRequestHandler,
} from "../../types/contextMenu";
import type {
  LoreAuthUserInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const branch = (
  overrides: Partial<LoreBranchListEntryEventData>
): LoreBranchListEntryEventData =>
  ({
    category: "",
    latest: "",
    stack: [],
    creator: "user-1",
    created: 1000,
    isCurrent: false,
    location: LoreBranchLocation.REMOTE,
    archived: false,
    ...overrides,
  }) as unknown as LoreBranchListEntryEventData;

const revision = (id: string, n: number, parent: string, branchId: string) => ({
  event: {
    revision: id,
    revisionNumber: n,
    parent: [parent, ""],
  } as unknown as LoreRevisionHistoryEntryEventData,
  metadata: {
    branch: branchId,
    timestamp: 1000 + n,
    "committed-by": "user-1",
  } as IRevisionMetadata,
  location: LoreBranchLocation.REMOTE,
});

const makeStore = () => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(
    setCurrentUserId({ id: "user-1" } as LoreAuthUserInfoEventData)
  );
  store.dispatch(
    setFilter({ showAllPersonalBranches: true, shownPersonalBranchOwners: [] })
  );
  store.dispatch(
    loreUserInfoEntry({ id: "user-1", name: "User One" } as Parameters<
      typeof loreUserInfoEntry
    >[0])
  );
  store.dispatch(
    loreBranchListEntry(
      branch({ id: "b1", name: "main", latest: "r2", isCurrent: true })
    )
  );
  store.dispatch(
    loreBranchListEntry(
      branch({
        id: "b3",
        name: "feature",
        latest: "r3",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1002,
      })
    )
  );
  store.dispatch(
    loreBranchListEntry(
      branch({
        id: "b4",
        name: "personal-other",
        category: BranchCategory.PERSONAL,
        creator: "user-2",
        latest: "p1",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1003,
      })
    )
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: [
        revision("r1", 1, "", "b1"),
        revision("r2", 2, "r1", "b1"),
        revision("r3", 3, "r1", "b3"),
        revision("p1", 4, "r1", "b4"),
        revision("a1", 5, "r1", "b5"),
      ],
    })
  );
  store.dispatch(
    archivedBranchInfoReceived(
      branch({
        id: "b2",
        name: "archived-feature",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1001,
        archived: true,
      })
    )
  );
  store.dispatch(
    archivedBranchInfoReceived(
      branch({
        id: "b5",
        name: "archived-personal-other",
        category: BranchCategory.PERSONAL,
        creator: "user-2",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1004,
        archived: true,
      })
    )
  );
  store.dispatch(visibleArchivedBranchesReceived({ branchIds: ["b2", "b5"] }));
  return store;
};

const renderGraph = ({
  onBranchLabelClick,
  onSwitchBranchRequest,
  onMenuTrigger,
}: {
  onBranchLabelClick?: BranchLabelClickHandler;
  onSwitchBranchRequest?: SwitchBranchRequestHandler;
  onMenuTrigger?: MenuRenderFunction;
}) =>
  render(
    <Provider store={makeStore()}>
      <BranchStateControllerContext.Provider
        value={createBranchStateController()}
      >
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={{ x: 400, y: 300, scale: 1 }}
              fitNodesInViewport={vi.fn()}
              setGraphBounds={vi.fn()}
              onMenuTrigger={onMenuTrigger}
              onMenuStateChange={vi.fn()}
              onSwitchBranchRequest={onSwitchBranchRequest}
              onBranchLabelClick={onBranchLabelClick}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );

const laneHits = (container: HTMLElement, branchId: string) => {
  const hits = Array.from(
    container.querySelectorAll(`[data-branch-id="${branchId}"] .edge-hit`)
  );
  if (hits.length === 0) throw new Error(`lane for ${branchId} not found`);
  return hits as SVGElement[];
};

const pulsingBranches = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-pulse]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

describe("RevisionsGraphConnected lane click", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("a left-click on a lane views its branch like a label click: reports it and pulses it", () => {
    const onBranchLabelClick = vi.fn();
    const { container } = renderGraph({ onBranchLabelClick });

    fireEvent.click(laneHits(container, "b3")[0], { button: 0 });

    expect(onBranchLabelClick).toHaveBeenCalledTimes(1);
    expect(onBranchLabelClick).toHaveBeenCalledWith("b3");
    expect(pulsingBranches(container)).toEqual(["b3"]);
  });

  it("a non-primary click on a lane does nothing", () => {
    const onBranchLabelClick = vi.fn();
    const { container } = renderGraph({ onBranchLabelClick });

    fireEvent.click(laneHits(container, "b3")[0], { button: 1 });

    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(pulsingBranches(container)).toEqual([]);
  });

  it("a double-click on a lane requests a switch to its branch", () => {
    const onSwitchBranchRequest = vi.fn();
    const { container } = renderGraph({ onSwitchBranchRequest });

    fireEvent.doubleClick(laneHits(container, "b3")[0], { button: 0 });

    expect(onSwitchBranchRequest).toHaveBeenCalledTimes(1);
    expect(onSwitchBranchRequest).toHaveBeenCalledWith("b3");
  });

  it("a double-click on the current branch's lane does not request a switch", () => {
    const onSwitchBranchRequest = vi.fn();
    const { container } = renderGraph({ onSwitchBranchRequest });

    fireEvent.doubleClick(laneHits(container, "b1")[0], { button: 0 });

    expect(onSwitchBranchRequest).not.toHaveBeenCalled();
  });

  it("a lane shows a pointer cursor when the host can act on a click", () => {
    const { container } = renderGraph({ onBranchLabelClick: vi.fn() });

    expect(laneHits(container, "b3")[0].style.cursor).toBe("pointer");
  });

  it("another user's personal lane ignores clicks and has no pointer cursor", () => {
    const onBranchLabelClick = vi.fn();
    const onSwitchBranchRequest = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick,
      onSwitchBranchRequest,
    });
    const [hit] = laneHits(container, "b4");

    fireEvent.click(hit, { button: 0 });
    fireEvent.doubleClick(hit, { button: 0 });

    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(onSwitchBranchRequest).not.toHaveBeenCalled();
    expect(pulsingBranches(container)).toEqual([]);
    expect(hit.style.cursor).toBe("");
  });

  it("another user's revealed archived personal lane cannot request a switch or be viewed", () => {
    const onBranchLabelClick = vi.fn();
    const onSwitchBranchRequest = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick,
      onSwitchBranchRequest,
    });
    const [hit] = laneHits(container, "b5");

    fireEvent.click(hit, { button: 0 });
    fireEvent.doubleClick(hit, { button: 0 });

    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(onSwitchBranchRequest).not.toHaveBeenCalled();
    expect(pulsingBranches(container)).toEqual([]);
  });

  it("with no host callbacks and no menu, a lane has no click behaviour", () => {
    const { container } = renderGraph({});
    const [hit] = laneHits(container, "b3");

    fireEvent.click(hit, { button: 0 });
    fireEvent.doubleClick(hit, { button: 0 });

    expect(pulsingBranches(container)).toEqual([]);
    expect(hit.style.cursor).toBe("");
  });

  it("a right-click on a lane still opens the branch menu and does not view the branch", () => {
    const onMenuTrigger = vi.fn(() => null);
    const onBranchLabelClick = vi.fn();
    const { container } = renderGraph({ onMenuTrigger, onBranchLabelClick });

    fireEvent.contextMenu(laneHits(container, "b3")[0]);

    expect(onMenuTrigger).toHaveBeenCalledTimes(1);
    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(pulsingBranches(container)).toEqual([]);
  });
});

const hoveredBranches = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-hovered]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

const hoveredGroupCount = (container: HTMLElement) =>
  container.querySelectorAll("[data-hovered]").length;

describe("RevisionsGraphConnected branch hover", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("the pointer over a lane marks that branch's groups in every layer, and only that branch", () => {
    const { container } = renderGraph({});

    fireEvent.pointerOver(laneHits(container, "b3")[0]);

    expect(hoveredBranches(container)).toEqual(["b3"]);
    expect(hoveredGroupCount(container)).toBe(
      container.querySelectorAll('[data-branch-id="b3"]').length
    );
    expect(hoveredGroupCount(container)).toBeGreaterThan(1);
  });

  it("the pointer over a revision node or a label marks the node's or label's branch", () => {
    const { container } = renderGraph({});
    const node = container.querySelector('[data-branch-id="b3"] .node');
    const label = container.querySelector('[data-branch-id="b1"] .label');
    if (!node || !label) throw new Error("node or label not rendered");

    fireEvent.pointerOver(node);
    expect(hoveredBranches(container)).toEqual(["b3"]);

    fireEvent.pointerOver(label);
    expect(hoveredBranches(container)).toEqual(["b1"]);
  });

  it("the mark is removed when the pointer leaves the graph and when a button goes down", () => {
    const { container } = renderGraph({});
    const [hit] = laneHits(container, "b3");
    const root = hit.closest("[data-branch-id]")?.parentElement?.parentElement;
    if (!root) throw new Error("graph root not found");

    fireEvent.pointerOver(hit);
    fireEvent.pointerLeave(root);
    expect(hoveredBranches(container)).toEqual([]);

    fireEvent.pointerOver(hit);
    fireEvent.pointerDown(hit);
    expect(hoveredBranches(container)).toEqual([]);
  });

  it("another user's personal branch, listed or revealed archived, is never marked and clears the previous mark", () => {
    const { container } = renderGraph({});

    fireEvent.pointerOver(laneHits(container, "b3")[0]);
    fireEvent.pointerOver(laneHits(container, "b4")[0]);
    expect(hoveredBranches(container)).toEqual([]);

    fireEvent.pointerOver(laneHits(container, "b5")[0]);
    expect(hoveredBranches(container)).toEqual([]);
  });

  it("nothing is marked while a mouse button is held, so a pan does not light up the lanes it crosses", () => {
    const { container } = renderGraph({});

    fireEvent.pointerOver(laneHits(container, "b3")[0], { buttons: 2 });

    expect(hoveredBranches(container)).toEqual([]);
  });
});
