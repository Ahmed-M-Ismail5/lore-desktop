// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type {
  GraphLayout,
  GraphLayoutArgs,
  GraphLayoutRequest,
  GraphLayoutResponse,
} from "./graphLayoutWorkerHost";

export interface GraphLayoutWorkerLike {
  onmessage: ((event: { data: GraphLayoutResponse }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  postMessage(message: GraphLayoutRequest): void;
  terminate(): void;
}

export interface GraphLayoutClient {
  // Resolves null when a newer build superseded this one.
  build(args: GraphLayoutArgs): Promise<GraphLayout | null>;
  dispose(): void;
  isBroken(): boolean;
}

interface Job {
  args: GraphLayoutArgs;
  resolve: (layout: GraphLayout | null) => void;
  reject: (err: Error) => void;
}

// One build runs at a time; builds requested meanwhile collapse into the
// latest, since each one replaces the layout before it.
export function createGraphLayoutClient(
  createWorker: () => GraphLayoutWorkerLike
): GraphLayoutClient {
  const worker = createWorker();
  let nextId = 0;
  let running: (Job & { id: number }) | null = null;
  let waiting: Job | null = null;
  let broken: Error | null = null;

  const startWaiting = () => {
    if (running || !waiting || broken) return;
    const job = waiting;
    waiting = null;
    running = { ...job, id: nextId++ };
    try {
      worker.postMessage({ id: running.id, args: job.args });
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const fail = (err: Error) => {
    broken = err;
    running?.reject(err);
    waiting?.reject(err);
    running = null;
    waiting = null;
  };

  worker.onmessage = (event) => {
    const response = event.data;
    if (!running || running.id !== response.id) return;
    const job = running;
    running = null;
    if ("error" in response) job.reject(new Error(response.error));
    else job.resolve(response.layout);
    startWaiting();
  };
  worker.onerror = (event) => {
    fail(
      new Error(
        (event as { message?: string } | null)?.message ??
          "Layout worker failed"
      )
    );
  };

  return {
    build(args) {
      if (broken) return Promise.reject(broken);
      return new Promise((resolve, reject) => {
        waiting?.resolve(null);
        waiting = { args, resolve, reject };
        startWaiting();
      });
    },
    isBroken: () => broken !== null,
    dispose() {
      fail(new Error("Layout worker disposed"));
      worker.terminate();
    },
  };
}

export type GraphLayoutWorkerFactory = () => GraphLayoutWorkerLike;

// Points at the emitted `.js` worker so published `dist` builds resolve a
// shipped asset; Vite also resolves `./graphLayoutWorker.js` to the `.ts`
// source in dev. Hosts with a custom bundler can override via
// `setGraphLayoutWorkerFactory`.
const defaultWorkerFactory: GraphLayoutWorkerFactory = () =>
  new Worker(new URL("./graphLayoutWorker.js", import.meta.url), {
    type: "module",
  }) as unknown as GraphLayoutWorkerLike;

let workerFactory: GraphLayoutWorkerFactory | null = defaultWorkerFactory;
let shared: GraphLayoutClient | null | undefined;

// Hosts that bundle their own worker supply it here; null forces in-thread.
export function setGraphLayoutWorkerFactory(
  factory: GraphLayoutWorkerFactory | null
): void {
  shared?.dispose();
  shared = undefined;
  workerFactory = factory;
}

// Null without Worker support (jsdom, unit tests) or when creating it throws.
export function getGraphLayoutClient(): GraphLayoutClient | null {
  // A worker that failed stays off for the session: its builds now run in-thread.
  if (shared?.isBroken()) shared = null;
  if (shared !== undefined) return shared;
  shared = null;
  if (typeof Worker === "undefined" || !workerFactory) return shared;
  try {
    shared = createGraphLayoutClient(workerFactory);
  } catch {
    shared = null;
  }
  return shared;
}
