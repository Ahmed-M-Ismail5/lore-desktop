// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { MAX_LISTING_PAGE_SIZE } from "@shared/fs";

import { listingKey } from "./listingKey";
import { childrenAt, fetchListingSpan, listingLimit } from "./listingLimit";
import { setDirectoryListings } from "../slices/filesTreeSlice";

import type { SetDirectoryListing } from "../slices/filesTreeSlice";
import type { RootState } from "../store";
import type { FsListing, FsListingOptions, FsNode } from "@shared/fs";

// Caps how many directory listings are in flight at once.
//
// Measured on a large-repository repro (552 directories, 50k files, warm cache):
// throughput plateaus at ~8 concurrent listings and is flat from there to 256
// (220 ms vs 228 ms), whatever the main process's UV_THREADPOOL_SIZE. That was
// when readDirTree awaited an lstat per entry, so a listing held one pool slot
// at a time; it now takes plain files' and folders' types from one readdir, and
// the plateau has not been re-measured since.
//
// So this value is headroom rather than throughput tuning. It is kept well
// above the plateau because the measurement is fs-only and excludes the
// Electron IPC round trip per listing, which raises the useful concurrency.
// What the bound actually buys is a ceiling on queued IPC traffic and
// in-flight listing memory, not speed.
const MAX_CONCURRENT_LISTINGS = 64;

export type DirectoryListingsResult = {
  // Directories whose read failed. Non-empty means the committed tree is
  // missing those subtrees, which only the caller can judge: see the failure
  // policy note on the thunk.
  failedPaths: string[];
};

function normalize(path: string): string {
  const collapsed = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const withSlash = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  return withSlash.length > 1 && withSlash.endsWith("/")
    ? withSlash.slice(0, -1)
    : withSlash;
}

function depthOf(path: string): number {
  if (path === "/") return 0;
  let count = 0;
  for (let i = 0; i < path.length; i++) {
    if (path[i] === "/") count++;
  }
  return count;
}

function parentOf(path: string): string | null {
  if (path === "/") return null;
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}

function hasMissingChild(
  present: Record<string, true>,
  required: string[]
): boolean {
  return required.some((relPath) => !present[relPath]);
}

// Loads many directories and commits them in a single store mutation: one
// dispatch per directory invalidates the expensive file-tree selector each time.
//
// Failure policy is split, because the two callers disagree on what a missing
// directory means. A partial failure resolves with the failed paths rather than
// rejecting — a directory can vanish between a watcher event and this read, and
// aborting would discard the whole batch — so repositoryFsMiddleware can ignore
// it while the submit flow, which needs a complete tree before the user stages
// and commits against it, acts on `failedPaths`. Total failure still rejects.
export const filesTreeListDirectories = createAsyncThunk<
  DirectoryListingsResult,
  {
    hashId: string;
    paths: string[];
    // Entries (changed files, a navigation target and its ancestors) that must
    // be present in their parent's listing; truncated parents are paged forward.
    requiredPaths?: string[];
    operation?: string;
  }
