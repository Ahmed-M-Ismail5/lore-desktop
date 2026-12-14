// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEnd } from "../../state/actions/branchList";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { setFilter } from "../../state/slices/filtersSlice";
import {
  loreRevisionHistoryBatch,
  pulseBranch,
  focusRequested,
  revisionsForBranchLoaded,
  setSelectedRevision,
} from "../../state/slices/revisionsSlice";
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
  LoreAuthUserInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const makeStore = () => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(
    loreBranchListEntry({
      id: "b1",
      name: "main",
      category: "",
      latest: "r2",
      stack: [],
      creator: "user-1",
      created: 1000,
      isCurrent: true,
      location: LoreBranchLocation.REMOTE,
      archived: false,
    } as unknown as LoreBranchListEntryEventData)
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: ["r1", "r2"].map((revision, index) => ({
        event: {
          revision,
          revisionNumber: index + 1,
          parent: [index === 0 ? "" : "r1", ""],
        } as unknown as LoreRevisionHistoryEntryEventData,
        metadata: {
          branch: "b1",
          timestamp: 1000 + index,
          "committed-by": "user-1",
        } as IRevisionMetadata,
        location: LoreBranchLocation.REMOTE,
      })),
    })
  );
  return store;
};

const renderGraph = (
  store: ReturnType<typeof makeStore>,
  controller = createBranchStateController(),
  fitNodesInViewport: (...args: unknown[]) => void | Promise<void> = vi.fn(),
  onRevisionSelected = vi.fn(),
  onMenuTrigger: (() => null) | undefined = () => null,
  viewport = { x: 400, y: 300, scale: 1 }
) =>
  render(
    <Provider store={store}>
      <BranchStateControllerContext.Provider value={controller}>
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={viewport}
              fitNodesInViewport={fitNodesInViewport}
              setGraphBounds={vi.fn()}
              onMenuTrigger={onMenuTrigger}
              onRevisionSelected={onRevisionSelected}
              onMenuStateChange={vi.fn()}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );

describe("RevisionsGraphConnected node selection", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("left-clicking a revision node selects it in the store and marks it as selected in the DOM", () => {
    const store = makeStore();
    const { container } = renderGraph(store);
    const nodes = container.querySelectorAll(".node-interactive");
    expect(nodes.length).toBe(2);

    fireEvent.click(nodes[1], { button: 0 });

    expect(store.getState().revisionsSlice.selectedRevisionId).toBe("r2");
    expect(container.querySelectorAll("[data-selected-node]").length).toBe(1);
  });

  it("a right-click on a node does not change the selection", () => {
    const store = makeStore();
    store.dispatch(setSelectedRevision("r1"));
    const { container } = renderGraph(store);

    fireEvent.click(container.querySelectorAll(".node-interactive")[1], {
      button: 2,
    });

    expect(store.getState().revisionsSlice.selectedRevisionId).toBe("r1");
  });

  it("a node click reports the branch and revision to the host once, a right-click reports nothing", () => {
    const store = makeStore();
    const onRevisionSelected = vi.fn();
    const { container } = renderGraph(
      store,
      undefined,
      undefined,
      onRevisionSelected
    );
    const nodes = container.querySelectorAll(".node-interactive");

    fireEvent.click(nodes[1], { button: 0 });
    fireEvent.click(nodes[0], { button: 2 });

    expect(onRevisionSelected).toHaveBeenCalledTimes(1);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b1",
      revisionId: "r2",
    });
    expect(store.getState().revisionsSlice.selectedBranchId).toBe("b1");
  });

  it("a host without a menu renderer still gets clickable nodes and the selection report", () => {
    const store = makeStore();
    const onRevisionSelected = vi.fn();
    const { container } = renderGraph(
      store,
      undefined,
      undefined,
      onRevisionSelected,
      undefined
    );
    const nodes = container.querySelectorAll(".node-interactive");
    expect(nodes.length).toBe(2);

    fireEvent.click(nodes[1], { button: 0 });

    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b1",
      revisionId: "r2",
    });
    expect(store.getState().revisionsSlice.selectedRevisionId).toBe("r2");
  });

  it("a personal branch reports nothing while the current user is unknown and reports once the user turns out to own it", () => {
    const store = makeStore();
    store.dispatch(
      setFilter({
        showAllPersonalBranches: true,
        shownPersonalBranchOwners: [],
      })
    );
    store.dispatch(
      loreBranchListEntry({
        id: "b2",
        name: "personal",
        category: BranchCategory.PERSONAL,
        latest: "p1",
        stack: [{ revision: "r1", branch: "b1" }],
        creator: "user-1",
        created: 1500,
        isCurrent: false,
        location: LoreBranchLocation.REMOTE,
        archived: false,
      } as unknown as LoreBranchListEntryEventData)
    );
    store.dispatch(
      loreRevisionHistoryBatch({
        entries: [
          {
            event: {
              revision: "p1",
              revisionNumber: 1,
              parent: ["r1", ""],
            } as unknown as LoreRevisionHistoryEntryEventData,
            metadata: {
              branch: "b2",
              timestamp: 1200,
              "committed-by": "user-1",
            } as IRevisionMetadata,
            location: LoreBranchLocation.REMOTE,
          },
        ],
      })
    );
    const onRevisionSelected = vi.fn();
    const { container } = renderGraph(
      store,
      undefined,
      undefined,
      onRevisionSelected
    );
    const clickEveryNode = () => {
      for (const node of container.querySelectorAll(".node-interactive")) {
        fireEvent.click(node, { button: 0 });
      }
    };

    clickEveryNode();

    expect(container.querySelectorAll(".node-interactive").length).toBe(3);
    expect(onRevisionSelected).toHaveBeenCalledTimes(2);
    expect(onRevisionSelected).not.toHaveBeenCalledWith(
      expect.objectContaining({ branchId: "b2" })
    );

    act(() => {
      store.dispatch(
        loreUserInfoEntry({ id: "user-1", name: "Me", isUnresolved: false })
      );
      store.dispatch(
        setCurrentUserId({ id: "user-1" } as LoreAuthUserInfoEventData)
      );
    });
    clickEveryNode();

    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b2",
      revisionId: "p1",
    });
  });

  it("a branch label click reports the branch with a null revision, clears the node ring and keeps the branch selected", () => {
    const store = makeStore();
    store.dispatch(setSelectedRevision("r1"));
    const onRevisionSelected = vi.fn();
    const { container } = renderGraph(
      store,
      undefined,
      undefined,
      onRevisionSelected
    );
    expect(container.querySelectorAll("[data-selected-node]").length).toBe(1);

    fireEvent.click(
      container.querySelector("[data-branch-name] rect") as Element,
      { button: 0 }
    );

    expect(onRevisionSelected).toHaveBeenCalledTimes(1);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b1",
      revisionId: null,
    });
    expect(store.getState().revisionsSlice.selectedRevisionId).toBeNull();
    expect(store.getState().revisionsSlice.selectedBranchId).toBe("b1");
    expect(container.querySelectorAll("[data-selected-node]").length).toBe(0);
  });
});

