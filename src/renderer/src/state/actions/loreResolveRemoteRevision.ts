// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Resolves {repository, revision} from a server + repository URL before any
// real clone exists, so the clone dialog can browse the remote tree
// (loreRemoteRevisionTreeListChildren, loreRemoteListNamedViews) ahead of
// the user's actual Clone. No SDK call returns a branch's revision hash
// without a clone, so this bootstraps one cheaply with `bare: true` into a
// throwaway scratch directory, reads it back with resolveRepositoryRevision,
// then removes it — unlike loreRepositoryClone, this never registers the
// scratch directory as a tracked repository (loreLoadRepository is not
// called), since it is never meant to be one.
//
// Cleanup tool depends on whether the clone finished: a failed/aborted
// clone isn't a valid repository, so deleteScratchClone (gated on
// repositoryStatus) refuses it — only cleanupPartialClone can. A finished
// clone is real, so only deleteScratchClone can remove it from here on.

import { createAsyncThunk } from "@reduxjs/toolkit";
import { resolveRepositoryRevision } from "@renderer/state/actions/loreRevisionTreeListChildren";
import {
  awaitLoreInvoke,
  createAbortError,
} from "@renderer/utils/awaitLoreInvoke";
import { runProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { ulid } from "ulid";

import { ensureAuthenticated } from "./ensureAuthenticated";

import type { LoreRepositoryCloneArgs } from "@lore-vcs/sdk/types/args";
import type { RepositoryRevisionPin } from "@renderer/state/actions/loreRevisionTreeListChildren";

export interface ResolveRemoteRevisionRequest {
  repositoryUrl: string;
  serverUrl: string;
  // Branch name, `[branch]@<number>`/`@latest`, or a full revision hash;
  // omit for the default branch's tip.
  revision?: string;
}

export const loreResolveRemoteRevision = createAsyncThunk<
  RepositoryRevisionPin,
  ResolveRemoteRevisionRequest
>(
  "lore/resolveRemoteRevision",
  async ({ repositoryUrl, serverUrl, revision }, { signal }) => {
    await ensureAuthenticated(serverUrl);
    if (signal.aborted) throw createAbortError();

    const scratchPath = await window.api.createScratchCloneDirectory();
    // An abort during allocation fired before the cancel listener below, and
    // the invoke takes no signal, so the clone would run unowned. The
    // allocator leaves no clone directory, so there is nothing to clean up.
    if (signal.aborted) throw createAbortError();
    const commandId = ulid();
    let cloned = false;
    try {
      const onAbort = () => window.api.loreCancel(commandId);
      signal.addEventListener("abort", onAbort);
      try {
        // The Clone dialog owns this call and cancels it on close or when a
        // newer read replaces it, so the dock must not show it.
        await runProgressRowCommand({ commandId, ownsRow: true, signal }, () =>
          awaitLoreInvoke<LoreRepositoryCloneArgs>({
            args: {
              commandId,
              loreLibCall: "repositoryClone",
              repositoryPath: scratchPath,
              loreLibArgs: { repositoryUrl, bare: true, revision },
            },
          })
        );
        cloned = true;
      } catch (err) {
        if (signal.aborted) throw createAbortError();
        throw err;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }

      return await resolveRepositoryRevision(scratchPath, signal);
    } finally {
      // Best-effort: a leftover scratch directory is harmless (never shown
      // to the user, reclaimed by the OS eventually) and must not shadow the
      // real result or error above.
      if (cloned) {
        await window.api.deleteScratchClone(scratchPath).catch(() => {});
      } else {
        await window.api
          .cleanupPartialClone(scratchPath, commandId)
          .catch(() => {});
      }
    }
  }
);
