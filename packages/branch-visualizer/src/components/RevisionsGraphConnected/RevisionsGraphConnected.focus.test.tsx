// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEnd } from "../../state/actions/branchList";
import { createIPCMiddleware } from "../../state/middlewares/ipcMiddleware";
import {
  loreBranchInfo,
  loreBranchListEntry,
} from "../../state/slices/branchesSlice";
import {
  clearSelectedRevision,
  focusRequested,
  pulseBranch,
  loreRevisionHistoryBatch,
  revisionsForBranchLoaded,
  setSelection,
} from "../../state/slices/revisionsSlice";
import { setCurrentUserId } from "../../state/slices/usersSlice";
import { rootReducer } from "../../state/store";
import { PlatformEventTag } from "../../types/platformEvents";
import { BranchCategory } from "../../types/types";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IpcCallbackPayload } from "../../types/types";
import type {
  LoreAuthUserInfoEventData,
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const IN_VIEW = { x: 200, y: 300, scale: 1 };
const OUT_OF_VIEW = { x: -100000, y: 300, scale: 1 };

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

const makeStore = ({ loaded = true }: { loaded?: boolean } = {}) => {
  let emit: (payload: IpcCallbackPayload) => void = () => {};
  const ipcProvider = {
    send: vi.fn(),
    on: (cb: (payload: IpcCallbackPayload) => void) => {
      emit = cb;
    },
  };
  const store = configureStore({
    reducer: rootReducer,
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: false,
        thunk: { extraArgument: { ipcProvider } },
      }).concat(createIPCMiddleware(ipcProvider)),
  });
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
    loreRevisionHistoryBatch({
      entries: [
        revision("r1", 1, "", "b1"),
        revision("r2", 2, "r1", "b1"),
        revision("r3", 3, "r1", "b3"),
      ],
    })
  );
  const markLoaded = () => {
    for (const branchId of ["b1", "b3"]) {
      store.dispatch(
        revisionsForBranchLoaded({
          location: LoreBranchLocation.REMOTE,
          branchId,
        })
      );
    }
    for (const location of [
      LoreBranchLocation.LOCAL,
      LoreBranchLocation.REMOTE,
    ]) {
      store.dispatch(loreBranchListEnd({ location } as never));
    }
  };
  if (loaded) markLoaded();
  const focusEvent = (branchId: string, revisionId: string) =>
    act(() => {
      emit({
        commandId: "focus",
        commandName: "platform:event",
        event: JSON.stringify({
          tagName: PlatformEventTag.FOCUS_REVISION,
          data: { branchId, revisionId },
        }),
      });
    });
  return { store, markLoaded, focusEvent };
};

type Store = ReturnType<typeof makeStore>["store"];

const deferredPans = () => {
  const settles: Array<(completed?: boolean) => void> = [];
  const fit = vi.fn(
    (_node?: { id: string } | null) =>
      new Promise<boolean | void>((resolve) => {
        settles.push(resolve);
      })
  );
  return { fit, settles };
};

const renderGraph = ({
  store,
  fitNodesInViewport = vi.fn(),
  viewport = IN_VIEW,
  controller = createBranchStateController(),
  onRevisionSelected = vi.fn(),
}: {
  store: Store;
  fitNodesInViewport?: ReturnType<typeof vi.fn>;
  viewport?: { x: number; y: number; scale: number };
  controller?: ReturnType<typeof createBranchStateController>;
  onRevisionSelected?: ReturnType<typeof vi.fn>;
}) => {
  const tree = (viewportProp: typeof viewport) => (
    <Provider store={store}>
      <BranchStateControllerContext.Provider value={controller}>
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={viewportProp}
              fitNodesInViewport={fitNodesInViewport}
              setGraphBounds={vi.fn()}
              onMenuTrigger={() => null}
              onMenuStateChange={vi.fn()}
              onRevisionSelected={onRevisionSelected}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );
  const result = render(tree(viewport));
  return {
    ...result,
    controller,
    onRevisionSelected,
    setViewport: (next: typeof viewport) => result.rerender(tree(next)),
  };
};

const request = (store: Store, branchId: string, revisionId: string | null) =>
  act(() => {
    store.dispatch(focusRequested({ branchId, revisionId }));
  });

const selection = (store: Store) => {
  const { selectedBranchId, selectedRevisionId } =
    store.getState().revisionsSlice;
  return { selectedBranchId, selectedRevisionId };
};