describe("RevisionsGraphConnected branch pulse", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("a pulseBranch request marks the branch groups and is consumed, so remounting against the same store does not pulse again", () => {
    const store = makeStore();
    const controller = createBranchStateController();
    const pulse = vi.spyOn(controller, "pulse");
    const first = renderGraph(store, controller);

    act(() => {
      store.dispatch(pulseBranch("b1"));
    });

    expect(pulse).toHaveBeenCalledTimes(1);
    expect(pulse).toHaveBeenCalledWith("b1");
    expect(
      first.container.querySelectorAll("[data-pulse]").length
    ).toBeGreaterThan(0);
    expect(store.getState().revisionsSlice.branchPulse).toBeNull();

    first.unmount();
    renderGraph(store, controller);
    expect(pulse).toHaveBeenCalledTimes(1);
  });

  it("a pulse requested while a focus pan is in flight runs when the pan settles, and the request is consumed at once", async () => {
    const store = makeStore();
    const controller = createBranchStateController();
    const pulse = vi.spyOn(controller, "pulse");
    let settlePan: () => void = () => {};
    const fitNodesInViewport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settlePan = resolve;
        })
    );
    store.dispatch(
      revisionsForBranchLoaded({
        location: LoreBranchLocation.REMOTE,
        branchId: "b1",
      })
    );
    for (const location of [
      LoreBranchLocation.LOCAL,
      LoreBranchLocation.REMOTE,
    ]) {
      store.dispatch(loreBranchListEnd({ location } as never));
    }
    renderGraph(store, controller, fitNodesInViewport, undefined, undefined, {
      x: -100000,
      y: 300,
      scale: 1,
    });

    act(() => {
      store.dispatch(focusRequested({ revisionId: "r2", branchId: "b1" }));
      store.dispatch(pulseBranch("b1"));
    });

    expect(fitNodesInViewport).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "r2" }),
      { animate: true, resetScale: true }
    );
    expect(pulse).not.toHaveBeenCalled();
    expect(store.getState().revisionsSlice.branchPulse).toBeNull();

    await act(async () => {
      settlePan();
    });

    expect(pulse).toHaveBeenCalledTimes(1);
    expect(pulse).toHaveBeenCalledWith("b1");
  });
});
