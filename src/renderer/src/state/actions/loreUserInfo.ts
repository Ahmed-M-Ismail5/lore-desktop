// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { enqueueLoreCall } from "@renderer/utils/loreQueue";
import { ulid } from "ulid";

import type { LoreAuthUserInfoArgs } from "@lore-vcs/sdk/types/args";

export interface UserInfoMetadata {
  repositoryId: string;
}

type UserInfoArgs = {
  path: string;
  userIds: string[];
  force?: boolean;
} & UserInfoMetadata;

export const loreUserInfo = createAsyncThunk<void, UserInfoArgs>(
  "lore/userInfo",
  async ({ path, repositoryId, userIds, force = false }) => {
    const sortedUserIds = [...userIds].sort();
    // Key on the full id set: a first-char-only key collides across batches
    // (e.g. revision authors vs. branch creator), deduping the later batch away
    // so those users never resolve.
    const key = `usersInfo:${repositoryId}:${sortedUserIds.join(",")}`;

    const commandId = ulid();
    await enqueueLoreCall(
      key,
      (context) =>
        awaitLoreInvoke<LoreAuthUserInfoArgs>({
          enqueuedAt: context?.enqueuedAt,
          queueRun: context?.run,
          args: {
            commandId,
            loreLibCall: "authUserInfo",
            loreLibArgs: {
              userIds,
            },
            repositoryPath: path,
            metadata: {
              repositoryId,
            },
          },
        }),
      {
        minIntervalMs: 5_000,
        force,
        scope: path,
        priority: "background",
        activity: {
          id: commandId,
          command: "authUserInfo",
          repositoryPath: path,
          trigger: "background",
        },
      }
    );

    return;
  }
);
