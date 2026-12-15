// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lore } from "@lore-vcs/sdk";
import log from "electron-log";

import { createBranchPushSubscription } from "./branchPushSubscription";

import type { BranchPushSubscription } from "./branchPushSubscription";
import type { LoreGlobalArgs } from "@lore-vcs/sdk/types/args";
import type { BranchPushBatch } from "@shared/branchPushes";

const globalsFor = (repositoryPath: string): LoreGlobalArgs =>
  ({ repositoryPath }) as LoreGlobalArgs;

export function createLoreBranchPushSubscription(
  send: (batch: BranchPushBatch) => void
): BranchPushSubscription {
  return createBranchPushSubscription({
    subscribe: (repositoryPath) =>
      lore.notificationSubscribe(globalsFor(repositoryPath), {}).asyncIter(),
    unsubscribe: async (repositoryPath) => {
      for await (const _event of lore
        .notificationUnsubscribe(globalsFor(repositoryPath), {})
        .asyncIter())
        continue;
    },
    send,
    log,
  });
}
