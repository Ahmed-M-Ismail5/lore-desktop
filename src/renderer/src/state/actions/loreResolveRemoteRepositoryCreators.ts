// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke, isAbortError } from "@renderer/utils/awaitLoreInvoke";
import { buildRemoteRepositoryUrl } from "@renderer/utils/urlHelpers";
import { MAX_USER_INFO_IDS } from "@renderer/utils/userInfoBatcher";
import { ulid } from "ulid";

import { setRemoteRepositoryCreators } from "../slices/serversSlice";

import type { RootState } from "../store";
import type {
  LoreAuthUserInfoArgs,
  LoreRepositoryInfoArgs,
} from "@lore-vcs/sdk/types/args";
import type {
  LoreAuthUserInfoEvent,
  LoreRepositoryDataEvent,
} from "@lore-vcs/sdk/types/events";

// One in-flight resolve per server.
const inFlight = new Set<string>();

// repositoryInfo calls in flight at once. A server can list thousands of
// repositories; starting one call each at once queued them all in main.
export const MAX_CONCURRENT_REPOSITORY_INFO = 8;

export const loreResolveRemoteRepositoryCreators = createAsyncThunk<
  void,
  { serverUrl: string },
  { state: RootState }
>(
  "lore/resolveRemoteRepositoryCreators",
  async ({ serverUrl }, { getState, dispatch, signal }) => {
    if (inFlight.has(serverUrl)) return;

    const cached = getState().servers.repositoriesCache[serverUrl] ?? [];
    // Only repos with an org can be personal namespaces, as in the local
    // resolver; the rest would be one repositoryInfo call each for nothing.
    const pending = cached.filter(
      (r) => r.orgName && r.creatorUsername === undefined
    );
    if (pending.length === 0) return;

    inFlight.add(serverUrl);
    try {
      // 1. repositoryInfo per repo → creator id (the N+1). Aborting the thunk
      // (leaving the Remote repositories page) cancels every in-flight invoke
      // of the burst via the shared signal; the AbortError rethrows past the
      // per-entry catch so aborted entries stay unresolved (retried on the
      // next visit) instead of being recorded as creator-less.
      const creatorByRepoId: Record<string, string | null> = {};
      const resolveCreator = async (entry: (typeof pending)[number]) => {
        try {
          const url = buildRemoteRepositoryUrl(
            serverUrl,
            entry.repoPath || entry.name
          );
          let creatorId: string | null = null;
          await awaitLoreInvoke<LoreRepositoryInfoArgs>({
            signal,
            args: {
              commandId: ulid(),
              loreLibCall: "repositoryInfo",
              repositoryPath: "",
              loreLibArgs: { repositoryUrl: url },
            },
            onEvent: (event) => {
              if (event.tag === LoreEventTag.REPOSITORY_DATA) {
                creatorId =
                  String((event as LoreRepositoryDataEvent).data.creator) ||
                  null;
              }
            },
          });
          creatorByRepoId[entry.id] = creatorId;
        } catch (err) {
          if (isAbortError(err)) throw err;
          creatorByRepoId[entry.id] = null;
        }
      };
      // A worker pool, so one slow repository does not idle the other slots.
      // An abort rethrown by one worker rejects the whole burst.
      let next = 0;
      const worker = async () => {
        while (next < pending.length) {
          await resolveCreator(pending[next++]);
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(MAX_CONCURRENT_REPOSITORY_INFO, pending.length) },
          worker
        )
      );

      // 2. Resolve all unique creator ids to usernames in chunks under the
      // user-service cap.
      const uniqueIds = [
        ...new Set(
          Object.values(creatorByRepoId).filter((v): v is string => !!v)
        ),
      ];
      const nameById: Record<string, string> = {};
      const failedIds: Record<string, true> = Object.create(null);
      for (let i = 0; i < uniqueIds.length; i += MAX_USER_INFO_IDS) {
        const chunk = uniqueIds.slice(i, i + MAX_USER_INFO_IDS);
        try {
          await awaitLoreInvoke<LoreAuthUserInfoArgs>({
            signal,
            args: {
              commandId: ulid(),
              loreLibCall: "authUserInfo",
              repositoryPath: "",
              loreLibArgs: { userIds: chunk },
            },
            onEvent: (event) => {
              if (event.tag === LoreEventTag.AUTH_USER_INFO) {
                const data = (event as LoreAuthUserInfoEvent).data;
                nameById[String(data.id)] = String(data.name);
              }
            },
          });
        } catch (err) {
          if (isAbortError(err)) throw err;
          for (const id of chunk) failedIds[id] = true;
        }
      }

      // 3. Map back per repo. "" = resolved with no match (don't retry).
      const byId: Record<string, string> = {};
      for (const entry of pending) {
        const cid = creatorByRepoId[entry.id];
        if (cid && failedIds[cid]) continue;
        byId[entry.id] = cid ? (nameById[cid] ?? "") : "";
      }
      dispatch(setRemoteRepositoryCreators({ serverUrl, byId }));
    } finally {
      inFlight.delete(serverUrl);
    }
  }
);
