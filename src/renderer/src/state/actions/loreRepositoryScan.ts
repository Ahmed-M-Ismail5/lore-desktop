// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import {
  awaitLoreInvoke,
  createAbortError,
} from "@renderer/utils/awaitLoreInvoke";
import { classifyFilterExcludeEvent } from "@renderer/utils/classifyFilterExcludeEvent";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { enqueueLoreCall } from "@renderer/utils/loreQueue";
import { repositoryStatusKey } from "@renderer/utils/repositoryStatusKey";
import { collectTopLevelScanPaths } from "@renderer/utils/scanScope";
import log from "electron-log/renderer";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { RootState } from "../store";
import type { LoreRepositoryStatusArgs } from "@lore-vcs/sdk/types/args";
import type {
  LoreRepositoryStatusFileEvent,
  LoreRepositoryStatusFileEventData,
} from "@lore-vcs/sdk/types/events";

// Logged with the scan's commandId so main.log shows what started each scan.
export type ScanReason =
  | "repository-open"
  | `repository-refresh (was ${NonNullable<SliceRepository["scanState"]> | "unset"})`
  | "after-count"
  | "user"
  | "user-folder"
  | "view-apply"
  | "view-apply-folder"
  | "ignore-change"
  | "watcher-overflow"
  | "view-apply-check"
  | "delete-check";

export const logScanStart = (commandId: string, reason: ScanReason) =>
  log.info(`[scan] ${commandId} started: ${reason}`);

export interface LoreRepositoryScanRequest {
  reason: ScanReason;
  repositoryPath: string;
  repositoryId: string;
  // Absolute path to limit the scan to (single folder). Matches the
  // absolute-path form used by stage/reset/unstage.
  folderPath?: string;
  // Repo-relative form of folderPath. Drives reducer merge logic and banner.
  folderRelativePath?: string;
  // Absolute paths when scanning multiple folders in one call (e.g. loaded
  // tree folders on a large repository). Takes precedence over folderPath.
  folderPaths?: string[];
  // Repo-relative counterparts of folderPaths.
  folderRelativePaths?: string[];
  remainingFolderRelativePaths?: string[];
  // Shows a "Scanning repository" entry in the status bar.
  showProgress?: boolean;
  // Ref of the operation this scan runs for (toOperationRef).
  operation?: string;
  // Logical request id of the load whose open scan this is. That load's
  // fulfilled keeps this scan's results instead of its own older read.
  loadRequestId?: string;
}

export interface LoreRepositoryScanResult {
  repositoryPath: string;
  repositoryId: string;
  statusFiles: LoreRepositoryStatusFileEventData[];
  ignoredPaths: string[];
  outOfViewPaths: string[];
  // Echoed so the reducer can pick replace vs merge.
  folderRelativePath?: string;
  folderRelativePaths?: string[];
  remainingFolderRelativePaths?: string[];
  topLevelRelativePaths?: string[];
}

const currentTopLevelScanPaths = (
  state: RootState,
  repositoryPath: string
): string[] | undefined => {
  const revisionLocal =
    state.repositories.list[hashRepositoryPath(repositoryPath)]?.statusRevision
      ?.revisionLocal;
  const nodes = revisionLocal ? state.filesTree.list[revisionLocal] : undefined;
  return nodes ? collectTopLevelScanPaths(nodes) : undefined;
};

// On-demand FS scan; loreLoadRepository no longer scans on load. Runs in its own
// killable worker, so loreCancel actually stops the native traversal.
export const loreRepositoryScan = createAsyncThunk<
  LoreRepositoryScanResult,
  LoreRepositoryScanRequest,
  { state: RootState }
>(
  "lore/repositoryScan",
  async (
    {
      reason,
      repositoryPath,
      repositoryId,
      folderPath,
      folderRelativePath,
      folderPaths,
      folderRelativePaths,
      remainingFolderRelativePaths,
      operation: operationRef,
    },
    { signal, requestId, getState }
  ) => {
    const operation = fromOperationRef(operationRef);
    logScanStart(requestId, reason);
    const scopeAbsolutePaths = folderPaths?.length
      ? folderPaths
      : folderPath
        ? [folderPath]
        : undefined;
    // The key is built from these flags, so scans with different flags/paths
    // stay distinct.
    const statusArgs: LoreRepositoryStatusArgs = {
      staged: true,
      scan: true,
      // SDK expects absolute paths here.
      ...(scopeAbsolutePaths ? { paths: scopeAbsolutePaths } : {}),
    };

    // requestId, not a fresh ulid, so the pending reducer publishes the same id
    // to the store with no extra plumbing. force:true below keeps each scan its
    // own command: dedup would coalesce a follower onto a leader's run, leaving
    // the follower's id unsent and its Stop a no-op.
    const commandId = requestId;
    const onAbort = () => window.api.loreCancel(commandId);
    signal.addEventListener("abort", onAbort);

    try {
      // force:true — each scan runs its own command (no in-flight dedup) so its
      // commandId reaches the worker and stays cancellable.
      const { statusFiles, ignoredPaths, outOfViewPaths } =
        await enqueueLoreCall<{
          statusFiles: LoreRepositoryStatusFileEventData[];
          ignoredPaths: string[];
          outOfViewPaths: string[];
        }>(
          repositoryStatusKey(repositoryPath, statusArgs),
          async (context) => {
            const collected: LoreRepositoryStatusFileEventData[] = [];
            const collectedIgnored: string[] = [];
            const collectedOutOfView: string[] = [];
            await awaitLoreInvoke<LoreRepositoryStatusArgs>({
              // The invoke reply can beat the streamed events; resolving on it
              // drops the tail of a large scan.
              resolveOnComplete: true,
              enqueuedAt: context?.enqueuedAt,
              queueRun: context?.run,
              operation,
              args: {
                commandId,
                loreLibCall: "repositoryStatus",
                repositoryPath,
                loreGlobalArgs: { local: true },
                loreLibArgs: statusArgs,
              },
              onEvent: (event) => {
                if (event.tag === LoreEventTag.REPOSITORY_STATUS_FILE) {
                  collected.push((event as LoreRepositoryStatusFileEvent).data);
                } else {
                  // Covers both .loreignore/.urcignore matches and
                  // view-excluded paths; see classifyFilterExcludeEvent.
                  const excluded = classifyFilterExcludeEvent(event);
                  if (excluded) {
                    (excluded.isOutOfView
                      ? collectedOutOfView
                      : collectedIgnored
                    ).push(excluded.path);
                  }
                }
              },
              errorFallback: "Error during repository scan",
            });
            return {
              statusFiles: collected,
              ignoredPaths: collectedIgnored,
              outOfViewPaths: collectedOutOfView,
            };
          },
          {
            force: true,
            operation,
            signal,
            activity: {
              id: commandId,
              command: "repositoryStatus",
              repositoryPath,
              trigger: "background",
            },
          }
        );

      const topLevelRelativePaths = scopeAbsolutePaths
        ? currentTopLevelScanPaths(getState(), repositoryPath)
        : undefined;
      return {
        repositoryPath,
        repositoryId,
        statusFiles,
        ignoredPaths,
        outOfViewPaths,
        folderRelativePath,
        ...(folderRelativePaths?.length ? { folderRelativePaths } : {}),
        ...(remainingFolderRelativePaths !== undefined
          ? { remainingFolderRelativePaths }
          : {}),
        ...(topLevelRelativePaths ? { topLevelRelativePaths } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Scan failed";
      if (signal.aborted || message.toLowerCase().includes("abort")) {
        throw createAbortError();
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
);
