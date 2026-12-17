// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Re-scans whatever a view change touched so outOfViewPaths (view pill, bar,
// cloud badges) catches up with the sync that just landed — see
// applyRepositoryView.ts for why this runs as its own thunk rather than
// inlined there, and how repositoriesSlice/repositoryFsMiddleware use its
// lifecycle. Kept in its own file, importing neither i18n nor anything else
// applyRepositoryView.ts needs only for its own toast: repositoriesSlice and
// repositoryFsMiddleware both need this thunk for their matchers, and either
// pulling in applyRepositoryView.ts's i18n import would mean every test
// importing those (most of the suite) needing an i18n mock it has no other
// reason to carry.

import { createAsyncThunk } from "@reduxjs/toolkit";
import { openOperation } from "@renderer/observability/operation";
import {
  fromOperationRef,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { isSameRepositoryPath } from "@renderer/utils/loreReadCancellation";
import { getDroppedFolders } from "@renderer/utils/repositoryViewRules";
import { startAfterRunningScans } from "@renderer/utils/runningScans";

import { loreLoadRepository } from "./loreLoadRepository";
import { loreRepositoryScan } from "./loreRepositoryScan";
import {
  currentRepositoryIsBigRepoSelector,
  lastLoadedRepositorySelector,
} from "../selectors/lastLoadedRepositorySelector";

import type { RepositoryView } from "../slices/repositoryViewSlice";
import type { RootState } from "../store";

export interface ReconcileAppliedRepositoryViewRequest {
  repositoryPath: string;
  repositoryId: string;
  view: RepositoryView;
  previousOutOfViewPaths: readonly string[];
  // Claimed by applyRepositoryView via claimNextApplyGeneration, before its
  // own timeout-bounded wait for a previous apply's settlement — see there
  // for why a stale reconciliation that wait lets through still needs this.
  generation: number;
  // Ref of the view-apply sync's operation, the cause of the refresh here.
  operation?: string;
}

// One counter per repository (keyed by hashRepositoryPath, not raw path —
// same reasoning as repoApplySettled in applyRepositoryView.ts). Claimed by
// every apply synchronously, before its timeout-bounded wait for a
// previous apply on the same repository to settle. If that wait times out
// instead of actually waiting, two reconciliations for the same repository
// can run at once; without this, the older (now-stale) one could publish a
// late scan's results over the newer one's. Checked here (shouldBail)
// before every scan/refresh dispatch, so a stale reconciliation stops
// advancing once superseded — this governs only which generation's data
// gets published, not repositoriesSlice's reconcilingCount (that one is
// unconditional/generation-blind by design — see its own comment).
const repoApplyGeneration: Record<string, number> = Object.create(null);

export function claimNextApplyGeneration(repositoryPath: string): number {
  const key = hashRepositoryPath(repositoryPath);
  const next = (repoApplyGeneration[key] ?? 0) + 1;
  repoApplyGeneration[key] = next;
  return next;
}

export function isLatestApplyGeneration(
  repositoryPath: string,
  generation: number
): boolean {
  const key = hashRepositoryPath(repositoryPath);
  return (repoApplyGeneration[key] ?? 0) === generation;
}

// Test-only — mirrors __resetApplyRepositoryViewSettlementForTests in
// applyRepositoryView.ts, for the same reason: a test that claims a
// generation for some repository path and never settles it would otherwise
// leak into a later test reusing that path.
export function __resetApplyGenerationForTests(): void {
  for (const key of Object.keys(repoApplyGeneration)) {
    delete repoApplyGeneration[key];
  }
}

// First path segment, ignoring a leading `/` or `!/` and skipping the
// all-exclude `**` line (handled separately below) — rules can nest
// ("/Engine/Plugins"), but a folder-scoped scan only needs the top-level
// name it falls under.
function topLevelSegment(rawRule: string): string | undefined {
  const stripped = rawRule.replace(/^!?\//, "");
  if (!stripped || stripped === "**") return undefined;
  return stripped.split("/")[0] || undefined;
}

// True once the user has switched away from the repository this thunk is
// reconciling — checked between folders so an abandoned reconciliation stops
// spending lore-queue slots a newly-active repo's own reads need instead.
function switchedAwayFrom(
  repositoryPath: string,
  getState: () => RootState
): boolean {
  const active = lastLoadedRepositorySelector(getState())?.repositoryPath;
  return !active || !isSameRepositoryPath(active, repositoryPath);
}

// True once a newer apply for this SAME repository has started — see
// claimNextApplyGeneration above. Distinct from switchedAwayFrom: the active
// repository never changes here, only its view, so that check alone can't
// catch this case.
function supersededByNewerApply(
  repositoryPath: string,
  generation: number
): boolean {
  return !isLatestApplyGeneration(repositoryPath, generation);
}

function shouldBail(
  repositoryPath: string,
  generation: number,
  getState: () => RootState
): boolean {
  return (
    switchedAwayFrom(repositoryPath, getState) ||
    supersededByNewerApply(repositoryPath, generation)
  );
}

export const reconcileAppliedRepositoryView = createAsyncThunk<
  void,
  ReconcileAppliedRepositoryViewRequest,
  { state: RootState }
>(
  "lore/reconcileAppliedRepositoryView",
  async (
    {
      repositoryPath,
      repositoryId,
      view,
      previousOutOfViewPaths,
      generation,
      operation: syncOperationRef,
    },
    { dispatch, getState }
  ) => {
    // Resolved now: the sync may settle, dropping its ref, before the refresh.
    const syncOperation = fromOperationRef(syncOperationRef);
    // A root-exclude view's newly-excluded paths are implicit — "**" names
    // nothing a folder-scoped scan could target — so this needs the one
    // unscoped scan instead of the per-folder loop below. Skipped for a big
    // repo, same as the auto-scan-on-load gate: an unscoped scan is exactly
    // the expensive-for-large-repos case that threshold exists to avoid;
    // the user falls back to "Scan now". (A big repo's root-exclude apply
    // then has no fresh exclusion data to give the fs watcher either, until
    // that manual scan runs — tracked separately, not fixed here.)
    if (getDroppedFolders(view.rules).scanEverything) {
      if (
        !currentRepositoryIsBigRepoSelector(getState()) &&
        !shouldBail(repositoryPath, generation, getState)
      ) {
        try {
          await startAfterRunningScans(repositoryPath, () => {
            if (shouldBail(repositoryPath, generation, getState)) return;
            return dispatch(
              loreRepositoryScan({
                reason: "view-apply",
                repositoryPath,
                repositoryId,
              })
            ).unwrap();
          });
        } catch (error) {
          if (!isCancellation(error)) {
            console.warn("Post-view-apply unscoped rescan failed:", error);
          }
        }
      }
    } else {
      const affectedFolders = new Set<string>();
      for (const path of previousOutOfViewPaths) {
        const segment = topLevelSegment(path);
        if (segment) affectedFolders.add(segment);
      }
      for (const rule of view.rules) {
        const segment = topLevelSegment(rule);
        if (segment) affectedFolders.add(segment);
      }

      // Sequential, not parallel — repositoriesSlice tracks one in-flight
      // scanCommandId per repo, so concurrent scoped scans would race for
      // that slot and drop all but the last one's results. The per-folder
      // try/catch doesn't change that ordering (a rejected, non-unwrapped
      // scan dispatch already resolved rather than threw) — it only adds
      // visibility a silent failure had none of before, and skips logging
      // an expected cancellation (e.g. the user switching repositories)
      // as if it were one.
      for (const folder of affectedFolders) {
        if (shouldBail(repositoryPath, generation, getState)) break;
        try {
          // A scan started elsewhere (e.g. an auto-scan) would be discarded.
          await startAfterRunningScans(repositoryPath, () => {
            if (shouldBail(repositoryPath, generation, getState)) return;
            return dispatch(
              loreRepositoryScan({
                reason: "view-apply-folder",
                repositoryPath,
                repositoryId,
                folderPath: `${repositoryPath}/${folder}`,
                folderRelativePath: folder,
              })
            ).unwrap();
          });
        } catch (error) {
          if (!isCancellation(error)) {
            console.warn(
              `Post-view-apply rescan of "${folder}" failed:`,
              error
            );
          }
        }
      }
    }

    // Bailing out above (repo no longer active, or superseded by a newer
    // apply for the same repo) skips this too: it would only update an
    // entry nothing is currently looking at, or overwrite a newer apply's
    // fresher data with this one's now-stale refresh.
    if (shouldBail(repositoryPath, generation, getState)) return;

    // Equivalent of refreshRepositoryStatusMiddleware's skipped post-sync
    // refresh (see applyRepositoryView.ts) — needed on top of the rescans
    // above since it clears dirty flags the sync left elsewhere in the
    // tree, orthogonal to the view-touched paths those rescans cover.
    // activate: false so it can't reactivate a repository the user has
    // since left (see applyRepositoryView.ts for the full rationale).
    await dispatch(
      loreLoadRepository({
        path: repositoryPath,
        activate: false,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: toOperationRef(
          openOperation("backgroundRefresh", "postWrite", {
            cause: syncOperation,
          })
        ),
      })
    );
  }
);
