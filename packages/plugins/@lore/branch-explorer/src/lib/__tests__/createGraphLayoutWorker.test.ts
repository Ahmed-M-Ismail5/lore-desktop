// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createBlobModuleWorker,
  createGraphLayoutWorker,
} from "../createGraphLayoutWorker";

import type { GraphLayoutWorkerLike } from "@lore-vcs/branch-visualizer";

const RENDERER_HTML = path.resolve(process.cwd(), "src/renderer/index.html");

function workerSrcSources(): string[] {
  const csp =
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(
      readFileSync(RENDERER_HTML, "utf8")
    )?.[1] ?? "";
  const directive = csp
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .find(([name]) => name === "worker-src");
  return directive ? directive.slice(1) : [];
}

// Applies the two checks Chromium makes when the packaged renderer (a file://
// document) starts a worker for a plugin page served from urc-plugin://: the
// script must be same-origin with the document, which a plugin's own URL
// never is, and the scheme must pass the renderer CSP's worker-src. Either
// failure arrives as an error event, as it does in Electron.
class RendererWorker {
  static created: string[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  private readonly allowed: boolean;

  constructor(url: string | URL, options?: { type?: string }) {
    const href = String(url);
    RendererWorker.created.push(href);
    const scheme = new URL(href).protocol;
    this.allowed =
      scheme === "blob:" &&
      workerSrcSources().includes("blob:") &&
      options?.type === "module";
    if (!this.allowed) {
      queueMicrotask(() => this.onerror?.({ message: "" }));
    }
  }

  postMessage(message: { id: number }) {
    if (!this.allowed) return;
    queueMicrotask(() =>
      this.onmessage?.({ data: { id: message.id, layout: { nodes: {} } } })
    );
  }

  terminated = false;
  terminate() {
    this.terminated = true;
  }
}

const stubRenderer = () => {
  RendererWorker.created = [];
  const fetchMock = vi.fn(async () => new Response("self.onmessage = null;"));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("Worker", RendererWorker);
  return fetchMock;
};

// The layout client marks itself broken, and builds move to the main thread
// for the session, on the first error event; a reply means the worker ran.
const roundTrip = (worker: GraphLayoutWorkerLike) =>
  new Promise<unknown>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = (event) =>
      reject(new Error((event as { message?: string }).message || "error"));
    worker.postMessage({ id: 1, args: [[], [], null] });
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createGraphLayoutWorker", () => {
  it("starts the layout worker instead of falling back to the main thread", async () => {
    const fetchMock = stubRenderer();

    await expect(roundTrip(createGraphLayoutWorker())).resolves.toEqual({
      id: 1,
      layout: { nodes: {} },
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(
      /\/workers\/graphLayoutWorker\.js$/
    );
    expect(RendererWorker.created).toHaveLength(1);
    expect(RendererWorker.created[0]).toMatch(/^blob:/);
  });

  it("reports an error when the worker script cannot be fetched", async () => {
    stubRenderer();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 }))
    );
    const worker = createBlobModuleWorker(
      "urc-plugin://plugins/%40lore%2Fbranch-explorer/dist/workers/graphLayoutWorker.js"
    );

    await expect(roundTrip(worker)).rejects.toThrow("404");
    expect(RendererWorker.created).toHaveLength(0);
  });

  it("does not start a worker once terminated before the script loads", async () => {
    stubRenderer();
    const worker = createBlobModuleWorker("urc-plugin://plugins/x/w.js");
    worker.terminate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(RendererWorker.created).toHaveLength(0);
  });
});
