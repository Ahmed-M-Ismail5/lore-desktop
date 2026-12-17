// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { GraphLayoutEngine } from "./graphLayoutEngine";

import type {
  ILayoutBuildMessage,
  TLayoutRequest,
  TLayoutResponse,
} from "./graphLayoutEngine";

export type GraphLayoutRequest = TLayoutRequest;
export type GraphLayoutResponse = TLayoutResponse;

interface WorkerScope {
  onmessage: ((event: { data: GraphLayoutRequest }) => void) | null;
  postMessage(message: GraphLayoutResponse, transfer?: Transferable[]): void;
}

const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

// Messages queue until the next task, so requests that arrived during a build
// collapse: every delta applies in order (each builds on the one before), but
// only each session's newest build runs.
export function attachGraphLayoutWorkerHost(
  scope: WorkerScope,
  createEngine: () => GraphLayoutEngine = () => new GraphLayoutEngine()
): void {
  const engines: Record<number, GraphLayoutEngine | undefined> = {};
  let queue: GraphLayoutRequest[] = [];
  let scheduled = false;

  // A session's engine exists from its first reset until it is disposed.
  const engineFor = (message: ILayoutBuildMessage) => {
    if (message.reset) engines[message.session] ??= createEngine();
    return engines[message.session];
  };

  const drain = () => {
    scheduled = false;
    const messages = queue;
    queue = [];
    const lastBuild: Record<number, number> = {};
    messages.forEach((message, index) => {
      if (message.type === "build") lastBuild[message.session] = index;
    });
    messages.forEach((message, index) => {
      if (message.type === "applied") {
        engines[message.session]?.markApplied(message.version);
        return;
      }
      if (message.type === "dispose") {
        delete engines[message.session];
        return;
      }
      try {
        const engine = engineFor(message);
        if (!engine) {
          scope.postMessage({ type: "resync", id: message.id });
          return;
        }
        if (index !== lastBuild[message.session]) {
          scope.postMessage(
            engine.applyDelta(message)
              ? { type: "superseded", id: message.id }
              : { type: "resync", id: message.id }
          );
          return;
        }
        const { response, transfer } = engine.build(message);
        scope.postMessage(response, transfer);
      } catch (err) {
        scope.postMessage({
          type: "error",
          id: message.id,
          error: errorMessage(err),
        });
      }
    });
  };

  scope.onmessage = (event) => {
    queue.push(event.data);
    if (scheduled) return;
    scheduled = true;
    setTimeout(drain, 0);
  };
}
