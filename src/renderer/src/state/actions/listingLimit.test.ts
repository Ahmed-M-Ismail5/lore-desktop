// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { DEFAULT_LISTING_PAGE_SIZE, MAX_LISTING_PAGE_SIZE } from "@shared/fs";
import { describe, expect, it, vi } from "vitest";

import { fetchListingSpan, listingLimit } from "./listingLimit";

import type { FsListing, FsListingOptions, FsNode } from "@shared/fs";

const makeNode = (name: string, relativePath: string): FsNode => ({
  name,
  fullPath: `/repo/${relativePath}`,
  relativePath,
  type: "file",
});

describe("listingLimit", () => {
  it("preserves already-loaded children after pagination completes and progress is cleared", () => {
    const bigChildren = Array.from(
      { length: DEFAULT_LISTING_PAGE_SIZE + 250 },
      (_, i) => makeNode(`f${i}`, `big/f${i}`)
    );
    const root: FsNode[] = [
      {
        name: "big",
        fullPath: "/repo/big",
        relativePath: "big",
        type: "directory",
        isFetched: true,
        children: bigChildren,
      },
    ];
    expect(listingLimit(undefined, "/big", undefined, root)).toBe(
      DEFAULT_LISTING_PAGE_SIZE + 250
    );
  });

  it("uses one page when loading an explicit offset", () => {
    const progress = {
      big: { total: 10_000, loaded: 6_000, isLoadingMore: false },
    };
    expect(listingLimit(progress, "/big", 6_000)).toBe(
      DEFAULT_LISTING_PAGE_SIZE
    );
  });
});

describe("fetchListingSpan", () => {
  it("splits refreshes larger than MAX_LISTING_PAGE_SIZE into bounded IPC page calls", async () => {
    const total = MAX_LISTING_PAGE_SIZE + 1200;
    const all = Array.from({ length: total }, (_, i) =>
      makeNode(`f${i}`, `f${i}`)
    );
    const fetchPage = vi.fn(
      async ({
        offset = 0,
        limit = DEFAULT_LISTING_PAGE_SIZE,
      }: FsListingOptions): Promise<FsListing> => {
        const clamped = Math.min(limit, MAX_LISTING_PAGE_SIZE);
        return {
          entries: all.slice(offset, offset + clamped),
          totalCount: total,
        };
      }
    );

    const result = await fetchListingSpan(fetchPage, total);

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage).toHaveBeenNthCalledWith(1, {
      limit: MAX_LISTING_PAGE_SIZE,
    });
    expect(fetchPage).toHaveBeenNthCalledWith(2, {
      offset: MAX_LISTING_PAGE_SIZE,
      limit: 1200,
    });
    expect(result.entries).toHaveLength(total);
    expect(result.totalCount).toBe(total);
  });
});
