// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Branch-set diff → platform-event synthesis (transport-free port of the
// shim's syncBranchSet). An undefined observation (host has no complete branch
// list yet) is ignored, so the baseline is the first *complete* list rather
// than a cold-cache empty one; the baseline itself emits
// nothing; each later observation diffs against the previous set and emits
// branchCreated / branchArchived / branchSwitched, plus per-(branchId,
// location) tip advances as branchPushed (remote) / branchCommitted (local).
//
// A local tip advance emits branchCommitted only once the new tip is
// readable — the daemon's revision read lags a fresh commit by ~1-2s. The
// poll reserves its FIFO slot at detection time and fills it when the tip
// resolves, so it keeps its place ahead of later synchronous diff events.
// On timeout it releases the slot without emitting (no spurious event).

import { PLATFORM_EVENT_CHANNEL } from "./upstreamTags";

import type { PlatformCallbackPayload } from "@lore-vcs/branch-visualizer";
import type { Branch, Revision } from "@lore-vcs/desktop-plugins-sdk";

// Platform-event tag names the visualizer's platform:event reducer matches
// on. These mirror `PlatformEventTag` from "@lore-vcs/branch-visualizer" but are
// inlined as string literals: importing the enum as a value would pull the
// visualizer's React/EDS runtime (and its CSS) into this pure module.
const BRANCH_CREATED = "branchCreated";
const BRANCH_ARCHIVED = "branchArchived";
const BRANCH_SWITCHED = "branchSwitched";
const BRANCH_PUSHED = "branchPushed";
const BRANCH_COMMITTED = "branchCommitted";
export const BRANCH_PUSHED_COMMAND_PREFIX = "sync-branch-pushed-";

// Read-after-write guard: poll a forced read until the new tip is readable
// before emitting branchCommitted, so the viz's one-branch fetch doesn't read
// a stale snapshot and drop the edge.
export const TIP_CONFIRM_INTERVAL_MS = 400;
export const MAX_ATTEMPTS = 20;

export interface BranchSetSyncDeps {
  // Platform-emit chokepoint (adapter's emitPlatform).
  emit(payload: PlatformCallbackPayload): void;
  // FIFO slot reservation for the async tip-confirm emit. The returned fill
  // fn accepts null to release the slot without emitting (poll timeout).
  reserveSlot(): (payload: PlatformCallbackPayload | null) => void;
  // Forced revision read driving the tip-confirm poll.
  readRevisions(branchId: string): Promise<readonly Revision[]>;
}

export interface BranchSetSync {
  sync(branches: readonly Branch[] | undefined): void;
  // Re-runs tip confirmations that gave up. While hidden the read gates answer
  // from a stale slice, so a fresh tip cannot confirm; called on show.
  replayUnconfirmed(): void;
  // Forgets the previous branch set, so the next complete list becomes the new
  // baseline and emits nothing.
  resetBaseline(): void;
  dispose(): void;
}

const isRealRevision = (rev: string | undefined): rev is string =>
  !!rev && !/^0+$/.test(rev);

const tipKey = (id: string, location: string): string => `${id} ${location}`;

