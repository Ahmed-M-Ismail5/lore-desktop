// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { DEFAULT_LISTING_PAGE_SIZE, MAX_LISTING_PAGE_SIZE } from "@shared/fs";

import { listingKey } from "./listingKey";

import type { FilesTreePagination } from "@renderer/components/FilesTree/flattenFilesTree";
import type { FsListing, FsListingOptions, FsNode } from "@shared/fs";

export function childrenAt(
  rootNodes: FsNode[] | undefined,
  dirPath: string
): FsNode[] | undefined {
  if (!rootNodes) return undefined;
  if (dirPath === "/") return rootNodes;
  const chunks = dirPath.split("/").filter(Boolean);
  let level = rootNodes;
  let acc = "";
  for (let i = 0; i < chunks.length; i++) {
    acc = acc ? `${acc}/${chunks[i]}` : chunks[i];
    const match = level.find(
      (node) => node.name === chunks[i] && node.relativePath === acc
    );
    if (!match) return undefined;
    if (i === chunks.length - 1) return match.children;
    if (!match.children) return undefined;
    level = match.children;
  }
  return undefined;
}

function loadedEntryCountAt(
  rootNodes: FsNode[] | undefined,
  dirPath: string
): number {
  return childrenAt(rootNodes, dirPath)?.length ?? 0;
}

// A first listing asks for one page; a refresh asks for everything already
// loaded (from either pagination progress or the already-cached children) so
// earlier "Show more" pages aren't dropped even after a folder finishes loading.
export function listingLimit(
  progress: FilesTreePagination | undefined,
  path: string,
  offset?: number,
  rootNodes?: FsNode[]
): number {
  if (offset !== undefined) return DEFAULT_LISTING_PAGE_SIZE;
  const tracked = progress?.[listingKey(path)]?.loaded ?? 0;
  const cached = loadedEntryCountAt(rootNodes, path);
  return Math.max(DEFAULT_LISTING_PAGE_SIZE, tracked, cached);
}

// Fetches up to `targetCount` entries starting from offset 0 in bounded IPC
// pages (at most MAX_LISTING_PAGE_SIZE per call) so refreshes beyond the IPC
// page cap do not silently truncate previously loaded entries.
export async function fetchListingSpan(
  fetchPage: (options: FsListingOptions) => Promise<FsListing>,
  targetCount: number,
  offset?: number
): Promise<FsListing> {
  if (offset !== undefined || targetCount <= MAX_LISTING_PAGE_SIZE) {
    return fetchPage({
      offset,
      limit: offset !== undefined ? DEFAULT_LISTING_PAGE_SIZE : targetCount,
    });
  }
  const first = await fetchPage({ limit: MAX_LISTING_PAGE_SIZE });
  const entries = [...first.entries];
  let totalCount = first.totalCount;
  while (
    entries.length < targetCount &&
    entries.length < totalCount &&
    first.entries.length > 0
  ) {
    const remaining = Math.min(
      MAX_LISTING_PAGE_SIZE,
      targetCount - entries.length
    );
    const next = await fetchPage({ offset: entries.length, limit: remaining });
    totalCount = next.totalCount;
    if (next.entries.length === 0) break;
    entries.push(...next.entries);
  }
  return { entries, totalCount };
}
