// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { attachGraphLayoutWorkerHost } from "../graphLayoutWorkerHost";

import type { GraphLayoutWorkerLike } from "../graphLayoutClient";
import type {
  GraphLayoutRequest,
  GraphLayoutResponse,
} from "../graphLayoutWorkerHost";

// Runs the real worker host in-process. Responses cross through
// structuredClone with the host's transfer list, as they would between threads.
export class FakeWorker implements GraphLayoutWorkerLike {
  onmessage: GraphLayoutWorkerLike["onmessage"] = null;
  onerror: GraphLayoutWorkerLike["onerror"] = null;
  requests: GraphLayoutRequest[] = [];
  responses: GraphLayoutResponse[] = [];
  terminated = false;
  // While set, responses wait in `held` until `release` delivers them, in
  // any order.
  holdResponses = false;
  held: GraphLayoutResponse[] = [];
  private inbox: GraphLayoutRequest[] = [];
  private scope = {
    onmessage: null as ((event: { data: GraphLayoutRequest }) => void) | null,
    postMessage: (message: GraphLayoutResponse, transfer?: Transferable[]) => {
      const data = structuredClone(message, { transfer });
      this.responses.push(data);
      if (this.holdResponses) this.held.push(data);
      else this.onmessage?.({ data });
    },
  };
  constructor() {
    attachGraphLayoutWorkerHost(this.scope);
  }
  builds() {
    return this.requests.filter((request) => request.type === "build");
  }
  disposed() {
    return this.requests.flatMap((request) =>
      request.type === "dispose" ? [request.session] : []
    );
  }
  async release(id: number) {
    const index = this.held.findIndex((response) => response.id === id);
    if (index < 0) throw new Error(`No held response for request ${id}`);
    const [data] = this.held.splice(index, 1);
    this.onmessage?.({ data });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  postMessage(message: GraphLayoutRequest) {
    this.requests.push(structuredClone(message));
    this.inbox.push(this.requests[this.requests.length - 1]);
  }
  terminate() {
    this.terminated = true;
  }
  // Delivers queued messages up to and including the `builds`-th build, in
  // one task, then lets the host drain them.
  async answer(builds = Infinity) {
    let delivered = 0;
    while (this.inbox.length > 0 && delivered < builds) {
      const message = this.inbox.shift() as GraphLayoutRequest;
      if (message.type === "build") delivered++;
      this.scope.onmessage?.({ data: message });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
