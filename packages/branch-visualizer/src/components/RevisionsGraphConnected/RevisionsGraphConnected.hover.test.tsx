// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { setFilter } from "../../state/slices/filtersSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import {
  loreUserInfoEntry,
  setCurrentUserId,
} from "../../state/slices/usersSlice";
import { rootReducer } from "../../state/store";
import { ClickContextType } from "../../types/contextMenu";
import { BranchCategory } from "../../types/types";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { ClickContext } from "../../types/contextMenu";
import type {
  LoreAuthUserInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const branch = (
  id: string,
  name: string,
  stack: unknown[],
  overrides: { category?: string; creator?: string } = {}
) =>
  ({
    id,
    name,
    category: "",
    latest: "",
    stack,
    creator: "user-1",
    created: id === "b1" ? 1000 : 1500,
    isCurrent: id === "b1",
    location: LoreBranchLocation.REMOTE,
    archived: false,
    ...overrides,
  }) as unknown as LoreBranchListEntryEventData;

const revisions = (
  branchId: string,
  ids: string[],
  firstParent: string,
  numberOffset: number,
  timeOffset: number
) =>
  ids.map((revision, index) => ({
    event: {
      revision,
      revisionNumber: numberOffset + index + 1,
      parent: [index === 0 ? firstParent : ids[index - 1], ""],
    } as unknown as LoreRevisionHistoryEntryEventData,
    metadata: {
      branch: branchId,
      timestamp: timeOffset + index,
      "committed-by": "user-1",
    } as IRevisionMetadata,
    location: LoreBranchLocation.REMOTE,
  }));

const makeStore = () => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(loreBranchListEntry(branch("b1", "main", [])));
  store.dispatch(
    loreBranchListEntry(branch("b2", "feature", [{ revision: "r1" }]))
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: [
        ...revisions("b1", ["r1", "r2"], "", 0, 1000),
        ...revisions("b2", ["f1"], "r1", 0, 1100),
      ],
    })
  );
  return store;
};

const setup = (seed?: (store: ReturnType<typeof makeStore>) => void) => {
  const store = makeStore();
  seed?.(store);
  const onMenuTrigger = vi.fn((_context: ClickContext) => <div />);
  const onMenuStateChange = vi.fn();
  const tree = (menuOpen?: boolean, viewportX = 400) => (
    <Provider store={store}>
      <BranchStateControllerContext.Provider
        value={createBranchStateController()}
      >
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={{ x: viewportX, y: 300, scale: 1 }}
              fitNodesInViewport={vi.fn()}
              setGraphBounds={vi.fn()}
              onMenuTrigger={onMenuTrigger}
              onMenuStateChange={onMenuStateChange}
              menuOpen={menuOpen}
              nodeMenuTrigger="hover"
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );
  const view = render(tree());
  const node = view.container.querySelectorAll(".node-interactive")[0];
  return { store, onMenuTrigger, onMenuStateChange, node, tree, ...view };
};

