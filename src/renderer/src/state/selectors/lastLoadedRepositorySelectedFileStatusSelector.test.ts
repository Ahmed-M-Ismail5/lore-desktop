// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositorySelectedFileStatusSelector } from "./lastLoadedRepositorySelectedFileStatusSelector";

import type { RootState } from "../store";

const REPO_ID = "repo-1";
const REPO_HASH = "hash-1";

const buildState = (
  statusFiles: { path: string; action: LoreFileAction; flagConflict: number }[]
): RootState =>
  ({
    repositories: {
      lastLoadedRepositoryHash: REPO_HASH,
      list: { [REPO_HASH]: { id: REPO_ID, statusFiles } },
    },
    router: {
      location: { pathname: buildFileBrowserUrl(REPO_ID, "main", "text.txt") },
    },
  }) as unknown as RootState;

describe("lastLoadedRepositorySelectedFileStatusSelector", () => {
  it("prefers the entry on disk when a same-named folder was replaced", () => {
    const status = lastLoadedRepositorySelectedFileStatusSelector(
      buildState([
        { path: "text.txt", action: LoreFileAction.DELETE, flagConflict: 0 },
        { path: "text.txt", action: LoreFileAction.ADD, flagConflict: 0 },
      ])
    );

    expect(status?.action).toBe(LoreFileAction.ADD);
  });

  it("still prefers a conflict entry over a non-conflict one", () => {
    const status = lastLoadedRepositorySelectedFileStatusSelector(
      buildState([
        { path: "text.txt", action: LoreFileAction.ADD, flagConflict: 0 },
        { path: "text.txt", action: LoreFileAction.DELETE, flagConflict: 1 },
      ])
    );

    expect(status?.flagConflict).toBe(1);
  });
});
