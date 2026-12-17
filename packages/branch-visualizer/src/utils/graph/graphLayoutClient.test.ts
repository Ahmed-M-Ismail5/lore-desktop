// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeWorker } from "./__tests__/fakeLayoutWorker";
import {
  createGraphLayoutClient,
  getGraphLayoutClient,
  setGraphLayoutWorkerFactory,
} from "./graphLayoutClient";
import { GraphLayoutSession } from "./graphLayoutSession";
import { attachGraphLayoutWorkerHost } from "./graphLayoutWorkerHost";
import { materializeGraphView } from "./graphView";
import { useStableGraphLayout } from "../hooks/useStableGraphLayout";
import { recordGraphLayoutBuilt } from "../revisionFetchTelemetry";

import type { ILayoutBuildMessage } from "./graphLayoutEngine";
import type {
  GraphLayoutRequest,
  GraphLayoutResponse,
} from "./graphLayoutWorkerHost";
import type { IGraphView } from "./graphView";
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

const revisionNodeIds = (view: IGraphView) =>
  Object.keys(materializeGraphView(view).nodes)
    .filter((id) => !id.startsWith("label:"))
    .sort();

const noRevisions: never[] = [];
const oneBranch = [main];

const buildMessage = (
  session = new GraphLayoutSession(),
  branches = [main]
): Omit<ILayoutBuildMessage, "id"> =>
  session.message(
    "worker",
    "repo",
    { revisions: [], branches },
    {
      currentUser: null,
      syncedBranchId: null,
      currentRevisionId: null,
      reuseLanes: false,
      labelInterval: 1200,
    },
    { inline: {} }
  ).message;

const requestBuild = (
  client: ReturnType<typeof createGraphLayoutClient>,
  session = new GraphLayoutSession(),
  prepare = () => buildMessage(session)
) => client.build(session.id, prepare);

afterEach(() => {
  setGraphLayoutWorkerFactory(null);
  vi.mocked(recordGraphLayoutBuilt).mockClear();
  vi.unstubAllGlobals();
});

describe("graph layout worker host", () => {
  const attach = () => {
    const posted: {
      message: GraphLayoutResponse;
      transfer?: Transferable[];
    }[] = [];
    const scope = {
      onmessage: null as ((e: { data: GraphLayoutRequest }) => void) | null,
      postMessage: (message: GraphLayoutResponse, transfer?: Transferable[]) =>
        posted.push({ message, transfer }),
    };
    attachGraphLayoutWorkerHost(scope);
    const send = (message: GraphLayoutRequest) =>
      scope.onmessage?.({ data: message });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { posted, send, tick };
  };

  it("answers a build with the compact layout and its transfer list", async () => {
    const { posted, send, tick } = attach();
    send({ ...buildMessage(), id: 7 });
    await tick();
    expect(posted).toHaveLength(1);
    const [{ message, transfer }] = posted;
    expect(message).toMatchObject({ type: "layout", id: 7 });
    expect(transfer!.length).toBeGreaterThan(0);
    expect(() => structuredClone(message, { transfer })).not.toThrow();
  });

  it("builds only the newest of the builds that arrived together", async () => {
    const { posted, send, tick } = attach();
    const session = new GraphLayoutSession();
    send({ ...buildMessage(session), id: 1 });
    send({ ...buildMessage(session), id: 2 });
    send({ ...buildMessage(session), id: 3 });
    await tick();
    expect(posted.map(({ message }) => [message.id, message.type])).toEqual([
      [1, "superseded"],
      [2, "superseded"],
      [3, "layout"],
    ]);
  });

  it("builds each session's newest build and forgets a disposed session", async () => {
    const { posted, send, tick } = attach();
    const a = new GraphLayoutSession();
    const b = new GraphLayoutSession();
    send({ ...buildMessage(a), id: 1 });
    send({ ...buildMessage(b), id: 2 });
    send({ ...buildMessage(a), id: 3 });
    await tick();
    expect(posted.map(({ message }) => [message.id, message.type])).toEqual([
      [1, "superseded"],
      [2, "layout"],
      [3, "layout"],
    ]);

    send({ type: "dispose", session: a.id });
    send({ ...buildMessage(a), id: 4 });
    send({ ...buildMessage(b), id: 5 });
    await tick();
    expect(
      posted.slice(3).map(({ message }) => [message.id, message.type])
    ).toEqual([
      [4, "resync"],
      [5, "layout"],
    ]);
  });

  it("asks for a resync when a delta builds on state it does not hold", async () => {
    const { posted, send, tick } = attach();
    const session = new GraphLayoutSession();
    buildMessage(session);
    send({ ...buildMessage(session), id: 1 });
    await tick();
    expect(posted[0].message).toEqual({ type: "resync", id: 1 });
  });

  it("answers a failed build with an error message", async () => {
    const { posted, send, tick } = attach();
    send({
      ...buildMessage(),
      id: 2,
      branches: undefined as never,
      reset: true,
      params: undefined as never,
    });
    await tick();
    expect(posted[0].message).toMatchObject({ type: "error", id: 2 });
  });
});

