// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { SCAN_CHECK_THRESHOLD } from "@shared/scan";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryExceedsScanGate } from "./loreRepositoryExceedsScanGate";
import { getRepositoryEntryKey } from "../slices/repositoriesSlice";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { RootState } from "../store";

const countUnwrap = vi.fn();
vi.mock("./loreRepositoryCount", () => ({
  loreRepositoryCount: (args: unknown) => ({ type: "count", args }),
}));
vi.mock("electron-log", () => ({ default: { warn: vi.fn() } }));

const REPOSITORY_PATH = "/repos/big";
const dispatch = vi.fn((_action: unknown) => ({ unwrap: countUnwrap }));
// createAsyncThunk dispatches its own pending/fulfilled actions too.
const countDispatches = () =>
  dispatch.mock.calls
    .map(([action]) => action as { type?: string; args?: unknown })
    .filter((action) => action.type === "count");

const stateWithFileCount = (fileCount?: number) =>
  ({
    repositories: {
      list:
        fileCount === undefined
          ? {}
          : {
              [getRepositoryEntryKey({
                repositoryPath: REPOSITORY_PATH,
              } as SliceRepository)]: { fileCount },
            },
    },
  }) as unknown as RootState;

const run = async (state: RootState, paths?: string[]) => {
  const action = await loreRepositoryExceedsScanGate({
    repositoryPath: REPOSITORY_PATH,
    repositoryId: "repo-big",
    paths,
  })(dispatch, () => state, undefined);
  if (!loreRepositoryExceedsScanGate.fulfilled.match(action)) {
    throw new Error("expected fulfilled");
  }
  return action.payload;
};

beforeEach(() => {
  dispatch.mockClear();
  countUnwrap.mockReset();
});

describe("loreRepositoryExceedsScanGate", () => {
  it("counts again instead of trusting the count stored on first load, which a view change makes stale", async () => {
    countUnwrap.mockResolvedValue({ files: SCAN_CHECK_THRESHOLD + 1 });
    expect(await run(stateWithFileCount(70))).toBe(true);

    countUnwrap.mockResolvedValue({ files: 70 });
    expect(await run(stateWithFileCount(SCAN_CHECK_THRESHOLD + 1))).toBe(false);
    expect(countDispatches()).toHaveLength(2);
  });

  it("counts only the paths the scan will walk", async () => {
    countUnwrap.mockResolvedValue({ files: SCAN_CHECK_THRESHOLD + 1 });
    expect(await run(stateWithFileCount(), ["/repos/big/Content"])).toBe(true);
    expect(countDispatches()[0].args).toEqual({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-big",
      paths: ["/repos/big/Content"],
    });
  });

  it("is not exceeded at exactly the threshold", async () => {
    countUnwrap.mockResolvedValue({ files: SCAN_CHECK_THRESHOLD });
    expect(await run(stateWithFileCount())).toBe(false);
  });

  it("lets the scan run when the count fails", async () => {
    countUnwrap.mockRejectedValue(new Error("count failed"));
    expect(await run(stateWithFileCount())).toBe(false);
  });
});
