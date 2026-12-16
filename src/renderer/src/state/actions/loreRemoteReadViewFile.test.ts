// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { MAX_VIEW_FILE_BYTES, MAX_VIEW_RULES } from "@shared/viewFileRules";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRemoteReadViewFile } from "./loreRemoteReadViewFile";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REMOTE_URL = "https://lore.example.com/fortnite";
const REPOSITORY_ID = "repo-1";
const REVISION = "rev-1";
const NODE_ID = 51;
const ADDRESS = { hash: "deadbeef", context: "fortnite" };

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

function mockOpenSequence() {
  return async (options: AwaitLoreInvokeOptions<unknown>) => {
    const { loreLibCall } = options.args;
    if (loreLibCall === "storageOpen") {
      options.onEvent?.({
        tag: LoreEventTag.STORAGE_OPENED,
        data: { handleId: 11 },
      } as never);
      return { status: 0 };
    } else if (loreLibCall === "revisionTreeLoad") {
      options.onEvent?.({
        tag: LoreEventTag.REVISION_TREE_LOADED,
        data: { handleId: 22 },
      } as never);
      return { status: 0 };
    }
    return undefined;
  };
}

function mockNodeInfo(address: unknown = ADDRESS, size = 0) {
  return async (options: AwaitLoreInvokeOptions<unknown>) => {
    if (options.args.loreLibCall === "revisionTreeNodeInfo") {
      options.onEvent?.({
        tag: LoreEventTag.REVISION_TREE_NODE_INFO,
        data: { address, size },
      } as never);
      return { status: 0 };
    }
    return undefined;
  };
}

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("loreRemoteReadViewFile", () => {
  it("reads the content, splits on newlines, and drops blank lines", async () => {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        const info = await nodeInfo(options);
        if (info !== undefined) return info;
        if (options.args.loreLibCall === "storageGet") {
          const content = "frontend/*\nbackend/*\n\n";
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_DATA,
            data: {
              id: 0,
              address: ADDRESS,
              offset: 0,
              bytes: new TextEncoder().encode(content),
            },
          } as never);
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_ITEM_COMPLETE,
            data: {
              id: 0,
              address: ADDRESS,
              error: {
                errorCode: LoreErrorCode.NONE,
                message: "",
                traceLocations: [],
              },
            },
          } as never);
          return { status: 0 };
        }
        return { status: 0 };
      }
    );

    const action = await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRemoteReadViewFile.fulfilled.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.fulfilled.match(action)) return;
    expect(action.payload).toEqual(["frontend/*", "backend/*"]);
  });

  it("reassembles multi-fragment content by offset", async () => {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo();
    const firstHalf = new TextEncoder().encode("frontend/*\n");
    const secondHalf = new TextEncoder().encode("backend/*\n");
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        const info = await nodeInfo(options);
        if (info !== undefined) return info;
        if (options.args.loreLibCall === "storageGet") {
          // Deliver out of order to verify offset-based reassembly.
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_DATA,
            data: {
              id: 0,
              address: ADDRESS,
              offset: firstHalf.length,
              bytes: secondHalf,
            },
          } as never);
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_DATA,
            data: { id: 0, address: ADDRESS, offset: 0, bytes: firstHalf },
          } as never);
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_ITEM_COMPLETE,
            data: {
              id: 0,
              address: ADDRESS,
              error: {
                errorCode: LoreErrorCode.NONE,
                message: "",
                traceLocations: [],
              },
            },
          } as never);
          return { status: 0 };
        }
        return { status: 0 };
      }
    );

    const action = await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRemoteReadViewFile.fulfilled.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.fulfilled.match(action)) return;
    expect(action.payload).toEqual(["frontend/*", "backend/*"]);
  });

  it("rejects when revisionTreeNodeInfo never reports an address", async () => {
    const openSequence = mockOpenSequence();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        return { status: 0 };
      }
    );

    const action = await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.rejected.match(action)) return;
    expect(action.error.message).toBe(
      "revisionTreeNodeInfo did not report a content address"
    );
  });

  it("rejects with the per-item error when storageGet fails the item", async () => {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        const info = await nodeInfo(options);
        if (info !== undefined) return info;
        if (options.args.loreLibCall === "storageGet") {
          options.onEvent?.({
            tag: LoreEventTag.STORAGE_GET_ITEM_COMPLETE,
            data: {
              id: 0,
              address: ADDRESS,
              error: {
                errorCode: LoreErrorCode.ADDRESS_NOT_FOUND,
                message: "address not found",
                traceLocations: [],
              },
            },
          } as never);
          return { status: 0 };
        }
        return { status: 0 };
      }
    );

    const action = await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.rejected.match(action)) return;
    expect(action.error.message).toBe("address not found");
  });

  it("requests a single reassembled buffer via event-based GET_DATA delivery", async () => {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        const info = await nodeInfo(options);
        if (info !== undefined) return info;
        return { status: 0 };
      }
    );

    await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    const getCall = awaitLoreInvokeMock.mock.calls.find(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "storageGet"
    )?.[0] as AwaitLoreInvokeOptions<{
      items: Array<{
        partition: string;
        address: unknown;
        streaming: boolean;
        localCache: boolean;
        dataOut: { ptr: Uint8Array; len: number };
      }>;
    }>;

    expect(getCall.args.loreLibArgs.items).toEqual([
      {
        id: 0,
        partition: REPOSITORY_ID,
        address: ADDRESS,
        offset: 0,
        length: MAX_VIEW_FILE_BYTES + 1,
        streaming: false,
        localCache: false,
        dataOut: { ptr: new Uint8Array(0), len: 0 },
      },
    ]);
  });

  function runWithGet(
    deliver: (options: AwaitLoreInvokeOptions<unknown>) => void
  ) {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const opened = await openSequence(options);
        if (opened !== undefined) return opened;
        const info = await nodeInfo(options);
        if (info !== undefined) return info;
        if (options.args.loreLibCall === "storageGet") {
          deliver(options);
          if (options.signal?.aborted) throw new Error("aborted");
          return { status: 0 };
        }
        return { status: 0 };
      }
    );
    return loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);
  }

  it("rejects once streamed bytes pass the cap, ignores later chunks, and aborts the read", async () => {
    let signal: AbortSignal | undefined;
    const action = await runWithGet((options) => {
      signal = options.signal;
      const half = new Uint8Array(MAX_VIEW_FILE_BYTES / 2 + 1).fill(97);
      for (let i = 0; i < 3; i++) {
        options.onEvent?.({
          tag: LoreEventTag.STORAGE_GET_DATA,
          data: {
            id: 0,
            address: ADDRESS,
            offset: i * half.length,
            bytes: half,
          },
        } as never);
      }
    });

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.rejected.match(action)) return;
    expect(action.error.message).toContain(`${MAX_VIEW_FILE_BYTES}-byte limit`);
    expect(signal?.aborted).toBe(true);
  });

  it("rejects an oversized stream even when the reported size is small", async () => {
    const action = await runWithGet((options) => {
      options.onEvent?.({
        tag: LoreEventTag.STORAGE_GET_DATA,
        data: {
          id: 0,
          address: ADDRESS,
          offset: 0,
          bytes: new Uint8Array(MAX_VIEW_FILE_BYTES + 1).fill(97),
        },
      } as never);
    });

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
  });

  it("rejects a reported size over the cap without reading content", async () => {
    const openSequence = mockOpenSequence();
    const nodeInfo = mockNodeInfo(ADDRESS, MAX_VIEW_FILE_BYTES + 1);
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) =>
        (await openSequence(options)) ??
        (await nodeInfo(options)) ?? { status: 0 }
    );
    const action = await loreRemoteReadViewFile({
      remoteUrl: REMOTE_URL,
      repository: REPOSITORY_ID,
      revision: REVISION,
      nodeId: NODE_ID,
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
          options.args.loreLibCall === "storageGet"
      )
    ).toBe(false);
  });

  it("accepts content exactly at the byte cap", async () => {
    const action = await runWithGet((options) => {
      options.onEvent?.({
        tag: LoreEventTag.STORAGE_GET_DATA,
        data: {
          id: 0,
          address: ADDRESS,
          offset: 0,
          bytes: new Uint8Array(MAX_VIEW_FILE_BYTES).fill(97),
        },
      } as never);
    });

    expect(loreRemoteReadViewFile.fulfilled.match(action)).toBe(true);
  });

  it("rejects content with more rules than the cap", async () => {
    const content = Array.from(
      { length: MAX_VIEW_RULES + 1 },
      (_, i) => `r${i}`
    ).join("\n");
    const action = await runWithGet((options) => {
      options.onEvent?.({
        tag: LoreEventTag.STORAGE_GET_DATA,
        data: {
          id: 0,
          address: ADDRESS,
          offset: 0,
          bytes: new TextEncoder().encode(content),
        },
      } as never);
    });

    expect(loreRemoteReadViewFile.rejected.match(action)).toBe(true);
    if (!loreRemoteReadViewFile.rejected.match(action)) return;
    expect(action.error.message).toContain(`${MAX_VIEW_RULES} limit`);
  });
});
