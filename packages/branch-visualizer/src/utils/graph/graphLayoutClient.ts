// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ILayoutBuildMessage, TLayoutResponse } from "./graphLayoutEngine";
import type {
  GraphLayoutRequest,
  GraphLayoutResponse,
} from "./graphLayoutWorkerHost";

export interface GraphLayoutWorkerLike {
  onmessage: ((event: { data: GraphLayoutResponse }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  postMessage(message: GraphLayoutRequest): void;
  terminate(): void;
}

type TBuildResult = Exclude<TLayoutResponse, { type: "superseded" | "error" }>;

type TPrepareBuild = () => Omit<ILayoutBuildMessage, "id">;

export interface GraphLayoutClient {
  // `prepare` runs when the build is posted, so its delta is computed against
  // the last sent message. Resolves null when a newer build superseded this
  // one before it ran.
  build(session: number, prepare: TPrepareBuild): Promise<TBuildResult | null>;
  markApplied(session: number, version: number): void;
  // Frees the session's state in the worker.
  release(session: number): void;
  dispose(): void;
  isBroken(): boolean;
}

interface Job {
  resolve: (result: TBuildResult | null) => void;
  reject: (err: Error) => void;
}

interface Waiting extends Job {
  prepare: TPrepareBuild;
}

// Per session, one build runs in the worker and the newest later one waits
// here unsent, so a long build cannot pile up cloned deltas in the worker's
// queue. The worker still collapses builds that sessions queue together.
export function createGraphLayoutClient(
  createWorker: () => GraphLayoutWorkerLike
): GraphLayoutClient {
  const worker = createWorker();
  let nextId = 0;
  const pending: Record<number, Job & { session: number }> = {};
  const inFlight: Record<number, number | undefined> = {};
  const waiting: Record<number, Waiting | undefined> = {};
  let broken: Error | null = null;

  // The worker holds every session's revisions, so a client that stops
  // using it (a failed post included) must terminate it to free them.
  const fail = (err: Error) => {
    if (!broken) {
      broken = err;
      worker.terminate();
    }
    for (const id of Object.keys(pending)) {
      pending[Number(id)].reject(err);
      delete pending[Number(id)];
    }
    for (const session of Object.keys(waiting)) {
      waiting[Number(session)]?.reject(err);
      delete waiting[Number(session)];
    }
  };

  const post = (message: GraphLayoutRequest) => {
    try {
      worker.postMessage(message);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const start = (session: number, job: Waiting) => {
    let message: Omit<ILayoutBuildMessage, "id">;
    try {
      message = job.prepare();
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const id = nextId++;
    pending[id] = { resolve: job.resolve, reject: job.reject, session };
    inFlight[session] = id;
    post({ ...message, id });
  };

  worker.onmessage = (event) => {
    const response = event.data;
    const job = pending[response.id];
    if (!job) return;
    delete pending[response.id];
    if (inFlight[job.session] === response.id) {
      delete inFlight[job.session];
      const next = waiting[job.session];
      delete waiting[job.session];
      if (next && !broken) start(job.session, next);
    }
    if (response.type === "error") job.reject(new Error(response.error));
    else job.resolve(response.type === "superseded" ? null : response);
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
    build(session, prepare) {
      if (broken) return Promise.reject(broken);
      return new Promise<TBuildResult | null>((resolve, reject) => {
        const job = { prepare, resolve, reject };
        if (inFlight[session] === undefined) {
          start(session, job);
          return;
        }
        waiting[session]?.resolve(null);
        waiting[session] = job;
      });
    },
    markApplied(session, version) {
      if (!broken) post({ type: "applied", session, version });
    },
    release(session) {
      waiting[session]?.resolve(null);
      delete waiting[session];
      if (!broken) post({ type: "dispose", session });
    },
    isBroken: () => broken !== null,
    dispose() {
      fail(new Error("Layout worker disposed"));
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