export function createBranchSetSync(deps: BranchSetSyncDeps): BranchSetSync {
  let knownBranchIds: Set<string> | null = null;
  let lastCurrentBranchId: string | null = null;
  let knownTips: Record<string, string> = Object.create(null);
  const pollTimers = new Set<ReturnType<typeof setTimeout>>();
  // Latched by dispose(). Every async continuation re-checks it: a read that
  // resolves after teardown must neither emit nor re-arm the poll by
  // scheduling into the already-cleared pollTimers.
  let disposed = false;

  // Exhausted confirmations, branchId -> tip (latest wins). Already recorded
  // in knownTips, so without replay they would never be announced.
  const unconfirmedTips: Record<string, string> = Object.create(null);

  // Both locations: branchCreated confirms remote-only tips too.
  const knownTipOf = (branchId: string): string | undefined =>
    knownTips[tipKey(branchId, "local")] ??
    knownTips[tipKey(branchId, "remote")];

  const makePayload = (
    tagName: string,
    data: Record<string, string>,
    id: string
  ): PlatformCallbackPayload => ({
    event: JSON.stringify({ tagName, data }),
    commandId: id,
    commandName: PLATFORM_EVENT_CHANNEL,
  });

  const emitBranchEvent = (
    tagName: string,
    data: Record<string, string>,
    id: string
  ): void => {
    deps.emit(makePayload(tagName, data, id));
  };

  // Emit branchCommitted only once the new tip is readable (see TIP_CONFIRM_*),
  // so the viz picks it up in one fetch instead of a full graph remount.
  const emitBranchCommittedWhenReadable = (
    branchId: string,
    tip: string
  ): void => {
    const id = `sync-branch-committed-${branchId}`;
    // Reserve the FIFO slot now (sync, at detection time); the poll fills it
    // when the tip becomes readable, or releases it (null) on timeout.
    const deliver = deps.reserveSlot();
    const emit = (): void => {
      if (unconfirmedTips[branchId] === tip) delete unconfirmedTips[branchId];
      deliver(makePayload(BRANCH_COMMITTED, { branchId, revisionId: tip }, id));
    };
    let attempts = 0;
    const poll = (): void => {
      attempts += 1;
      const retryOrGiveUp = (): void => {
        if (disposed) return;
        if (attempts >= MAX_ATTEMPTS) {
          // Give up without a spurious emit; release the reserved slot so a
          // hidden-mode buffer isn't wedged behind it. Parked for replay, unless
          // the branch has advanced: an older poll must not clobber a newer tip.
          if (knownTipOf(branchId) === tip) unconfirmedTips[branchId] = tip;
          deliver(null);
          return;
        }
        const timer = setTimeout(() => {
          pollTimers.delete(timer);
          poll();
        }, TIP_CONFIRM_INTERVAL_MS);
        pollTimers.add(timer);
      };
      void deps
        .readRevisions(branchId)
        .then((revs) => {
          if (disposed) return;
          if (revs.some((r) => r.revision === tip)) emit();
          else retryOrGiveUp();
        })
        .catch(retryOrGiveUp);
    };
    poll();
  };

  const sync = (branches: readonly Branch[] | undefined): void => {
    if (disposed) return;
    // No complete host branch list yet: never let it become the baseline, or
    // the real list would diff as "every branch created".
    if (!branches) return;
    const ids = new Set(branches.map((b) => b.id));
    const current = branches.find((b) => b.isCurrent);
    const currentId = current?.id ?? null;

    const newTips: Record<string, string> = Object.create(null);
    for (const b of branches) {
      if (isRealRevision(b.latest))
        newTips[tipKey(b.id, b.location)] = b.latest;
    }

    if (knownBranchIds === null) {
      knownBranchIds = ids;
      lastCurrentBranchId = currentId;
      knownTips = newTips;
      return;
    }

    for (const id of ids) {
      if (!knownBranchIds.has(id)) {
        emitBranchEvent(
          BRANCH_CREATED,
          { branchId: id },
          `sync-branch-created-${id}`
        );
        // branchCreated only fetches branch info, so also load the new
        // branch's revisions; without this it renders bare and merge edges
        // can't draw.
        const tip =
          newTips[tipKey(id, "local")] ?? newTips[tipKey(id, "remote")];
        if (isRealRevision(tip)) emitBranchCommittedWhenReadable(id, tip);
      }
    }
    for (const id of knownBranchIds) {
      if (!ids.has(id)) {
        emitBranchEvent(
          BRANCH_ARCHIVED,
          { branchId: id },
          `sync-branch-deleted-${id}`
        );
      }
    }
    if (currentId && currentId !== lastCurrentBranchId) {
      const latest = current?.latest;
      if (isRealRevision(latest)) {
        emitBranchEvent(
          BRANCH_SWITCHED,
          { branchId: currentId, revisionId: latest },
          `sync-branch-switched-${currentId}`
        );
      }
    }
    for (const b of branches) {
      if (!isRealRevision(b.latest)) continue;
      const key = tipKey(b.id, b.location);
      const prev = knownTips[key];
      if (prev === b.latest) continue;
      // A first-seen tip on a brand-new branch is loaded via branchCreated;
      // only advancing tips on already-known branches commit/push.
      if (prev === undefined && !knownBranchIds.has(b.id)) continue;
      if (b.location === "remote") {
        emitBranchEvent(
          BRANCH_PUSHED,
          { branchId: b.id, revisionId: b.latest },
          `${BRANCH_PUSHED_COMMAND_PREFIX}${b.id}`
        );
      } else {
        emitBranchCommittedWhenReadable(b.id, b.latest);
      }
    }
    knownBranchIds = ids;
    lastCurrentBranchId = currentId;
    knownTips = newTips;
  };

  const replayUnconfirmed = (): void => {
    if (disposed) return;
    for (const branchId of Object.keys(unconfirmedTips)) {
      const tip = unconfirmedTips[branchId];
      delete unconfirmedTips[branchId];
      // Drop stale tips (branch advanced; the newer tip ran its own confirm).
      if (knownTipOf(branchId) !== tip) continue;
      emitBranchCommittedWhenReadable(branchId, tip);
    }
  };

  // Called when the host list changes scope (Remote toggled): diffing across
  // that change would report every remote-only branch as created or deleted.
  const resetBaseline = (): void => {
    knownBranchIds = null;
    lastCurrentBranchId = null;
    knownTips = Object.create(null);
    for (const branchId of Object.keys(unconfirmedTips)) {
      delete unconfirmedTips[branchId];
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const timer of pollTimers) clearTimeout(timer);
    pollTimers.clear();
  };

  return { sync, replayUnconfirmed, resetBaseline, dispose };
}