const pulsingBranches = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-pulse]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

const selectedLanes = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-selected]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe("RevisionsGraphConnected focus request", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a branch-only focus on a head that is in view pulses the branch at once, without a pan, selects the lane and does not report to the host", () => {
    const { store } = makeStore();
    store.dispatch(setSelection({ branchId: "b3", revisionId: "r3" }));
    const fit = vi.fn();
    const { controller, onRevisionSelected, container } = renderGraph({
      store,
      fitNodesInViewport: fit,
    });
    const pulse = vi.spyOn(controller, "pulse");
    const fitsBefore = fit.mock.calls.length;

    request(store, "b1", null);

    expect(fit.mock.calls.length).toBe(fitsBefore);
    expect(pulse).toHaveBeenCalledWith("b1");
    expect(pulsingBranches(container)).toEqual(["b1"]);
    expect(selectedLanes(container)).toEqual(["b1"]);
    expect(selection(store)).toEqual({
      selectedBranchId: "b1",
      selectedRevisionId: null,
    });
    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
    expect(onRevisionSelected).not.toHaveBeenCalled();
  });

  it("a branch-only focus on a head that is out of view pans to it keeping the zoom and pulses only once the pan settles", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();
    settles.length = 0;

    request(store, "b1", null);

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r2" }), {
      animate: true,
      resetScale: true,
    });
    expect(pulse).not.toHaveBeenCalled();

    settles[0]();
    await flush();

    expect(pulse).toHaveBeenCalledTimes(1);
    expect(pulse).toHaveBeenCalledWith("b1");
  });

  it("a focus on a revision in view at another zoom pans to reset the zoom and pulses once the pan settles", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: { ...IN_VIEW, scale: 0.5 },
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();
    settles.length = 0;

    request(store, "b1", null);

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r2" }), {
      animate: true,
      resetScale: true,
    });
    expect(pulse).not.toHaveBeenCalled();

    settles[0]();
    await flush();

    expect(pulse).toHaveBeenCalledWith("b1");
  });

  it("a revision focus in view at the default zoom does not pan", () => {
    const { store } = makeStore();
    const fit = vi.fn();
    renderGraph({ store, fitNodesInViewport: fit, viewport: IN_VIEW });
    fit.mockClear();

    request(store, "b1", "r2");

    expect(fit).not.toHaveBeenCalled();
  });

  it("a revision focus selects the revision and its lane without pulsing, and does nothing visible when the node is in view", () => {
    const { store } = makeStore();
    const fit = vi.fn();
    const { controller, onRevisionSelected, container } = renderGraph({
      store,
      fitNodesInViewport: fit,
    });
    const pulse = vi.spyOn(controller, "pulse");
    const fitsBefore = fit.mock.calls.length;

    request(store, "b1", "r2");
    request(store, "b1", "r2");

    expect(fit.mock.calls.length).toBe(fitsBefore);
    expect(pulse).not.toHaveBeenCalled();
    expect(selectedLanes(container)).toEqual(["b1"]);
    expect(selection(store)).toEqual({
      selectedBranchId: "b1",
      selectedRevisionId: "r2",
    });
    expect(onRevisionSelected).not.toHaveBeenCalled();
  });

  it("a revision focus out of view pans, selects at once and never pulses", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();
    settles.length = 0;

    request(store, "b1", "r1");

    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r1" }), {
      animate: true,
      resetScale: true,
    });
    expect(selection(store).selectedRevisionId).toBe("r1");

    settles[0]();
    await flush();

    expect(pulse).not.toHaveBeenCalled();
  });

  it("a revision that lives on another branch warns, changes nothing and drops the request", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore();
    store.dispatch(setSelection({ branchId: "b3", revisionId: "r3" }));
    const fit = vi.fn();
    const { controller } = renderGraph({ store, fitNodesInViewport: fit });
    const pulse = vi.spyOn(controller, "pulse");
    const fitsBefore = fit.mock.calls.length;

    request(store, "b1", "r3");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(fit.mock.calls.length).toBe(fitsBefore);
    expect(pulse).not.toHaveBeenCalled();
    expect(selection(store)).toEqual({
      selectedBranchId: "b3",
      selectedRevisionId: "r3",
    });
    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
  });

  it("an empty branch whose current revision is still on its parent is focused on its own label: lane selected and pulsed, no revision selected", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore();
    store.dispatch(
      loreBranchListEntry(
        branch({
          id: "b5",
          name: "empty",
          stack: [{ branch: "b3", revision: "r3" }],
          created: 1005,
        })
      )
    );
    const { controller, container } = renderGraph({ store });
    const pulse = vi.spyOn(controller, "pulse");

    request(store, "b5", "r2");

    expect(warn).not.toHaveBeenCalled();
    expect(pulse).toHaveBeenCalledWith("b5");
    expect(selectedLanes(container)).toEqual(["b5"]);
    expect(selection(store)).toEqual({
      selectedBranchId: "b5",
      selectedRevisionId: null,
    });
    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
  });

  it("an empty branch out of view is panned to its own label, not to the revision on its parent, and pulses once the pan settles", async () => {
    const { store } = makeStore();
    store.dispatch(
      loreBranchListEntry(
        branch({
          id: "b5",
          name: "empty",
          stack: [{ branch: "b3", revision: "r3" }],
          created: 1005,
        })
      )
    );
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();
    settles.length = 0;

    request(store, "b5", "r2");

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "label:b5" }),
      { animate: true, resetScale: true }
    );
    expect(pulse).not.toHaveBeenCalled();

    settles[0]();
    await flush();

    expect(pulse).toHaveBeenCalledWith("b5");
  });

  it("an empty personal branch that the graph does not show is dropped without a warning and selects nothing on its parent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore();
    store.dispatch(
      loreBranchListEntry(
        branch({
          id: "b6",
          name: "personal",
          category: "personal",
          stack: [{ branch: "b1", revision: "r2" }],
          created: 1006,
        })
      )
    );
    renderGraph({ store });

    request(store, "b6", "r2");

    expect(warn).not.toHaveBeenCalled();
    expect(selection(store)).toEqual({
      selectedBranchId: null,
      selectedRevisionId: null,
    });
    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
  });

  it("a revision that is not loaded is treated as a branch-only focus", () => {
    const { store } = makeStore();
    const { controller } = renderGraph({ store });
    const pulse = vi.spyOn(controller, "pulse");

    request(store, "b1", "not-loaded");

    expect(pulse).toHaveBeenCalledWith("b1");
    expect(selection(store)).toEqual({
      selectedBranchId: "b1",
      selectedRevisionId: null,
    });
  });

  it("a request held until the current branch loads is served by the initial fit: one non-animated fit on its node, nothing animated, selected", () => {
    const { store, markLoaded } = makeStore({ loaded: false });
    const fit = vi.fn();
    renderGraph({ store, fitNodesInViewport: fit, viewport: OUT_OF_VIEW });

    request(store, "b3", "r3");
    expect(store.getState().revisionsSlice.focusRequest).not.toBeNull();

    act(() => {
      markLoaded();
    });

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r3" }));
    expect(fit.mock.calls[0]).toHaveLength(1);
    expect(selection(store).selectedRevisionId).toBe("r3");
  });

  it("a held branch-only request pulses the branch at once after the single non-animated fit on its head", () => {
    const { store, markLoaded } = makeStore({ loaded: false });
    const fit = vi.fn();
    const { container } = renderGraph({ store, fitNodesInViewport: fit });

    request(store, "b1", null);
    act(() => {
      markLoaded();
    });

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r2" }));
    expect(fit.mock.calls[0]).toHaveLength(1);
    expect(pulsingBranches(container)).toEqual(["b1"]);
  });

  it("a held branch-only request pulses the branch's groups once they appear after the jump", async () => {
    const { store, markLoaded } = makeStore({ loaded: false });
    const fit = vi.fn();
    const { container, setViewport } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });

    request(store, "b1", null);
    act(() => {
      markLoaded();
    });
    expect(pulsingBranches(container)).toEqual([]);

    setViewport(IN_VIEW);
    await flush();

    expect(pulsingBranches(container)).toEqual(["b1"]);
  });

  it("a request that arrives after the initial fit already ran still uses the animated pan", () => {
    const { store } = makeStore();
    const fit = vi.fn();
    renderGraph({ store, fitNodesInViewport: fit, viewport: OUT_OF_VIEW });
    fit.mockClear();

    request(store, "b3", "r3");

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r3" }), {
      animate: true,
      resetScale: true,
    });
  });

  it("the newest request wins while waiting for the current branch", () => {
    const { store, markLoaded } = makeStore({ loaded: false });
    const fit = vi.fn();
    renderGraph({ store, fitNodesInViewport: fit, viewport: OUT_OF_VIEW });

    request(store, "b3", "r3");
    request(store, "b1", "r2");
    act(() => {
      markLoaded();
    });

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r2" }));
    expect(fit).not.toHaveBeenCalledWith(expect.objectContaining({ id: "r3" }));
  });

  describe("late tip refit while the current branch is a personal branch", () => {
    const personalCurrent = () => {
      const made = makeStore({ loaded: false });
      act(() => {
        made.store.dispatch(
          loreBranchListEntry(
            branch({
              id: "b5",
              name: "my-personal",
              category: BranchCategory.PERSONAL,
              creator: "user-1",
              latest: "p1",
              stack: [{ branch: "b1", revision: "r1" }],
              created: 1004,
              isCurrent: true,
            })
          )
        );
        made.store.dispatch(
          loreRevisionHistoryBatch({
            entries: [revision("p1", 4, "r1", "b5")],
          })
        );
      });
      const load = () =>
        act(() => {
          made.markLoaded();
          made.store.dispatch(
            revisionsForBranchLoaded({
              location: LoreBranchLocation.REMOTE,
              branchId: "b5",
            })
          );
        });
      const resolveUser = () =>
        act(() => {
          made.store.dispatch(
            setCurrentUserId({ id: "user-1" } as LoreAuthUserInfoEventData)
          );
        });
      return { ...made, load, resolveUser };
    };

    it("a focus served during load is not overridden when the user id resolves", () => {
      const { store, load, resolveUser } = personalCurrent();
      const fit = vi.fn();
      renderGraph({ store, fitNodesInViewport: fit });

      request(store, "b3", null);
      load();
      expect(fit).toHaveBeenCalledTimes(1);
      expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "r3" }));

      resolveUser();

      expect(fit).toHaveBeenCalledTimes(1);
    });

    it("a focus that acts after the first fit is not overridden either", () => {
      const { store, load, resolveUser } = personalCurrent();
      const fit = vi.fn();
      renderGraph({ store, fitNodesInViewport: fit, viewport: OUT_OF_VIEW });
      load();
      fit.mockClear();

      request(store, "b3", null);
      resolveUser();

      expect(
        fit.mock.calls.map(([node, options]) => [node.id, options])
      ).toEqual([["r3", { animate: true, resetScale: true }]]);
    });

    it("without a focus the late refit to the personal tip still happens", () => {
      const { store, load, resolveUser } = personalCurrent();
      const fit = vi.fn();
      renderGraph({ store, fitNodesInViewport: fit });
      load();
      fit.mockClear();

      resolveUser();

      expect(fit).toHaveBeenCalledTimes(1);
      expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    });

    it("a real commit on the current branch still refits after a focus", () => {
      vi.useFakeTimers();
      const { store, load, resolveUser } = personalCurrent();
      const fit = vi.fn();
      renderGraph({ store, fitNodesInViewport: fit });
      request(store, "b3", null);
      load();
      resolveUser();
      fit.mockClear();

      act(() => {
        store.dispatch(
          loreBranchInfo({
            id: "b5",
            name: "my-personal",
            category: BranchCategory.PERSONAL,
            creator: "user-1",
            latest: "p2",
            latestRemote: "p2",
            stack: [{ branch: "b1", revision: "r1" }],
            created: 1004,
          } as unknown as LoreBranchInfoEventData)
        );
        store.dispatch(
          loreRevisionHistoryBatch({
            entries: [revision("p2", 5, "p1", "b5")],
          })
        );
      });

      expect(fit).toHaveBeenCalledTimes(1);
      expect(fit).toHaveBeenCalledWith(expect.objectContaining({ id: "p2" }));
    });
  });

  describe("branch without a lane", () => {
    it("is dropped with a warning 5 s after it first became waiting; a layout rebuild does not restart the deadline", () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { store } = makeStore();
      renderGraph({ store });

      request(store, "unknown", null);
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      act(() => {
        store.dispatch(
          loreRevisionHistoryBatch({ entries: [revision("r4", 4, "r2", "b1")] })
        );
      });
      act(() => {
        vi.advanceTimersByTime(1999);
      });
      expect(store.getState().revisionsSlice.focusRequest).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(1);
      });

      expect(store.getState().revisionsSlice.focusRequest).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    describe("while branches are still loading", () => {
      const lateBranch = (store: Store) =>
        act(() => {
          store.dispatch(
            loreBranchListEntry(
              branch({
                id: "b9",
                name: "late",
                latest: "r9",
                stack: [{ branch: "b1", revision: "r1" }],
                created: 1003,
              })
            )
          );
          store.dispatch(
            loreRevisionHistoryBatch({
              entries: [revision("r9", 9, "r1", "b9")],
            })
          );
        });

      const currentBranchOnly = () => {
        const made = makeStore({ loaded: false });
        act(() => {
          made.store.dispatch(
            revisionsForBranchLoaded({
              location: LoreBranchLocation.REMOTE,
              branchId: "b1",
            })
          );
          for (const location of [
            LoreBranchLocation.LOCAL,
            LoreBranchLocation.REMOTE,
          ]) {
            made.store.dispatch(loreBranchListEnd({ location } as never));
          }
        });
        return made;
      };

      it("a request for a missing lane has no deadline until every branch has loaded", () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { store } = currentBranchOnly();
        renderGraph({ store });

        request(store, "b9", null);
        act(() => {
          vi.advanceTimersByTime(60000);
        });

        expect(store.getState().revisionsSlice.focusRequest).not.toBeNull();
        expect(warn).not.toHaveBeenCalled();
      });

      it("acts with the animated pan when the lane arrives after the initial fit", () => {
        vi.useFakeTimers();
        const { store } = currentBranchOnly();
        const fit = vi.fn();
        renderGraph({
          store,
          fitNodesInViewport: fit,
          viewport: OUT_OF_VIEW,
        });
        fit.mockClear();

        request(store, "b9", null);
        act(() => {
          vi.advanceTimersByTime(20000);
        });
        lateBranch(store);

        expect(fit).toHaveBeenCalledWith(
          expect.objectContaining({ id: "r9" }),
          { animate: true, resetScale: true }
        );
        expect(selection(store).selectedBranchId).toBe("b9");
      });

      it("drops 5 s after the last branch finished loading, not 5 s after the current branch did", () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { store, markLoaded } = currentBranchOnly();
        renderGraph({ store });

        request(store, "b9", null);
        act(() => {
          vi.advanceTimersByTime(20000);
        });
        act(() => {
          markLoaded();
        });
        act(() => {
          vi.advanceTimersByTime(4999);
        });
        expect(store.getState().revisionsSlice.focusRequest).not.toBeNull();

        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(store.getState().revisionsSlice.focusRequest).toBeNull();
        expect(warn).toHaveBeenCalledTimes(1);
      });
    });

    it("the expiry of an old request does not drop a newer one, which gets its own 5 s", () => {
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { store } = makeStore();
      renderGraph({ store });

      request(store, "unknown-a", null);
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      request(store, "unknown-b", null);
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(store.getState().revisionsSlice.focusRequest).toMatchObject({
        branchId: "unknown-b",
      });

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(store.getState().revisionsSlice.focusRequest).toBeNull();
    });

    it("resolves when the branch appears before the deadline, and no timer is left to drop anything later", () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { store } = makeStore();
      const { controller } = renderGraph({ store });
      const pulse = vi.spyOn(controller, "pulse");

      request(store, "b9", null);
      act(() => {
        store.dispatch(
          loreBranchListEntry(
            branch({
              id: "b9",
              name: "late",
              latest: "r9",
              stack: [{ branch: "b1", revision: "r1" }],
              created: 1003,
            })
          )
        );
        store.dispatch(
          loreRevisionHistoryBatch({ entries: [revision("r9", 9, "r1", "b9")] })
        );
      });
      expect(pulse).toHaveBeenCalledWith("b9");

      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("a new request replaces the old one whole: a running pulse stops at once and the superseded pan never pulses", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller, container, setViewport } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();
    settles.length = 0;

    request(store, "b1", null);
    request(store, "b3", null);
    expect(fit.mock.calls.map(([node]) => node?.id ?? null)).toEqual([
      "r2",
      null,
      "r3",
    ]);

    settles[0]();
    await flush();
    expect(pulse).not.toHaveBeenCalled();

    settles[2]();
    await flush();
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(pulse).toHaveBeenCalledWith("b3");

    setViewport(IN_VIEW);
    request(store, "b1", null);
    expect(pulsingBranches(container)).toEqual(["b1"]);
    request(store, "b3", "r3");
    expect(pulsingBranches(container)).toEqual([]);
  });

  it("repeating a branch-only focus pulses again", () => {
    const { store } = makeStore();
    const { controller } = renderGraph({ store });
    const pulse = vi.spyOn(controller, "pulse");

    request(store, "b1", null);
    request(store, "b1", null);

    expect(pulse).toHaveBeenCalledTimes(2);
  });

  it("a waiting replacement supersedes an in-flight branch focus", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    settles.length = 0;

    request(store, "b1", null);
    request(store, "unknown", null);
    settles[0]();
    await flush();

    expect(pulse).not.toHaveBeenCalled();
  });

  it("a replacement that resolves to drop stops a running pulse", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore();
    const { container } = renderGraph({ store });

    request(store, "b1", null);
    expect(pulsingBranches(container)).toEqual(["b1"]);
    request(store, "b1", "r3");

    expect(pulsingBranches(container)).toEqual([]);
  });

  it("a layout rebuild while the same request waits does not stop a pulse that started later", () => {
    const { store } = makeStore();
    const { controller } = renderGraph({ store });
    const clearPulse = vi.spyOn(controller, "clearPulse");

    request(store, "unknown", null);
    const stops = clearPulse.mock.calls.length;
    act(() => {
      store.dispatch(
        loreRevisionHistoryBatch({ entries: [revision("r4", 4, "r2", "b1")] })
      );
    });

    expect(clearPulse.mock.calls.length).toBe(stops);
  });

  it("a newer focus whose node is in view cancels the pan in flight and pulses without a new pan", () => {
    const { store } = makeStore();
    const { fit } = deferredPans();
    const { controller, setViewport } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    fit.mockClear();

    request(store, "b1", null);
    setViewport(IN_VIEW);
    fit.mockClear();
    request(store, "b3", null);

    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(null);
    expect(pulse).toHaveBeenCalledWith("b3");
  });

  it("a waiting replacement cancels the pan in flight", () => {
    const { store } = makeStore();
    const { fit } = deferredPans();
    renderGraph({ store, fitNodesInViewport: fit, viewport: OUT_OF_VIEW });
    fit.mockClear();

    request(store, "b1", null);
    fit.mockClear();
    request(store, "unknown", null);

    expect(fit).toHaveBeenCalledWith(null);
  });

  it("a node click during a pan cancels it", () => {
    const { store } = makeStore();
    const { fit } = deferredPans();
    const { container, setViewport } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });

    request(store, "b1", null);
    setViewport(IN_VIEW);
    fit.mockClear();
    fireEvent.click(container.querySelectorAll(".node-interactive")[0], {
      button: 0,
    });

    expect(fit).toHaveBeenCalledWith(null);
  });

  it("a cancelled focus pan discards a held host pulse", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    settles.length = 0;

    request(store, "b1", null);
    act(() => {
      store.dispatch(pulseBranch("b3"));
    });
    settles[0](false);
    await flush();

    expect(pulse).not.toHaveBeenCalled();
  });

  it("a superseding focus does not inherit the earlier held host pulse", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    settles.length = 0;

    request(store, "b1", null);
    act(() => {
      store.dispatch(pulseBranch("b3"));
    });
    request(store, "b1", "r1");
    settles[2]();
    await flush();

    expect(pulse).not.toHaveBeenCalled();
  });

  it("a pan cancelled by a user gesture does not pulse", async () => {
    const { store } = makeStore();
    const { fit, settles } = deferredPans();
    const { controller } = renderGraph({
      store,
      fitNodesInViewport: fit,
      viewport: OUT_OF_VIEW,
    });
    const pulse = vi.spyOn(controller, "pulse");
    settles.length = 0;

    request(store, "b1", null);
    settles[0](false);
    await flush();

    expect(pulse).not.toHaveBeenCalled();
  });

  describe("clicks and deselection", () => {
    const firstNode = (container: HTMLElement) =>
      container.querySelectorAll(".node-interactive")[0];

    it("a node click drops a waiting request, cancels the throttled trailing call and stops a running pulse", () => {
      vi.useFakeTimers();
      const { store, focusEvent, markLoaded } = makeStore({ loaded: false });
      const { container, controller } = renderGraph({ store });
      const clearPulse = vi.spyOn(controller, "clearPulse");

      focusEvent("b1", "");
      focusEvent("b3", "");
      fireEvent.click(firstNode(container), { button: 0 });
      expect(store.getState().revisionsSlice.focusRequest).toBeNull();
      expect(clearPulse).toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(300);
        markLoaded();
      });
      expect(store.getState().revisionsSlice.focusRequest).toBeNull();
      expect(selection(store).selectedBranchId).toBe("b1");
    });

    it("a node click while a branch pulse runs stops it", () => {
      const { store } = makeStore();
      const { container } = renderGraph({ store });

      request(store, "b1", null);
      expect(pulsingBranches(container)).toEqual(["b1"]);
      fireEvent.click(firstNode(container), { button: 0 });

      expect(pulsingBranches(container)).toEqual([]);
    });

    it("a node click while the focus pan is in flight keeps the pan from pulsing afterwards", async () => {
      const { store } = makeStore();
      const { fit, settles } = deferredPans();
      const { container, controller, setViewport } = renderGraph({
        store,
        fitNodesInViewport: fit,
        viewport: OUT_OF_VIEW,
      });
      const pulse = vi.spyOn(controller, "pulse");
      settles.length = 0;

      request(store, "b1", null);
      setViewport(IN_VIEW);
      fireEvent.click(firstNode(container), { button: 0 });
      settles[0]();
      await flush();

      expect(pulse).not.toHaveBeenCalled();
    });

    it("a background deselect stops a running pulse and a pan in flight", async () => {
      const { store } = makeStore();
      const { fit, settles } = deferredPans();
      const { controller } = renderGraph({
        store,
        fitNodesInViewport: fit,
        viewport: OUT_OF_VIEW,
      });
      const pulse = vi.spyOn(controller, "pulse");
      settles.length = 0;

      request(store, "b1", null);
      act(() => {
        store.dispatch(clearSelectedRevision());
      });
      settles[0]();
      await flush();

      expect(pulse).not.toHaveBeenCalled();
    });
  });

  it("the Focus button request selects the revision and reports it to the host once it is applied", () => {
    const { store } = makeStore();
    store.dispatch(setSelection({ branchId: "b3", revisionId: "r3" }));
    const { container, onRevisionSelected } = renderGraph({ store });

    act(() => {
      store.dispatch(
        focusRequested({
          branchId: "b1",
          revisionId: "r2",
          notify: true,
        })
      );
    });

    expect(selection(store)).toEqual({
      selectedBranchId: "b1",
      selectedRevisionId: "r2",
    });
    expect(selectedLanes(container)).toEqual(["b1"]);
    expect(onRevisionSelected).toHaveBeenCalledTimes(1);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b1",
      revisionId: "r2",
    });
  });

  it("the Focus button on an empty branch selects and pulses its lane and reports a cleared selection to the host", () => {
    const { store } = makeStore();
    store.dispatch(
      loreBranchListEntry(
        branch({
          id: "b5",
          name: "empty",
          stack: [{ branch: "b3", revision: "r3" }],
          created: 1005,
        })
      )
    );
    const { controller, container, onRevisionSelected } = renderGraph({
      store,
    });
    const pulse = vi.spyOn(controller, "pulse");

    act(() => {
      store.dispatch(
        focusRequested({ branchId: "b5", revisionId: "r2", notify: true })
      );
    });

    expect(pulse).toHaveBeenCalledWith("b5");
    expect(selectedLanes(container)).toEqual(["b5"]);
    expect(selection(store)).toEqual({
      selectedBranchId: "b5",
      selectedRevisionId: null,
    });
    expect(onRevisionSelected).toHaveBeenCalledTimes(1);
    expect(onRevisionSelected).toHaveBeenCalledWith(null);
  });

  it("a dropped Focus button request reports nothing to the host", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = makeStore();
    const { onRevisionSelected } = renderGraph({ store });

    act(() => {
      store.dispatch(
        focusRequested({
          branchId: "b1",
          revisionId: "r3",
          notify: true,
        })
      );
    });

    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
    expect(onRevisionSelected).not.toHaveBeenCalled();
  });
});