>("filesTree/listDirectories", async (args, thunkApi) => {
  const { hashId, paths, requiredPaths = [], operation: operationRef } = args;
  const operation = fromOperationRef(operationRef);
  // Shallowest first: the reducer drops a listing whose parent isn't grafted yet.
  const ordered = [...new Set(paths.map(normalize))].sort((a, b) => {
    const depth = depthOf(a) - depthOf(b);
    return depth !== 0 ? depth : a.localeCompare(b);
  });

  if (ordered.length === 0 && requiredPaths.length === 0) {
    return { failedPaths: [] };
  }

  // A worker pool rather than fixed chunks, so one slow directory doesn't idle
  // the other slots. Results land by index to keep the shallowest-first order.
  // Unset entry = failed read.
  const filesTreeState = (thunkApi.getState() as RootState).filesTree;
  const progress = filesTreeState.pagination?.[hashId];
  const fetchPage = (path: string, options: FsListingOptions) =>
    operation
      ? operation.ipc("getRepositoryFs", () =>
          window.api.getRepositoryFs(0, path, options)
        )
      : window.api.getRepositoryFs(0, path, options);

  const results: (FsListing | undefined)[] = new Array(ordered.length);
  let next = 0;
  const worker = async () => {
    while (next < ordered.length) {
      const index = next++;
      try {
        const path = ordered[index];
        const targetCount = listingLimit(
          progress,
          path,
          undefined,
          filesTreeState.list?.[hashId]
        );
        results[index] = await fetchListingSpan(
          (options) => fetchPage(path, options),
          targetCount
        );
      } catch {
        // Reported via failedPaths below.
      }
    }
  };
  // No dispatch inside the workers, so React never re-renders mid-load.
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_CONCURRENT_LISTINGS, ordered.length) },
      worker
    )
  );

  const requiredByParent: Record<string, string[]> = Object.create(null);
  const indexByPath: Record<string, number> = Object.create(null);
  for (let i = 0; i < ordered.length; i++) {
    indexByPath[ordered[i]] = i;
    const parent = parentOf(ordered[i]);
    if (parent) {
      (requiredByParent[parent] ??= []).push(listingKey(ordered[i]));
    }
  }

  // If a parent is truncated before a child requested in this batch, page the
  // parent forward so applyDirectoryListing can find and graft the child.
  const extraParentListings: SetDirectoryListing[] = [];
  // Required children whose ancestor page failed to load: they cannot graft.
  const unreachable: Record<string, true> = Object.create(null);
  // Parents whose further page failed while a required entry was missing; they
  // are reported without dropping the pages already read.
  const pagingFailed: Record<string, true> = Object.create(null);
  for (const required of new Set(requiredPaths.map(normalize))) {
    const parent = parentOf(required);
    if (parent) (requiredByParent[parent] ??= []).push(listingKey(required));
  }
  const parentsToCheck = Object.keys(requiredByParent).sort((a, b) => {
    const depth = depthOf(a) - depthOf(b);
    return depth !== 0 ? depth : a.localeCompare(b);
  });

  for (const parent of parentsToCheck) {
    const required = requiredByParent[parent];
    const batchIdx = indexByPath[parent];
    if (batchIdx !== undefined) {
      const listing = results[batchIdx];
      if (!listing || listing.entries.length >= listing.totalCount) continue;
      const present: Record<string, true> = Object.create(null);
      for (const node of listing.entries) present[node.relativePath] = true;
      if (!hasMissingChild(present, required)) continue;

      const entries = [...listing.entries];
      let totalCount = listing.totalCount;
      let failed = false;
      while (
        entries.length < totalCount &&
        hasMissingChild(present, required)
      ) {
        try {
          const more = await fetchPage(parent, {
            offset: entries.length,
            limit: MAX_LISTING_PAGE_SIZE,
          });
          totalCount = more.totalCount;
          if (more.entries.length === 0) break;
          for (const node of more.entries) {
            present[node.relativePath] = true;
            entries.push(node);
          }
        } catch {
          failed = true;
          break;
        }
      }
      if (failed && hasMissingChild(present, required)) {
        for (const key of required) if (!present[key]) unreachable[key] = true;
        pagingFailed[parent] = true;
      }
      results[batchIdx] = { entries, totalCount };
      continue;
    }

    const parentProgress = progress?.[listingKey(parent)];
    if (!parentProgress || parentProgress.loaded >= parentProgress.total) {
      continue;
    }
    const existing = childrenAt(filesTreeState.list?.[hashId], parent);
    if (!existing) continue;
    const present: Record<string, true> = Object.create(null);
    for (const node of existing) present[node.relativePath] = true;
    if (!hasMissingChild(present, required)) continue;

    const initialOffset = parentProgress.loaded;
    const extra: FsNode[] = [];
    let totalCount = parentProgress.total;
    let failed = false;
    while (
      initialOffset + extra.length < totalCount &&
      hasMissingChild(present, required)
    ) {
      try {
        const more = await fetchPage(parent, {
          offset: initialOffset + extra.length,
          limit: MAX_LISTING_PAGE_SIZE,
        });
        totalCount = more.totalCount;
        if (more.entries.length === 0) break;
        for (const node of more.entries) {
          present[node.relativePath] = true;
          extra.push(node);
        }
      } catch {
        failed = true;
        break;
      }
    }
    if (failed && hasMissingChild(present, required)) {
      for (const key of required) if (!present[key]) unreachable[key] = true;
      pagingFailed[parent] = true;
    }
    if (extra.length > 0) {
      extraParentListings.push({
        path: parent,
        nodes: extra,
        totalCount,
        offset: initialOffset,
      });
    }
  }

  const listings: SetDirectoryListing[] = [...extraParentListings];
  const failedPaths: string[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const listing = results[i];
    if (unreachable[listingKey(ordered[i])]) {
      failedPaths.push(ordered[i]);
    } else if (listing) {
      if (pagingFailed[ordered[i]]) failedPaths.push(ordered[i]);
      listings.push({
        path: ordered[i],
        nodes: listing.entries,
        totalCount: listing.totalCount,
      });
    } else {
      failedPaths.push(ordered[i]);
    }
  }

  for (const parent of Object.keys(pagingFailed)) {
    if (indexByPath[parent] === undefined) failedPaths.push(parent);
  }

  // Total failure is a real error (repo unloaded, handlers gone) and must not
  // present as an empty tree.
  if (listings.length === 0 && ordered.length > 0) {
    throw new Error(
      `No directory listing succeeded (${failedPaths.length} failed)`
    );
  }

  if (failedPaths.length > 0) {
    console.warn(
      `[filesTree] skipped ${failedPaths.length}/${ordered.length} directory listings that failed to read`
    );
  }

  thunkApi.dispatch(setDirectoryListings({ hashId, listings }));

  return { failedPaths };
});
