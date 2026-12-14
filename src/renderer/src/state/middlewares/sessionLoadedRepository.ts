// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { loreLoadRepository } from "../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type { RootState } from "../store";

// lastLoadedRepositorySelector returns the repository rehydrated from saved
// state until the first activating load lands, and that may not be the one main
// opened. Watcher and meta-change events describe main's repository, so they
// may only be resolved against one this session has loaded.
export const createSessionLoadedRepository = (
  getState: () => RootState
): {
  observe: (action: unknown) => void;
  current: () => ReturnType<typeof lastLoadedRepositorySelector>;
} => {
  let loadedPath: string | undefined;
  return {
    observe: (action) => {
      if (
        loreLoadRepository.fulfilled.match(action) &&
        (action as ReturnType<typeof loreLoadRepository.fulfilled>).meta?.arg
          ?.activate !== false
      ) {
        loadedPath = lastLoadedRepositorySelector(getState())?.repositoryPath;
      }
    },
    current: () => {
      const repository = lastLoadedRepositorySelector(getState());
      return repository && repository.repositoryPath === loadedPath
        ? repository
        : undefined;
    },
  };
};
