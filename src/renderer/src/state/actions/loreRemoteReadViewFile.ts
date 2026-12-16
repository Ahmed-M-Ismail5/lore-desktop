// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Reads a named view file's content before any local clone exists, so it
// can be forwarded as `viewRules` the same way a tree-driven selection is
// (see serializeViewFilterSelections). A named view is a snapshot copied at
// apply time, not a live reference to the repository's file.

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import {
  MAX_VIEW_FILE_BYTES,
  MAX_VIEW_RULES,
  splitViewFileContent,
} from "@shared/viewFileRules";
import { ulid } from "ulid";

import { withRemoteTreeSession } from "./loreRemoteTreeSession";

import type { RemoteTreeConfig } from "./loreRemoteTreeSession";
import type {
  LoreRevisionTreeNodeInfoArgs,
  LoreStorageGetArgs,
} from "@lore-vcs/sdk/types/args";
import type {
  LoreRevisionTreeNodeInfoEventData,
  LoreStorageGetDataEventData,
  LoreStorageGetItemCompleteEventData,
} from "@lore-vcs/sdk/types/events";

export interface RemoteReadViewFileRequest extends RemoteTreeConfig {
  nodeId: number;
}

// storageGet may stream content as more than one fragment (each carrying its
// own offset); growing a plain array and sorting by offset avoids assuming
// delivery order, at the file sizes a view file is capped to (1MB, see
// writeViewFile).
function assembleBytes(
  parts: ReadonlyArray<{ offset: number; bytes: Uint8Array }>
): Uint8Array {
  const sorted = [...parts].sort((a, b) => a.offset - b.offset);
  const total = sorted.reduce((sum, part) => sum + part.bytes.length, 0);
  const out = new Uint8Array(total);
  for (const part of sorted) out.set(part.bytes, part.offset);
  return out;
}

// Returns the file's lines as rules ready for `viewRules`.
export const loreRemoteReadViewFile = createAsyncThunk<
  string[],
  RemoteReadViewFileRequest
>("lore/remoteReadViewFile", async ({ nodeId, ...config }) =>
  withRemoteTreeSession(config, async ({ storeHandleId, treeHandleId }) => {
    let address: LoreRevisionTreeNodeInfoEventData["address"] | undefined;
    let reportedSize = 0;
    await awaitLoreInvoke<LoreRevisionTreeNodeInfoArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "revisionTreeNodeInfo",
        repositoryPath: "",
        loreLibArgs: { handle: { handleId: treeHandleId }, nodeId },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.REVISION_TREE_NODE_INFO) {
          const info = event.data as LoreRevisionTreeNodeInfoEventData;
          address = info.address;
          reportedSize = info.size;
        }
      },
      errorFallback: "Failed to read the view file's metadata",
    });
    if (!address) {
      throw new Error("revisionTreeNodeInfo did not report a content address");
    }
    if (reportedSize > MAX_VIEW_FILE_BYTES) {
      throw new Error(
        `The view file is over the ${MAX_VIEW_FILE_BYTES}-byte limit`
      );
    }

    let parts: Array<{ offset: number; bytes: Uint8Array }> = [];
    let receivedBytes = 0;
    let isOversized = false;
    // The reported size is only the store's claim, so the read itself is
    // bounded (one byte past the cap, enough to detect an oversized file) and
    // the cap is checked again on what arrives.
    const abortOversized = new AbortController();
    let itemError: { errorCode: number; message: string } | undefined;
    try {
      await awaitLoreInvoke<LoreStorageGetArgs>({
        resolveOnComplete: true,
        signal: abortOversized.signal,
        args: {
          commandId: ulid(),
          loreLibCall: "storageGet",
          repositoryPath: "",
          loreLibArgs: {
            handle: { handleId: storeHandleId },
            items: [
              {
                id: 0,
                partition: config.repository,
                address,
                offset: 0,
                length: MAX_VIEW_FILE_BYTES + 1,
                // false: one reassembled GET_DATA rather than per-fragment
                // streaming; the bounded length caps that buffer. Zero-initialized dataOut selects event-based
                // GET_DATA delivery instead of a synchronous write-through.
                streaming: false,
                localCache: false,
                dataOut: { ptr: new Uint8Array(0), len: 0 },
              },
            ],
          },
        },
        onEvent: (event) => {
          if (event.tag === LoreEventTag.STORAGE_GET_DATA) {
            if (isOversized) return;
            const data = event.data as LoreStorageGetDataEventData;
            receivedBytes += data.bytes.length;
            if (receivedBytes > MAX_VIEW_FILE_BYTES) {
              isOversized = true;
              parts = [];
              abortOversized.abort();
              return;
            }
            parts.push({ offset: data.offset, bytes: data.bytes });
          } else if (event.tag === LoreEventTag.STORAGE_GET_ITEM_COMPLETE) {
            const data = event.data as LoreStorageGetItemCompleteEventData;
            if (data.error.errorCode !== LoreErrorCode.NONE) {
              itemError = data.error;
            }
          }
        },
        errorFallback: "Failed to read the view file's content",
      });
    } catch (err) {
      if (!isOversized) throw err;
    }
    if (isOversized) {
      throw new Error(
        `The view file is over the ${MAX_VIEW_FILE_BYTES}-byte limit`
      );
    }
    if (itemError) {
      throw new Error(
        itemError.message ||
          `Failed to read the view file (error ${itemError.errorCode})`
      );
    }

    const content = new TextDecoder("utf-8").decode(assembleBytes(parts));
    const rules = splitViewFileContent(content);
    if (rules.length > MAX_VIEW_RULES) {
      throw new Error(
        `The view file has ${rules.length} rules, over the ${MAX_VIEW_RULES} limit`
      );
    }
    return rules;
  })
);
