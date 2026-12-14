// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { subscribeGlobalBatch } from "@renderer/utils/loreEventDispatcher";

import {
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
} from "../slices/branchesSlice";
import { updateRevisionLocal } from "../slices/repositoriesSlice";
import { loreRevisionHistoryEntries } from "../slices/revisionsSlice";
import { loreUserInfoEntry } from "../slices/usersSlice";

import type { BranchListMetadata } from "../actions/loreBranchList";
import type { RevisionHistoryMetadata } from "../actions/loreRevisionHistory";
import type { UserInfoMetadata } from "../actions/loreUserInfo";
import type { RevisionHistoryEntriesPayload } from "../slices/revisionsSlice";
import type { AppDispatch, RootState } from "../store";
import type {
  LoreEventTagLoreEventMap,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";

// Keyed by commandId (user/runtime-controlled ulid) — Object.create(null)
// prevents a commandId like "__proto__" from corrupting these lookups.
const partialRevisionEntries: {
  [commandId: string]: {
    event: LoreRevisionHistoryEntryEventData;
    metadata: RevisionHistoryMetadata;
  };
} = Object.create(null);

const branchSwitchState: {
  [commandId: string]: {
    revision: string;
    metadata: { repositoryId: string };
  };
} = Object.create(null);

export const loreMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) => (next) => {
    // Clean up per-command buffers when a command finishes (success or failure).
    // Without this, commands that error before their expected terminal event
    // (COMPLETE / BRANCH_SWITCH_END) would leak entries forever.
    window.api.onLoreInvokeEnd((_ipcEvent, { commandId }) => {
      delete partialRevisionEntries[commandId];
      delete branchSwitchState[commandId];
    });

    // One batch = one IPC flush for one command. High-volume streams fold into
    // a single dispatch; the rest stay per-event, firing at most once anyway.
    subscribeGlobalBatch((events, { commandId, metadata }) => {
      const branchListEntries: Array<
        LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_ENTRY]
      > = [];
      const revisionEntries: RevisionHistoryEntriesPayload["entries"] = [];

      const flushBranchListEntries = () => {
        if (branchListEntries.length === 0) return;
        storeApi.dispatch(
          loreBranchListEntries({
            commandId,
            events: branchListEntries.splice(0),
            metadata: metadata as BranchListMetadata,
          })
        );
      };

      for (const event of events) {
        // The archived-branch probe streams branch-list events without
        // metadata; skip folding them so tombstones stay out of the live slice
        // (and don't loop onDidChangeBranches → refetch). The reducers also
        // dereference metadata.repositoryId.
        const isBranchListEvent =
          event.tag === LoreEventTag.BRANCH_LIST_BEGIN ||
          event.tag === LoreEventTag.BRANCH_LIST_ENTRY ||
          event.tag === LoreEventTag.BRANCH_LIST_END;
        if (isBranchListEvent && !metadata) continue;

        if (event.tag === LoreEventTag.BRANCH_LIST_BEGIN) {
          // BEGIN clears the fetched-ids accumulator pending entries feed.
          flushBranchListEntries();
          storeApi.dispatch(
            loreBranchListBegin({
              commandId,
              event,
              metadata: metadata as BranchListMetadata,
            })
          );
        }
        if (event.tag === LoreEventTag.BRANCH_LIST_ENTRY) {
          branchListEntries.push(event);
        }
        if (event.tag === LoreEventTag.BRANCH_LIST_END) {
          // END prunes branches missing from the fetched ids, which the
          // pending entries are.
          flushBranchListEntries();
          storeApi.dispatch(
            loreBranchListEnd({
              commandId,
              event,
              metadata: metadata as BranchListMetadata,
            })
          );
        }

        if (event.tag === LoreEventTag.REVISION_HISTORY_ENTRY) {
          const typedMetadata = metadata as RevisionHistoryMetadata;
          // An entry is complete only once the next one (or COMPLETE) arrives,
          // since trailing METADATA events amend it.
          if (partialRevisionEntries[commandId]) {
            revisionEntries.push(partialRevisionEntries[commandId]);
          }
          partialRevisionEntries[commandId] = {
            event: event.data,
            metadata: typedMetadata,
          };
        } else if (partialRevisionEntries[commandId]) {
          if (event.tag === LoreEventTag.METADATA) {
            const { tag: _tag, ...eventContent } = event;
            partialRevisionEntries[commandId] = {
              event: partialRevisionEntries[commandId].event,
              metadata: {
                ...partialRevisionEntries[commandId].metadata,
                [eventContent.data.key]: eventContent.data.value.data,
              },
            };
          }
          if (event.tag === LoreEventTag.COMPLETE) {
            revisionEntries.push(partialRevisionEntries[commandId]);
            delete partialRevisionEntries[commandId];
          }
        }

        if (event.tag === LoreEventTag.AUTH_USER_INFO) {
          const typedMetadata = metadata as UserInfoMetadata | undefined;
          if (typedMetadata?.repositoryId) {
            storeApi.dispatch(
              loreUserInfoEntry({
                commandId,
                event,
                metadata: typedMetadata,
              })
            );
          }
        }

        if (event.tag === LoreEventTag.BRANCH_SWITCH_BEGIN) {
          const typedMetadata = metadata as
            | { repositoryId: string }
            | undefined;
          if (typedMetadata?.repositoryId) {
            branchSwitchState[commandId] = {
              revision: "",
              metadata: typedMetadata,
            };
          }
        }

        if (event.tag === LoreEventTag.REVISION_SYNC_REVISION) {
          if (branchSwitchState[commandId]) {
            branchSwitchState[commandId].revision = event.data.revision;
          }
        }

        if (event.tag === LoreEventTag.BRANCH_SWITCH_END) {
          if (branchSwitchState[commandId]) {
            storeApi.dispatch(
              updateRevisionLocal({
                commandId,
                revision: branchSwitchState[commandId].revision,
                metadata: branchSwitchState[commandId].metadata,
              })
            );
            delete branchSwitchState[commandId];
          }
        }

        // Map more Lore events...
      }

      flushBranchListEntries();

      if (revisionEntries.length > 0) {
        storeApi.dispatch(
          loreRevisionHistoryEntries({ entries: revisionEntries })
        );
      }
    });

    return (action) => {
      next(action);
    };
  };
