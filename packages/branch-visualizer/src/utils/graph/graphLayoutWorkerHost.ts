// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { buildGraphLayout } from "./graphLayout";

export type GraphLayoutArgs = Parameters<typeof buildGraphLayout>;
export type GraphLayout = ReturnType<typeof buildGraphLayout>;

export interface GraphLayoutRequest {
  id: number;
  args: GraphLayoutArgs;
}

export type GraphLayoutResponse =
  | { id: number; layout: GraphLayout }
  | { id: number; error: string };

export function answerGraphLayoutRequest(
  request: GraphLayoutRequest
): GraphLayoutResponse {
  try {
    return { id: request.id, layout: buildGraphLayout(...request.args) };
  } catch (err) {
    return {
      id: request.id,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface WorkerScope {
  onmessage: ((event: { data: GraphLayoutRequest }) => void) | null;
  postMessage(message: GraphLayoutResponse): void;
}

export function attachGraphLayoutWorkerHost(scope: WorkerScope): void {
  scope.onmessage = (event) => {
    scope.postMessage(answerGraphLayoutRequest(event.data));
  };
}
