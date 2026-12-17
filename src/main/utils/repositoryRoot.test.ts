// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { REPOSITORY_CHECK_TIMEOUT_MS } from "./isRepositoryWithTimeout";
import {
  checkRepositoryRoot,
  evictVerifiedRoot,
  isRepositoryRoot,
} from "./repositoryRoot";

import type * as RepositoryMarker from "./repositoryMarker";

vi.mock("./repositoryMarker", async (importActual) => {
  const actual = await importActual<typeof RepositoryMarker>();
  return { hasRepositoryMarkerAsync: vi.fn(actual.hasRepositoryMarkerAsync) };
});

const root = mkdtempSync(path.join(tmpdir(), "repository-root-"));
const marked = path.join(root, "marked");
mkdirSync(path.join(marked, ".lore"), { recursive: true });

const isRepository = vi.fn(async (_p: string) => false);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("isRepositoryRoot", () => {
  let plain: string;
  beforeEach(() => {
    plain = mkdtempSync(path.join(root, "plain-"));
    isRepository.mockReset();
    isRepository.mockResolvedValue(false);
  });

  it("trusts the on-disk marker without asking the SDK", async () => {
    expect(await isRepositoryRoot(marked, isRepository)).toBe(true);
    expect(isRepository).not.toHaveBeenCalled();
  });

  it("falls back to the SDK for a markerless path", async () => {
    isRepository.mockResolvedValue(true);
    expect(await isRepositoryRoot(plain, isRepository)).toBe(true);
    expect(isRepository).toHaveBeenCalledWith(plain);
  });

  it("refuses a markerless path the SDK also rejects", async () => {
    expect(await isRepositoryRoot(plain, isRepository)).toBe(false);
  });

  it("caches a verified markerless path for later callers", async () => {
    isRepository.mockResolvedValue(true);
    await isRepositoryRoot(plain, isRepository);
    await isRepositoryRoot(plain, isRepository);

    expect(isRepository).toHaveBeenCalledTimes(1);
  });

  it("asks the SDK again once evicted", async () => {
    isRepository.mockResolvedValue(true);
    await isRepositoryRoot(plain, isRepository);

    evictVerifiedRoot(plain);
    await isRepositoryRoot(plain, isRepository);

    expect(isRepository).toHaveBeenCalledTimes(2);
  });

  it("reports a plain folder as not-repository, not inconclusive", async () => {
    expect(await checkRepositoryRoot(plain, isRepository)).toBe(
      "not-repository"
    );
  });

  it("reports a valid markerless repository as repository", async () => {
    isRepository.mockResolvedValue(true);
    expect(await checkRepositoryRoot(plain, isRepository)).toBe("repository");
  });

  it("reports a marked repository as repository", async () => {
    expect(await checkRepositoryRoot(marked, isRepository)).toBe("repository");
  });

  it("reports an SDK rejection as inconclusive", async () => {
    isRepository.mockRejectedValue(new Error("share unreachable"));
    expect(await checkRepositoryRoot(plain, isRepository)).toBe("inconclusive");
  });

  it("reports a hung SDK check as inconclusive after the timeout", async () => {
    vi.useFakeTimers();
    try {
      isRepository.mockReturnValue(new Promise(() => {}));
      const pending = checkRepositoryRoot(plain, isRepository);
      await vi.advanceTimersByTimeAsync(REPOSITORY_CHECK_TIMEOUT_MS);
      expect(await pending).toBe("inconclusive");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("checkRepositoryRoot deadline", () => {
  it("returns inconclusive when the marker probe stalls", async () => {
    const { hasRepositoryMarkerAsync } = await import("./repositoryMarker");
    vi.mocked(hasRepositoryMarkerAsync).mockReturnValueOnce(
      new Promise(() => {})
    );
    vi.useFakeTimers();
    try {
      const result = checkRepositoryRoot("/stalled", async () => true);
      await vi.advanceTimersByTimeAsync(REPOSITORY_CHECK_TIMEOUT_MS);
      expect(await result).toBe("inconclusive");
    } finally {
      vi.useRealTimers();
    }
  });
});
