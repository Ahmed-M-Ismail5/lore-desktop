// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk, SHOULD_AUTOBATCH } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";

import { childrenAt, fetchListingSpan, listingLimit } from "./listingLimit";

import type { RootState } from "../store";
import type { FsListing, FsListingOptions } from "@shared/fs";

export const filesTreeListDirectory = createAsyncThunk<
  FsListing & { relisted?: boolean },
  {
    hashId: string;
    path: string;
    level?: number;
    // Set to load the next page of an already-listed directory.
    offset?: number;
    operation?: string;
  },
  { fulfilledMeta: { [SHOULD_AUTOBATCH]: true } }
>(
  "filesTree/listDirectory",
  async (
    { hashId, path, level = 0, offset, operation: operationRef },
    { fulfillWithValue, getState }
  ) => {
    // A refresh re-lists every page already loaded, not just the first.
    const filesTree = (getState() as RootState).filesTree;
    const targetCount = listingLimit(
      filesTree.pagination?.[hashId],
      path,
      offset,
      filesTree.list?.[hashId]
    );
    const operation = fromOperationRef(operationRef);
    const fetchPage = (options: FsListingOptions) =>
      operation
        ? operation.ipc("getRepositoryFs", () =>
            window.api.getRepositoryFs(level, path, options)
          )
        : window.api.getRepositoryFs(level, path, options);
    const files: FsListing & { relisted?: boolean } = await fetchListingSpan(
      fetchPage,
      targetCount,
      offset
    );
    if (offset !== undefined) {
      // The directory shifted since the earlier pages (an insert or delete):
      // offset paging would skip or duplicate entries, so re-list from the top.
      const cached = childrenAt(filesTree.list?.[hashId], path) ?? [];
      const have: Record<string, true> = Object.create(null);
      for (const node of cached) have[node.relativePath] = true;
      const shifted =
        cached.length !== offset ||
        files.entries.some((node) => have[node.relativePath]);
      if (shifted) {
        const relisted = await fetchListingSpan(
          fetchPage,
          Math.max(offset + files.entries.length, cached.length)
        );
        return fulfillWithValue(
          { ...relisted, relisted: true },
          { [SHOULD_AUTOBATCH]: true }
        );
      }
    }
    return fulfillWithValue(files, { [SHOULD_AUTOBATCH]: true });
  }
);