describe("graph layout client", () => {
  it("resolves a build from the worker's answer", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const built = requestBuild(client);
    await worker.answer();
    await expect(built).resolves.toMatchObject({
      type: "layout",
      summary: { branchOrder: ["main"] },
    });
  });

  it("keeps one build in flight per session and sends only the newest waiting one", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const session = new GraphLayoutSession();
    const other = new GraphLayoutSession();
    const prepare = vi.fn(() => buildMessage(session));
    const first = requestBuild(client, session, prepare);
    const second = requestBuild(client, session, prepare);
    const third = requestBuild(client, session, prepare);
    const otherBuild = requestBuild(client, other);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(worker.builds().map((build) => build.session)).toEqual([
      session.id,
      other.id,
    ]);
    await expect(second).resolves.toBeNull();

    await worker.answer();
    await expect(first).resolves.toMatchObject({ type: "layout" });
    await expect(otherBuild).resolves.toMatchObject({ type: "layout" });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(worker.builds()).toHaveLength(3);

    await worker.answer();
    await expect(third).resolves.toMatchObject({ type: "layout" });
  });

  it("drops a session's waiting build when the session is released", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const session = new GraphLayoutSession();
    const first = requestBuild(client, session);
    const waiting = requestBuild(client, session);
    client.release(session.id);
    await expect(waiting).resolves.toBeNull();
    await worker.answer();
    await expect(first).resolves.toMatchObject({ type: "layout" });
    expect(worker.builds()).toHaveLength(1);
  });

  it("rejects a build the worker answers with an error, without breaking", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const session = new GraphLayoutSession();
    const failed = requestBuild(client, session, () => ({
      ...buildMessage(session),
      params: undefined as never,
    }));
    const rejected = expect(failed).rejects.toThrow();
    await worker.answer();
    await rejected;
    expect(client.isBroken()).toBe(false);
  });

  it("rejects pending builds when the worker fails, then keeps rejecting", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const pending = requestBuild(client);
    worker.onerror?.({ message: "load failed" });

    await expect(pending).rejects.toThrow("load failed");
    await expect(requestBuild(client)).rejects.toThrow("load failed");
  });

  it("fails the client when posting throws, instead of wedging it", async () => {
    const worker = new FakeWorker();
    worker.postMessage = () => {
      throw new Error("DataCloneError");
    };
    const client = createGraphLayoutClient(() => worker);

    await expect(requestBuild(client)).rejects.toThrow(
      "DataCloneError"
    );
    await expect(requestBuild(client)).rejects.toThrow(
      "DataCloneError"
    );
    expect(client.isBroken()).toBe(true);
  });

  it("terminates the worker when a post fails after a session was seeded", async () => {
    const worker = new FakeWorker();
    const client = createGraphLayoutClient(() => worker);
    const session = new GraphLayoutSession();
    const seeded = requestBuild(client, session);
    await worker.answer();
    await expect(seeded).resolves.toMatchObject({ type: "layout" });

    worker.postMessage = () => {
      throw new Error("DataCloneError");
    };
    await expect(requestBuild(client, session)).rejects.toThrow(
      "DataCloneError"
    );
    expect(client.isBroken()).toBe(true);
    expect(worker.terminated).toBe(true);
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
    const pending = requestBuild(client);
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
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    expect(result.current.branchOrder).toEqual(["main"]);

    await act(async () => worker.answer(1));
    expect(result.current.branchOrder).toEqual(["main"]);
  });

  it("builds in-thread when the worker fails", async () => {
    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);

    const { result } = renderHook(() =>
      useStableGraphLayout(noRevisions, oneBranch, null)
    );
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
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
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    await act(async () => worker.answer(1));
    expect(result.current.branchOrder).toEqual(["main"]);

    rerender({ branches: otherBranch, sourceKey: "repo-b" });
    expect(result.current.branchOrder).toEqual(["other"]);

    await waitFor(() => expect(worker.builds()).toHaveLength(2));
    await act(async () => worker.answer());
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
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    // Revisions keep streaming while the first build is still running.
    rerender({ revisions: [r1, r2] });
    rerender({ revisions: [r1, r2, r3] });
    expect(revisionNodeIds(result.current)).toEqual([]);

    await act(async () => worker.answer(1));
    expect(revisionNodeIds(result.current)).toEqual(["r1"]);
    expect(recordGraphLayoutBuilt).toHaveBeenCalledTimes(1);

    // The two requests that waited behind it are sent as one build.
    expect(worker.builds()).toHaveLength(2);
    await act(async () => worker.answer());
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
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    rerender({ branches: otherBranch, sourceKey: "repo-b" });

    await act(async () => worker.answer(1));
    expect(result.current.branchOrder).toEqual(["other"]);
    expect(revisionNodeIds(result.current)).toEqual([]);
  });
});

