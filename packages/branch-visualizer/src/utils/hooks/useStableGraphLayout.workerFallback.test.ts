// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useStableGraphLayout } from "./useStableGraphLayout";
import { FakeWorker } from "../graph/__tests__/fakeLayoutWorker";
import { NODE_DISTANCE } from "../graph/constants";
import { setGraphLayoutWorkerFactory } from "../graph/graphLayoutClient";
import { materializeGraphView } from "../graph/graphView";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { GraphLayoutRequest } from "../graph/graphLayoutWorkerHost";
import type { IGraphView } from "../graph/graphView";

const workerViews = vi.hoisted(() => [] as WeakRef<object>[]);

vi.mock("../graph/graphView", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const createGraphView = actual.createGraphView as (
    ...args: unknown[]
  ) => IGraphView;
  return {
    ...actual,
    createGraphView: (...args: unknown[]) => {
      const view = createGraphView(...args);
      if (view.source === "worker") workerViews.push(new WeakRef(view));
      return view;
    },
  };
});

class ThrowingPostWorker extends FakeWorker {
  throwOnPost = false;
  postMessage(message: GraphLayoutRequest) {
    if (this.throwOnPost) throw new Error("post failed");
    super.postMessage(message);
  }
}

// Flags set at runtime apply to contexts created afterwards, so `gc` is
// read from a fresh context.
setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

// A WeakRef target read in a task stays alive until that task ends, so each
// collection runs in a later macrotask than any read.
const collectFully = async () => {
  for (let round = 0; round < 6; round++) {
    await macrotask();
    collectGarbage();
  }
};

const mainBranch = {
  id: "b1",
  name: "main",
  displayName: "main",
  location: LoreBranchLocation.LOCAL,
  category: "default",
  latest: "3",
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: true,
  archived: false,
} as unknown as IBranchListEntry;

const makeRevision = (revision: string, parent = ""): IRevisionData =>
  ({
    revision,
    revisionNumber: Number(revision),
    parent: [parent, ""],
    metadata: {
      branch: "b1",
      timestamp: 1700000000 + Number(revision),
      "committed-by": "user-1",
    } as IRevisionMetadata,
  }) as IRevisionData;

const nodeX = (view: IGraphView, id: string) =>
  materializeGraphView(view).nodes[id].x;

describe("useStableGraphLayout worker fallback", () => {
  afterEach(() => {
    workerViews.length = 0;
    setGraphLayoutWorkerFactory(null);
    vi.unstubAllGlobals();
  });

  it("drops the last worker view after a worker failure and keeps x positions in the in-thread build", async () => {
    // React's development build keeps each fiber's creating stack, which
    // would retain old render closures; see RevisionsGraphConnected.leak.test.
    const stackTraceLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      const worker = new FakeWorker();
      vi.stubGlobal("Worker", class {});
      setGraphLayoutWorkerFactory(() => worker);
      const initial = [
        makeRevision("1"),
        makeRevision("2", "1"),
        makeRevision("3", "2"),
      ];
      const { result, rerender } = renderHook(
        ({ revisions }: { revisions: IRevisionData[] }) =>
          useStableGraphLayout(revisions, [mainBranch], null),
        { initialProps: { revisions: initial } }
      );
      await act(async () => worker.answer());
      expect(result.current.source).toBe("worker");
      const workerX = ["1", "2", "3"].map((id) => nodeX(result.current, id));
      const workerViewRef = new WeakRef(result.current);

      rerender({ revisions: [makeRevision("0"), ...initial] });
      await act(async () => {
        worker.onerror?.({ message: "worker crashed" });
        await macrotask();
      });
      // Coalescing may hold a growth update for a few build durations.
      const hasNewRevision = () =>
        materializeGraphView(result.current).nodes["0"] !== undefined;
      for (let tries = 0; !hasNewRevision() && tries < 200; tries++) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
      }

      expect(result.current.source).toBe("thread");
      expect(["1", "2", "3"].map((id) => nodeX(result.current, id))).toEqual(
        workerX
      );
      expect(nodeX(result.current, "0")).toBe(workerX[0] - NODE_DISTANCE);

      // Two more renders so React's alternate fiber no longer holds the
      // render that still had the worker result.
      rerender({ revisions: [makeRevision("0"), ...initial] });
      rerender({ revisions: [makeRevision("0"), ...initial] });
      await collectFully();
      expect(workerViewRef.deref()).toBeUndefined();
    } finally {
      Error.stackTraceLimit = stackTraceLimit;
    }
  }, 30_000);

  it("ignores a successful reply when starting the queued build breaks the worker", async () => {
    const stackTraceLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      const worker = new ThrowingPostWorker();
      vi.stubGlobal("Worker", class {});
      setGraphLayoutWorkerFactory(() => worker);
      const revisions = [
        makeRevision("1"),
        makeRevision("2", "1"),
        makeRevision("3", "2"),
      ];
      const { result, rerender } = renderHook(
        ({ currentRevisionId }: { currentRevisionId: string | null }) =>
          useStableGraphLayout(
            revisions,
            [mainBranch],
            null,
            undefined,
            undefined,
            undefined,
            null,
            currentRevisionId
          ),
        { initialProps: { currentRevisionId: null as string | null } }
      );
      await act(async () => worker.answer());
      expect(result.current.source).toBe("worker");

      // The first change is posted; the second waits in the client until
      // the first is answered.
      rerender({ currentRevisionId: "2" });
      rerender({ currentRevisionId: "3" });
      const builds = worker.builds().length;
      worker.throwOnPost = true;
      await act(async () => {
        await worker.answer();
        await macrotask();
      });
      expect(worker.builds().length).toBe(builds);
      expect(result.current.source).toBe("thread");

      rerender({ currentRevisionId: "3" });
      rerender({ currentRevisionId: "3" });
      await collectFully();
      expect(workerViews.length).toBeGreaterThan(0);
      expect(workerViews.filter((view) => view.deref()).length).toBe(0);
    } finally {
      Error.stackTraceLimit = stackTraceLimit;
    }
  }, 30_000);
});