describe("RevisionsGraphConnected hover preview", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the node preview only after the 500 ms hover delay, anchored to the node's rect", () => {
    const { node, onMenuTrigger, onMenuStateChange } = setup();
    const rect = { left: 100, top: 50, width: 20, height: 20 };
    Object.defineProperty(node, "getBoundingClientRect", {
      value: () => ({ ...rect, right: 120, bottom: 70 }),
    });

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(499));
    expect(onMenuTrigger).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(onMenuTrigger).toHaveBeenCalledTimes(1);
    expect(onMenuTrigger.mock.calls[0][0]).toMatchObject({
      type: ClickContextType.NODE,
    });
    expect(onMenuStateChange).toHaveBeenCalledTimes(1);
    expect(onMenuStateChange.mock.calls[0][0]).toMatchObject({
      clientX: 110,
      clientY: 50,
      anchorRect: rect,
    });
    expect(onMenuStateChange.mock.calls[0][0].context.type).toBe(
      ClickContextType.NODE
    );
  });

  it("never opens a preview for another user's personal branch", () => {
    const { container, onMenuTrigger } = setup((store) => {
      store.dispatch(
        setCurrentUserId({ id: "user-1" } as LoreAuthUserInfoEventData)
      );
      store.dispatch(
        loreUserInfoEntry({ id: "user-1", name: "User One" } as Parameters<
          typeof loreUserInfoEntry
        >[0])
      );
      store.dispatch(
        setFilter({
          showAllPersonalBranches: true,
          shownPersonalBranchOwners: [],
        })
      );
      store.dispatch(
        loreBranchListEntry(
          branch("b3", "personal-other", [{ revision: "r1", branch: "b1" }], {
            category: BranchCategory.PERSONAL,
            creator: "user-2",
          })
        )
      );
      store.dispatch(
        loreRevisionHistoryBatch({
          entries: revisions("b3", ["p1"], "r1", 0, 1200),
        })
      );
    });
    const nodes = Array.from(container.querySelectorAll(".node-shape")).map(
      (shape) => shape.closest(".pos") as Element
    );
    expect(new Set(nodes).size).toBe(4);
    expect(container.querySelectorAll(".node-interactive").length).toBe(3);

    nodes.forEach((node) => {
      fireEvent.mouseEnter(node);
      act(() => vi.advanceTimersByTime(500));
      fireEvent.mouseLeave(node);
    });

    const previewed = onMenuTrigger.mock.calls.map(
      (call) =>
        (call[0] as { revision: { revision: string } }).revision.revision
    );
    expect(previewed.sort()).toEqual(["f1", "r1", "r2"]);
  });

  it("leaving before the delay cancels the preview", () => {
    const { node, onMenuTrigger } = setup();

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(200));
    fireEvent.mouseLeave(node);
    act(() => vi.advanceTimersByTime(1000));

    expect(onMenuTrigger).not.toHaveBeenCalled();
  });

  it("leaving after the preview opened closes it", () => {
    const { node, onMenuStateChange } = setup();

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.mouseLeave(node);

    expect(onMenuStateChange).toHaveBeenLastCalledWith(null);
  });

  it("hovering does not select the revision", () => {
    const { node, store } = setup();

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(500));

    expect(store.getState().revisionsSlice.selectedRevisionId).toBeFalsy();
  });

  it("left-clicking a node selects it without opening a menu", () => {
    const { node, store, onMenuTrigger, onMenuStateChange } = setup();

    fireEvent.click(node, { button: 0 });
    act(() => vi.advanceTimersByTime(0));

    expect(store.getState().revisionsSlice.selectedRevisionId).toBe("r1");
    expect(onMenuTrigger).not.toHaveBeenCalled();
    expect(onMenuStateChange).not.toHaveBeenCalled();
  });

  it("a right-click edge menu that replaced the preview survives leaving the node", () => {
    const { node, container, onMenuStateChange } = setup();

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(500));
    const edgeHit = container.querySelector(".edge-hit");
    expect(edgeHit).toBeTruthy();
    fireEvent.contextMenu(edgeHit as Element);
    const callsBeforeLeave = onMenuStateChange.mock.calls.length;
    fireEvent.mouseLeave(node);

    expect(onMenuStateChange.mock.calls.length).toBe(callsBeforeLeave);
    expect(onMenuStateChange.mock.calls.at(-1)?.[0]).not.toBeNull();
  });

  it("every edge renders a hit path whatever its tooltip or menu, and the graph root carries --zoom equal to the viewport scale", () => {
    const { container } = setup();

    const edges = container.querySelectorAll(".edge");
    expect(edges.length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".edge-hit")).toHaveLength(edges.length);
    const root = container.querySelector("svg > g") as SVGGElement;
    expect(root.style.getPropertyValue("--zoom")).toBe("1");
  });

  it("hover does not replace an open menu, and works again once it closes", () => {
    const { node, onMenuTrigger, rerender, tree } = setup();
    rerender(tree(true));

    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(500));
    expect(onMenuTrigger).not.toHaveBeenCalled();
    fireEvent.mouseLeave(node);

    rerender(tree(false));
    fireEvent.mouseEnter(node);
    act(() => vi.advanceTimersByTime(500));
    expect(onMenuTrigger).toHaveBeenCalledTimes(1);
  });

  it("moving straight from one node to another opens the second preview", () => {
    const { container, onMenuTrigger, rerender, tree } = setup();
    const [nodeA, nodeB] = container.querySelectorAll(".node-interactive");

    fireEvent.mouseEnter(nodeA);
    act(() => vi.advanceTimersByTime(500));
    rerender(tree(true));
    fireEvent.mouseLeave(nodeA);
    fireEvent.mouseEnter(nodeB);
    act(() => vi.advanceTimersByTime(500));

    expect(onMenuTrigger).toHaveBeenCalledTimes(2);
    expect(onMenuTrigger.mock.calls[1][0]).toMatchObject({
      revision: { revision: "r2" },
    });
  });

  it("a node culled during the hover delay does not open a preview", () => {
    const { node, onMenuTrigger, rerender, tree } = setup();

    fireEvent.mouseEnter(node);
    rerender(tree(false, 100000));
    act(() => vi.advanceTimersByTime(500));

    expect(onMenuTrigger).not.toHaveBeenCalled();
  });
});
