// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { classifyServerCheck } from "@renderer/utils/classifyServerCheck";
import { isNotLoggedInStatusEvent } from "@renderer/utils/isNotLoggedInStatusEvent";
import { enqueueLoreCall } from "@renderer/utils/loreQueue";
import { repositoryStatusKey } from "@renderer/utils/repositoryStatusKey";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";
import { isGrpcTransportLog } from "@shared/loreLogRelevance";
import { ulid } from "ulid";

import { interpretAuthEvents } from "./authResult";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type { RootState } from "../store";
import type {
  LoreAuthLocalUserInfoArgs,
  LoreRepositoryStatusArgs,
} from "@lore-vcs/sdk/types/args";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type {
  ServerCheckClassification,
  ServerCheckEvidence,
} from "@renderer/utils/classifyServerCheck";

export type RepositoryServerCheckOutcome = ServerCheckClassification;

export interface RepositoryServerCheckResult {
  path: string;
  outcome: RepositoryServerCheckOutcome;
}

const SERVER_CHECK_ARGS: LoreRepositoryStatusArgs = { revisionOnly: true };

// Same auth read and interpretation as loreLoadRepository's forced auth pass,
// minus the login: a check never opens a browser or clears an identity. A
// session Lore calls valid that the server refused is a revoked token, so
// anything but authless counts as signed out.
async function confirmSignedOut(
  path: string
): Promise<"notLoggedIn" | "authless"> {
  const authEvents: LoreEvent[] = [];
  try {
    await awaitLoreInvoke<LoreAuthLocalUserInfoArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "authLocalUserInfo",
        repositoryPath: path,
        loreLibArgs: { withIdentityToken: true },
      },
      onEvent: (event) => {
        if (
          event.tag === LoreEventTag.COMPLETE ||
          event.tag === LoreEventTag.AUTH_USER_TOKEN ||
          isGrpcTransportLog(event)
        ) {
          authEvents.push(event);
        }
      },
    });
  } catch {
    // A non-zero completion still streams the events interpreted below.
  }
  return interpretAuthEvents(authEvents).isAuthless
    ? "authless"
    : "notLoggedIn";
}

// Asks the server about the open repository for the stale-data and signed-out
// banners. Status reads elsewhere use local data, so this is the only read
// that can see an unreachable server or a signed-out session. It writes no
// repository state, so it stays outside load supersession: a newer load can
// neither cancel it nor discard its outcome, its auth confirmation included.
export const loreCheckRepositoryServer = createAsyncThunk<
  RepositoryServerCheckResult,
  { path: string },
  { state: RootState }
>(
  "lore/checkRepositoryServer",
  async ({ path }, thunkAPI) => {
    const repository = lastLoadedRepositorySelector(thunkAPI.getState());
    const isAuthless = Boolean(repository?.isAuthless);
    const commandId = ulid();
    const outcome = await enqueueLoreCall<RepositoryServerCheckOutcome>(
      // Own key: joining a load's read would share that read's cancellation.
      `${repositoryStatusKey(path, SERVER_CHECK_ARGS)}:serverCheck`,
      async (context) => {
        const evidence: ServerCheckEvidence = {
          notLoggedInLog: false,
          isAuthless,
        };
        try {
          await awaitLoreInvoke<LoreRepositoryStatusArgs>({
            enqueuedAt: context?.enqueuedAt,
            queueRun: context?.run,
            resolveOnComplete: true,
            args: {
              commandId,
              loreLibCall: "repositoryStatus",
              repositoryPath: path,
              loreGlobalArgs: { noBlock: true },
              loreLibArgs: SERVER_CHECK_ARGS,
            },
            onEvent: (event) => {
              if (isNotLoggedInStatusEvent(event)) {
                evidence.notLoggedInLog = true;
              } else if (
                event.tag === LoreEventTag.REPOSITORY_STATUS_REVISION
              ) {
                const {
                  remoteAvailable,
                  remoteAuthorized,
                  remoteUnauthenticated,
                } = event.data;
                evidence.remote = {
                  remoteAvailable,
                  remoteAuthorized,
                  remoteUnauthenticated,
                };
              }
            },
          });
        } catch (err) {
          evidence.failure = isWouldBlockError(err) ? "refused" : "error";
        }
        return classifyServerCheck(evidence);
      },
      {
        minIntervalMs: 0,
        force: false,
        scope: path,
        activity: {
          id: commandId,
          command: "repositoryStatus",
          repositoryPath: path,
          trigger: "background",
        },
      }
    );

    if (outcome === "notLoggedIn") {
      return { path, outcome: await confirmSignedOut(path) };
    }
    return { path, outcome };
  },
  {
    // Local-only repositories have no server to ask.
    condition: ({ path }, { getState }) => {
      const repository = lastLoadedRepositorySelector(getState());
      return repository?.repositoryPath === path && !repository.isLocalOnly;
    },
  }
);
