// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import {
  createLocalChangeBlockingPathCollector,
  getErrorMessage,
  isLocalModificationsError,
  MAX_BLOCKING_LOCAL_CHANGE_PATHS,
} from "@shared/loreErrors";

import { openLocalChangesDialog } from "../slices/localChangesDialogSlice";

import type { LocalChangesRetryAction } from "../slices/localChangesDialogSlice";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { ThunkDispatch, UnknownAction } from "@reduxjs/toolkit";

export function createLocalChangesCollector(
  limit = MAX_BLOCKING_LOCAL_CHANGE_PATHS
): {
  onEvent: (event: LoreEvent) => void;
  getResult: () => { paths: string[]; hasMore: boolean };
} {
  const pathCollector = createLocalChangeBlockingPathCollector(limit);
  return {
    onEvent(event: LoreEvent) {
      if (
        event.tag === LoreEventTag.LOG &&
        event.data.level === LoreLogLevel.ERROR
      ) {
        pathCollector.addMessage(event.data.message);
      }
    },
    getResult() {
      return pathCollector.getResult();
    },
  };
}

export function maybeOpenLocalChangesDialog(
  dispatch: ThunkDispatch<unknown, unknown, UnknownAction>,
  error: unknown,
  collector: { getResult: () => { paths: string[]; hasMore: boolean } },
  retry: LocalChangesRetryAction,
  showProgress: boolean | undefined
): void {
  if (!showProgress) return;
  if (!isLocalModificationsError(getErrorMessage(error))) return;
  const { paths, hasMore } = collector.getResult();
  if (paths.length === 0) return;
  dispatch(
    openLocalChangesDialog({
      repositoryId: retry.repositoryId,
      repositoryPath: retry.repositoryPath,
      blockingPaths: paths,
      hasMoreBlockingPaths: hasMore,
      retry,
    })
  );
}
