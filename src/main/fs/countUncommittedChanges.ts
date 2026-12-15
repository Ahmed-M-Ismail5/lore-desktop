// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { SCAN_CHECK_THRESHOLD } from "@shared/scan";
import log from "electron-log";

import { cancel, runInWorker } from "../lore/loreWorkerManager";
import { displayPath } from "../utils/displayPath";

import type { LoreRepositoryStatusCountEventData } from "@lore-vcs/sdk/types/events";
import type { InvokeArguments } from "@shared/invoke";

// Lore waits on the repository lock with no timeout, and a scan of a large
// repository is legitimately slow; past this the count is reported as unknown.
export const UNCOMMITTED_CHECK_TIMEOUT_MS = 30_000;

interface CheckRun {
  current?: string;
  timedOut: boolean;
}

// Same gate as the renderer's (loreRepositoryExceedsScanGate): above it the
// scan would hold the repository lock for minutes. A failed count lets the
// scan decide; a cancelled one (null) means the check was abandoned.
async function exceedsScanGate(
  repoPath: string,
  run: CheckRun
): Promise<boolean | null> {
  const commandId = randomUUID();
  run.current = commandId;
  let files = 0;
  const args: InvokeArguments = {
    commandId,
    loreLibCall: "repositoryStatus",
    repositoryPath: repoPath,
    loreLibArgs: { count: true },
  };
  const result = await runInWorker(args, (event) => {
    if (event.tag === LoreEventTag.REPOSITORY_STATUS_COUNT) {
      files = (event.data as LoreRepositoryStatusCountEventData).files;
    }
  }).catch(() => null);
  if (result?.cancelled) return null;
  return result?.status === 0 && files > SCAN_CHECK_THRESHOLD;
}

async function scanUncommittedChanges(
  repoPath: string,
  run: CheckRun
): Promise<number | null> {
  const tooLarge = await exceedsScanGate(repoPath, run);
  if (tooLarge) {
    log.warn(
      `Repository too large to check for uncommitted changes before delete (${displayPath(repoPath)})`
    );
  }
  // Once the timeout has fired nothing can cancel a scan started now, and it
  // would hold the repository lock for as long as it runs.
  if (tooLarge !== false || run.timedOut) return null;
  const commandId = randomUUID();
  log.info(`[scan] ${commandId} started: delete-check`);
  run.current = commandId;
  let count = 0;
  const args: InvokeArguments = {
    commandId,
    loreLibCall: "repositoryStatus",
    repositoryPath: repoPath,
    loreLibArgs: { staged: true, scan: true },
  };
  return runInWorker(args, (event) => {
    if (event.tag === LoreEventTag.REPOSITORY_STATUS_FILE) count++;
  }).then(
    (result) => (result.status === 0 && !result.cancelled ? count : null),
    () => null
  );
}

// Main's own count for its delete confirmation, so the warning does not depend
// on the renderer. A scan, because a non-scan read misses never-marked new
// files; it runs on the dedicated worker lane, where a timeout kills it.
// null when the count could not be read, or the repository is above the gate.
export async function countUncommittedChanges(
  repoPath: string
): Promise<number | null> {
  const run: CheckRun = { timedOut: false };
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      log.warn(
        `Uncommitted change check timed out before delete (${displayPath(repoPath)})`
      );
      run.timedOut = true;
      if (run.current) cancel(run.current);
      resolve(null);
    }, UNCOMMITTED_CHECK_TIMEOUT_MS);
  });
  const counted = scanUncommittedChanges(repoPath, run);
  return Promise.race([counted, timedOut]).finally(() => clearTimeout(timer));
}
