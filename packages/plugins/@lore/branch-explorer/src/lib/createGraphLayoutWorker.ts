// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { GraphLayoutWorkerLike } from "@lore-vcs/branch-visualizer";

type LayoutRequest = Parameters<GraphLayoutWorkerLike["postMessage"]>[0];

// Packaged builds load this page from urc-plugin:// into a file:// document,
// and a worker script must be same-origin with the document, so
// `new Worker(urc-plugin://...)` fails (an error event, not a throw). A blob
// URL takes the document's origin; the worker bundle has no imports, so its
// fetched source runs as is. Needs `worker-src blob:` in the renderer CSP.
export function createBlobModuleWorker(
  scriptUrl: URL | string
): GraphLayoutWorkerLike {
  let worker: Worker | null = null;
  let terminated = false;
  const queued: LayoutRequest[] = [];

  const proxy: GraphLayoutWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      if (worker) worker.postMessage(message);
      else queued.push(message);
    },
    terminate() {
      terminated = true;
      queued.length = 0;
      worker?.terminate();
    },
  };

  const reportError = (err: unknown) => {
    proxy.onerror?.({
      message: err instanceof Error ? err.message : String(err),
    });
  };

  void (async () => {
    try {
      const response = await fetch(scriptUrl);
      if (!response.ok) {
        throw new Error(`Layout worker fetch failed: ${response.status}`);
      }
      const source = await response.text();
      if (terminated) return;
      const blobUrl = URL.createObjectURL(
        new Blob([source], { type: "text/javascript" })
      );
      const created = new Worker(blobUrl, { type: "module" });
      // Revoked once the worker has answered or failed, since revoking right
      // after construction can race the worker's own fetch of the blob.
      let revoked = false;
      const revoke = () => {
        if (revoked) return;
        revoked = true;
        URL.revokeObjectURL(blobUrl);
      };
      created.onmessage = (event) => {
        revoke();
        proxy.onmessage?.(event);
      };
      created.onerror = (event) => {
        revoke();
        proxy.onerror?.(event);
      };
      worker = created;
      for (const message of queued.splice(0)) created.postMessage(message);
    } catch (err) {
      reportError(err);
    }
  })();

  return proxy;
}

export const createGraphLayoutWorker = (): GraphLayoutWorkerLike =>
  createBlobModuleWorker(
    new URL("../workers/graphLayoutWorker.js", import.meta.url)
  );
