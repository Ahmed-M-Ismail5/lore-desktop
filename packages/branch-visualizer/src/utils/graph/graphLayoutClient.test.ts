// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createGraphLayoutClient,
  getGraphLayoutClient,
  setGraphLayoutWorkerFactory,
} from "./graphLayoutClient";
import {
  answerGraphLayoutRequest,
  attachGraphLayoutWorkerHost,
} from "./graphLayoutWorkerHost";
import { useStableGraphLayout } from "../hooks/useStableGraphLayout";
import { recordGraphLayoutBuilt } from "../revisionFetchTelemetry";

import type { GraphLayoutWorkerLike } from "./graphLayoutClient";
import type {
  GraphLayoutRequest,
  GraphLayoutResponse,
} from "./graphLayoutWorkerHost";
import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type * as RevisionFetchTelemetry from "../revisionFetchTelemetry";

vi.mock("../revisionFetchTelemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof RevisionFetchTelemetry>()),
  recordGraphLayoutBuilt: vi.fn(),
}));

const main: IBranchListEntry = {
  id: "main",
  name: "main",
  displayName: "main",
  location: LoreBranchLocation.LOCAL,
  category: "default",
  latest: "",
  stack: [],
  creator: "u",
  created: 1,
  isCurrent: true,
  archived: false,
} as IBranchListEntry;

// Answers through the real host code, as a worker thread would, but by hand.
class FakeWorker implements GraphLayoutWorkerLike {
  onmessage: GraphLayoutWorkerLike["onmessage"] = null;
  onerror: GraphLayoutWorkerLike["onerror"] = null;
  requests: GraphLayoutRequest[] = [];
  terminated = false;
  postMessage(message: GraphLayoutRequest) {
    this.requests.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  answer(index: number) {
    const response: GraphLayoutResponse = answerGraphLayoutRequest(
      this.requests[index]
    );
    this.onmessage?.({ data: response });
  }
}

const makeRevision = (revision: string, parent = ""): IRevisionData =>
  ({
    revision,
    revisionNumber: 0,
    parent: [parent, ""],
    metadata: {
      branch: "main",
      timestamp: 1700000000,
      message: revision,
      "committed-by": "u",
      "created-by": "u",
    } as IRevisionMetadata,
  }) as IRevisionData;

const revisionNodeIds = (layout: { nodes: Record<string, unknown> }) =>
  Object.keys(layout.nodes)
    .filter((id) => !id.startsWith("label:"))
    .sort();

const noRevisions: never[] = [];
const oneBranch = [main];

const args = (): Parameters<
  ReturnType<typeof createGraphLayoutClient>["build"]
>[0] => [[], [main], null];

afterEach(() => {
  setGraphLayoutWorkerFactory(null);
  vi.mocked(recordGraphLayoutBuilt).mockClear();
  vi.unstubAllGlobals();
});

describe("graph layout worker host", () => {
  it("answers a request with the layout, and an error as a message", () => {
    const ok = answerGraphLayoutRequest({ id: 1, args: args() });
    expect("layout" in ok && Object.keys(ok.layout.branchLanes)).toContain(
      "main"
    );
    const failed = answerGraphLayoutRequest({
      id: 2,
      args: undefined as never,
    });
    expect(failed).toMatchObject({ id: 2, error: expect.any(String) });
  });

  it("posts the answer from its message handler", () => {
    const scope = { onmessage: null as never, postMessage: vi.fn() };
    attachGraphLayoutWorkerHost(scope);
    (scope.onmessage as (e: { data: GraphLayoutRequest }) => void)({
      data: { id: 7, args: args() },
    });
    expect(scope.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 7 })
    );
  });

  it("builds a layout that survives structured cloning", () => {
    const response = answerGraphLayoutRequest({ id: 1, args: args() });
    expect(() => structuredClone(response)).not.toThrow();
  });
});

describe("graph layout client", () => {
  it("resolves a build from the worker's answer", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const built = client.build(args());
    worker.answer(0);
    await expect(built).resolves.toMatchObject({ branchOrder: ["main"] });
  });

  it("collapses builds requested while one runs into the latest", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const first = client.build(args());
    const second = client.build(args());
    const third = client.build(args());

    expect(worker.requests).toHaveLength(1);
    await expect(second).resolves.toBeNull();
    worker.answer(0);
    await first;
    expect(worker.requests).toHaveLength(2);
    worker.answer(1);
    await expect(third).resolves.not.toBeNull();
  });

  it("rejects pending builds when the worker fails, then keeps rejecting", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const pending = client.build(args());
    worker.onerror?.({ message: "load failed" });

    await expect(pending).rejects.toThrow("load failed");
    await expect(client.build(args())).rejects.toThrow("load failed");
  });

  it("fails the client when posting throws, instead of wedging it", async () => {
    const worker = new FakeWorker();
    worker.postMessage = () => {
      throw new Error("DataCloneError");
    };
    const client = createGraphLayoutClient(() => worker);

    await expect(client.build(args())).rejects.toThrow("DataCloneError");
    await expect(client.build(args())).rejects.toThrow("DataCloneError");
    expect(client.isBroken()).toBe(true);
  });

  it("terminates the worker on dispose", () => {
    const worker = new FakeWorker();
    createGraphLayoutClient(() => worker).dispose();
    expect(worker.terminated).toBe(true);
  });
});

