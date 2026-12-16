// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { hasRepositoryMarkerAsync } from "./repositoryMarker";

const { stat } = vi.hoisted(() => ({ stat: vi.fn() }));

vi.mock("fs/promises", () => ({ stat }));

function errno(code: string) {
  return Object.assign(new Error(code), { code });
}

describe("hasRepositoryMarkerAsync", () => {
  beforeEach(() => {
    stat.mockReset();
  });

  it.each(["ENOENT", "ENOTDIR"])(
    "is false when stat fails with %s",
    async (code) => {
      stat.mockRejectedValue(errno(code));

      expect(await hasRepositoryMarkerAsync("/plain")).toBe(false);
    }
  );

  it.each(["EACCES", "EIO"])(
    "propagates %s so the check stays inconclusive",
    async (code) => {
      stat.mockRejectedValue(errno(code));

      await expect(
        hasRepositoryMarkerAsync("/unreadable")
      ).rejects.toMatchObject({
        code,
      });
    }
  );

  it("is true when a marker directory exists", async () => {
    stat.mockResolvedValue({ isDirectory: () => true });

    expect(await hasRepositoryMarkerAsync("/repo")).toBe(true);
  });
});
