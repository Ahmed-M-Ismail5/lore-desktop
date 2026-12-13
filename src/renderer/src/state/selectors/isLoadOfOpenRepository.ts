// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isSameRepositoryPath } from "@renderer/utils/loreReadCancellation";
import { matchRepositoryPath, safeDecode } from "@renderer/utils/urlHelpers";

import { lastLoadedRepositorySelector } from "./lastLoadedRepositorySelector";

import type { loreLoadRepository } from "../actions/loreLoadRepository";
import type { RootState } from "../store";

// Read after the reducer: an activating load has already become the open one.
// lastLoadedRepository outlives its route, so a non-activating load also needs
// to be on that repository's route.
export function isLoadOfOpenRepository(
  state: RootState,
  fulfilled: ReturnType<typeof loreLoadRepository.fulfilled>
): boolean {
  const open = lastLoadedRepositorySelector(state);
  // The payload path is canonicalised; meta.arg.path is the raw request.
  const loadedPath =
    fulfilled.payload.repositoryPath || fulfilled.meta.arg.path;
  if (
    !open?.repositoryPath ||
    !loadedPath ||
    !isSameRepositoryPath(open.repositoryPath, loadedPath)
  ) {
    return false;
  }
  if (fulfilled.meta.arg.activate !== false) return true;
  const routeRepositoryId = safeDecode(
    matchRepositoryPath(state.router.location?.pathname ?? "")?.params
      .repositoryId
  );
  return routeRepositoryId === open.id;
}