const renderLayout = (initial: IRevisionData[], onRender?: () => void) =>
  renderHook(
    ({ revisions }) => {
      onRender?.();
      return useStableGraphLayout(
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
      );
    },
    { initialProps: { revisions: initial } }
  );

const installWorker = () => {
  const worker = new FakeWorker();
  vi.stubGlobal("Worker", class {});
  setGraphLayoutWorkerFactory(() => worker);
  return worker;
};

const xOf = (view: IGraphView, id: string) =>
  materializeGraphView(view).nodes[id]?.x;

describe("useStableGraphLayout worker protocol", () => {
  const r1 = makeRevision("r1");
  const r2 = makeRevision("r2", "r1");
  const r3 = makeRevision("r3", "r2");

  it("keeps a separate layout per mounted hook on one worker, and frees one on unmount", async () => {
    const worker = installWorker();
    const x1 = makeRevision("x1");
    const x2 = makeRevision("x2", "x1");
    const x3 = makeRevision("x3", "x2");
    const a = renderLayout([r1]);
    const b = renderLayout([x1, x2]);
    await waitFor(() => expect(worker.builds()).toHaveLength(2));
    const [sessionA, sessionB] = worker.builds().map((build) => build.session);
    expect(sessionA).not.toBe(sessionB);
    await act(async () => worker.answer());
    expect(revisionNodeIds(a.result.current)).toEqual(["r1"]);
    expect(revisionNodeIds(b.result.current)).toEqual(["x1", "x2"]);

    // Both send deltas in the same worker task: neither resets the other.
    a.rerender({ revisions: [r1, r2] });
    b.rerender({ revisions: [x1, x2, x3] });
    await waitFor(() => expect(worker.builds()).toHaveLength(4));
    await act(async () => worker.answer());
    expect(revisionNodeIds(a.result.current)).toEqual(["r1", "r2"]);
    expect(revisionNodeIds(b.result.current)).toEqual(["x1", "x2", "x3"]);
    expect(
      worker
        .builds()
        .slice(2)
        .map((build) => build.reset)
    ).toEqual([false, false]);
    expect(worker.responses.map((response) => response.type)).not.toContain(
      "resync"
    );

    const bView = b.result.current;
    a.unmount();
    expect(worker.disposed()).toEqual([sessionA]);
    await act(async () => worker.answer());
    expect(b.result.current).toBe(bView);

    b.rerender({ revisions: [x1, x2] });
    await waitFor(() => expect(worker.builds()).toHaveLength(5));
    await act(async () => worker.answer());
    expect(worker.builds()[4]).toMatchObject({
      session: sessionB,
      reset: false,
    });
    expect(revisionNodeIds(b.result.current)).toEqual(["x1", "x2"]);
    expect(worker.responses.map((response) => response.type)).not.toContain(
      "resync"
    );
  });

  it("sends only the newest of a burst of updates while a build runs", async () => {
    const worker = installWorker();
    const revisions = Array.from({ length: 6 }, (_, i) =>
      makeRevision(`r${i}`, i ? `r${i - 1}` : "")
    );
    const { result, rerender } = renderLayout(revisions.slice(0, 1));
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    for (let n = 2; n <= revisions.length; n++) {
      rerender({ revisions: revisions.slice(0, n) });
    }
    expect(worker.builds()).toHaveLength(1);

    await act(async () => worker.answer());
    expect(revisionNodeIds(result.current)).toEqual(["r0"]);
    expect(worker.builds()).toHaveLength(2);
    expect(worker.builds()[1]).toMatchObject({ reset: false });

    await act(async () => worker.answer());
    expect(revisionNodeIds(result.current)).toEqual(
      revisions.map((revision) => revision.revision)
    );
    expect(worker.builds()).toHaveLength(2);
  });

  it("resets only from the newest request when an older one needs a resync", async () => {
    const worker = installWorker();
    const { result, rerender } = renderLayout([r1]);
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    await act(async () => worker.answer());

    worker.holdResponses = true;
    rerender({ revisions: [r1, r2] });
    await waitFor(() => expect(worker.builds()).toHaveLength(2));
    const older = worker.builds()[1];
    // The worker no longer holds the position version this build names.
    older.previousPositions = { version: -2 };
    await act(async () => worker.answer());
    expect(worker.held).toMatchObject([{ id: older.id, type: "resync" }]);

    // Same length, so it applies at once instead of as throttled growth.
    const r2b = makeRevision("r2b", "r1");
    rerender({ revisions: [r1, r2b] });
    await act(async () => worker.release(older.id));
    for (let round = 0; round < 4; round++) {
      await act(async () => worker.answer());
      for (const { id } of [...worker.held]) {
        await act(async () => worker.release(id));
      }
    }

    expect(revisionNodeIds(result.current)).toEqual(["r1", "r2b"]);
    expect(worker.builds().map((build) => build.reset)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("falls back in-thread to the latest data when the worker crashes with a build queued", async () => {
    const worker = installWorker();
    const { result, rerender } = renderLayout([r1]);
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    await act(async () => worker.answer());
    expect(result.current.source).toBe("worker");

    rerender({ revisions: [r1, r2, r3] });
    await waitFor(() => expect(worker.builds()).toHaveLength(2));
    await act(async () => worker.onerror?.({ message: "crashed" }));
    await waitFor(() => expect(result.current.source).toBe("thread"));

    // The same sequence built in-thread from the start.
    setGraphLayoutWorkerFactory(null);
    const reference = renderLayout([r1]);
    reference.rerender({ revisions: [r1, r2, r3] });
    expect(materializeGraphView(result.current)).toStrictEqual(
      materializeGraphView(reference.result.current)
    );
    expect(revisionNodeIds(result.current)).toEqual(["r1", "r2", "r3"]);
  });

  it("ignores a build answered after unmount and frees its session", async () => {
    const worker = installWorker();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let renders = 0;
    const { unmount } = renderLayout([r1], () => renders++);
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    const [build] = worker.builds();
    unmount();
    const rendersAtUnmount = renders;

    await act(async () => worker.answer());
    expect(worker.responses).toMatchObject([{ type: "layout", id: build.id }]);
    expect(renders).toBe(rendersAtUnmount);
    expect(worker.disposed()).toEqual([build.session]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("builds on the retained position version without resending positions", async () => {
    const worker = installWorker();
    const { result, rerender } = renderLayout([r1]);
    await waitFor(() => expect(worker.builds()).toHaveLength(1));
    await act(async () => worker.answer());
    const firstVersion = result.current.version;
    const r1X = xOf(result.current, "r1");

    rerender({ revisions: [r1, r2] });
    await waitFor(() => expect(worker.builds()).toHaveLength(2));
    await act(async () => worker.answer());

    expect(worker.builds()[1].previousPositions).toEqual({
      version: firstVersion,
    });
    expect(worker.builds()).toHaveLength(2);
    expect(worker.responses.map((response) => response.type)).toEqual([
      "layout",
      "layout",
    ]);
    expect(revisionNodeIds(result.current)).toEqual(["r1", "r2"]);
    expect(xOf(result.current, "r1")).toBe(r1X);
  });
});