describe("getGraphLayoutClient", () => {
  it("stays off once the worker has failed", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);
    const client = getGraphLayoutClient()!;
    const pending = client.build(args());
    worker.onerror?.({ message: "x" });
    await expect(pending).rejects.toThrow();

    expect(getGraphLayoutClient()).toBeNull();
  });

  it("is null without Worker support", () => {
    vi.stubGlobal("Worker", undefined);
    setGraphLayoutWorkerFactory(() => new FakeWorker());
    expect(getGraphLayoutClient()).toBeNull();
  });

  it("is null when the worker cannot be created", () => {
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => {
      throw new Error("blocked");
    });
    expect(getGraphLayoutClient()).toBeNull();
  });

  it("references the emitted .js worker entry rather than .ts source", () => {
    const clientSource = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "graphLayoutClient.ts"),
      "utf8"
    );
    expect(clientSource).toContain(
      'new URL("./graphLayoutWorker.js", import.meta.url)'
    );
    expect(clientSource).not.toContain("graphLayoutWorker.ts");
  });
});

describe("useStableGraphLayout with a worker", () => {
  it("shows the worker's layout once it answers", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const { result } = renderHook(() =>
      useStableGraphLayout(noRevisions, oneBranch, null)
    );
    await waitFor(() => expect(worker.requests).toHaveLength(1));
    expect(result.current.branchOrder).toEqual(["main"]);

    await act(async () => worker.answer(0));
    expect(result.current.branchOrder).toEqual(["main"]);
  });

  it("builds in-thread when the worker fails", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const { result } = renderHook(() =>
      useStableGraphLayout(noRevisions, oneBranch, null)
    );
    await waitFor(() => expect(worker.requests).toHaveLength(1));
    await act(async () => worker.onerror?.({ message: "boom" }));

    await waitFor(() => expect(result.current.branchOrder).toEqual(["main"]));
  });

  it("builds in-thread when there is no Worker", () => {
    const { result } = renderHook(() =>
      useStableGraphLayout(noRevisions, oneBranch, null)
    );
    expect(result.current.branchOrder).toEqual(["main"]);
  });

  it("ignores a stale worker layout immediately when sourceKey changes", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const otherBranch = [{ ...oneBranch[0], id: "other", name: "other" }];
    const { result, rerender } = renderHook(
      ({ branches, sourceKey }) =>
        useStableGraphLayout(
          noRevisions,
          branches,
          null,
          undefined,
          undefined,
          undefined,
          null,
          null,
          false,
          null,
          sourceKey
        ),
      { initialProps: { branches: oneBranch, sourceKey: "repo-a" } }
    );
    await waitFor(() => expect(worker.requests).toHaveLength(1));
    await act(async () => worker.answer(0));
    expect(result.current.branchOrder).toEqual(["main"]);

    rerender({ branches: otherBranch, sourceKey: "repo-b" });
    expect(result.current.branchOrder).toEqual(["other"]);

    await waitFor(() => expect(worker.requests).toHaveLength(2));
    await act(async () => worker.answer(1));
    expect(result.current.branchOrder).toEqual(["other"]);
  });

  it("applies a result superseded by newer data for the same source", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const r1 = makeRevision("r1");
    const r2 = makeRevision("r2", "r1");
    const r3 = makeRevision("r3", "r2");
    const { result, rerender } = renderHook(
      ({ revisions }) =>
        useStableGraphLayout(
          revisions,
          oneBranch,
          null,
          undefined,
          undefined,
          undefined,
          null,
          null,
          false,
          null,
          "repo-a"
        ),
      { initialProps: { revisions: [r1] } }
    );
    await waitFor(() => expect(worker.requests).toHaveLength(1));
    // Revisions keep streaming while the first build is still running.
    rerender({ revisions: [r1, r2] });
    rerender({ revisions: [r1, r2, r3] });
    expect(revisionNodeIds(result.current)).toEqual([]);

    await act(async () => worker.answer(0));
    expect(revisionNodeIds(result.current)).toEqual(["r1"]);
    expect(recordGraphLayoutBuilt).toHaveBeenCalledTimes(1);

    expect(worker.requests).toHaveLength(2);
    await act(async () => worker.answer(1));
    expect(revisionNodeIds(result.current)).toEqual(["r1", "r2", "r3"]);
    expect(recordGraphLayoutBuilt).toHaveBeenCalledTimes(2);
  });

  it("drops a result for a source that has since changed", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const otherBranch = [{ ...oneBranch[0], id: "other", name: "other" }];
    const { result, rerender } = renderHook(
      ({ branches, sourceKey }) =>
        useStableGraphLayout(
          [makeRevision("r1")],
          branches,
          null,
          undefined,
          undefined,
          undefined,
          null,
          null,
          false,
          null,
          sourceKey
        ),
      { initialProps: { branches: oneBranch, sourceKey: "repo-a" } }
    );
    await waitFor(() => expect(worker.requests).toHaveLength(1));
    rerender({ branches: otherBranch, sourceKey: "repo-b" });

    await act(async () => worker.answer(0));
    expect(result.current.branchOrder).toEqual(["other"]);
    expect(revisionNodeIds(result.current)).toEqual([]);
  });
});
