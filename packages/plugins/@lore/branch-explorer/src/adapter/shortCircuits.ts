// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Host-cache short-circuits for the commands that would otherwise
// round-trip to LORE. Each handler reads from the host's already-loaded
// repository state (via `bridge.data`) and emits upstream-shaped events
// directly into the adapter's `emit` sink — zero LORE round-trips.
//
// Revision-history requests route through `commands.stream`:
//   - Branch-known requests → `repository.fetchRevisions` (cohort-batched
//     host-side, same-tick coalescing absorbed by the host impl).
//   - Revision-only requests whose hash the index can resolve → same.
//   - Unresolvable hashes → `repository.revisionHistory` (replaces the
//     legacy `bridge.lore.send` fall-through).

import {
  translateBranchInfoArgs,
  translateBranchListArgs,
  translateRevisionHistoryArgs,
  extractBranchIdFromRevisionHistoryPayload,
} from "./argsTranslation";
import {
  branchInfo as buildBranchInfo,
  unlistedBranchInfo as buildUnlistedBranchInfo,
  branchListBegin as buildBranchListBegin,
  branchListEnd as buildBranchListEnd,
  branchListEntry as buildBranchListEntry,
  complete as buildComplete,
  revisionHistoryEntry as buildRevisionHistoryEntry,
  revisionMetadataSequence,
} from "./upstreamEvents";
import { LOCATION_LOCAL, LOCATION_REMOTE } from "./upstreamTags";

import type { RevisionHistoryArgs } from "./argsTranslation";
import type { CommandHandler } from "./commandRouter";
import type { RevisionByHashIndex } from "./revisionByHashIndex";
import type { UpstreamEvent } from "./upstreamEvents";
import type { LocationCode } from "./upstreamTags";
import type {
  Branch,
  Disposable,
  PluginData,
  PluginCommandsNamespace,
  Revision,
  StreamHandle,
} from "@lore-vcs/desktop-plugins-sdk";

// Legacy revisionBatcher's lengthCeiling; per-branch ancestry cap proven
// on ~2800-revision repos. Prevents the host thunk's low default (25)
// from engaging when the visualizer sends its no-limit Length.
const BRANCH_HISTORY_LENGTH_CEILING = 500;
// Parent backfill only needs the chain to a known revision; unbounded walks
// on main previously pulled the entire history.
const PARENT_HISTORY_LENGTH_CEILING = 100;

// Sink for a lore event correlated to the issuing command. The adapter
// wraps its `emitLore` chokepoint to build the `lore:event` envelope.
export type LoreEventSink = (commandId: string, event: UpstreamEvent) => void;

export interface BranchListHandlerDeps {
  data: Pick<PluginData, "get" | "on">;
  emit: LoreEventSink;
}

export interface BranchListHandlerResult {
  handler: CommandHandler;
  dispose(): void;
}

// Teardown state shared by the cold-cache waits below. `disposed` is re-read
// after every await, so a teardown landing mid-wait neither installs a
// subscription nor emits; `waits` holds one abandon hook per in-flight wait
// for dispose() to call.
interface BranchListLifecycle {
  disposed: boolean;
  waits: Set<() => void>;
}

// `repository.branches` is undefined until the host's first complete branch
// list exists (cold persisted cache). Emitting the empty interim set would
// start the visualizer with no branches and then re-announce every branch as
// branchCreated + branchCommitted once the real list arrived — doubling the
// refresh count. So wait for the first defined value.
//
// Returns null when dispose() abandoned the wait. The host list may never
// arrive, so the wait cannot be relied on to end by itself: its subscription
// is registered with the handler's lifecycle for teardown to remove.
async function getLoadedBranches(
  data: Pick<PluginData, "get" | "on">,
  lifecycle: BranchListLifecycle,
  watchWhileCold: () => Disposable
): Promise<readonly Branch[] | null> {
  const loaded = await data.get("repository.branches");
  if (loaded) return loaded;
  // dispose() can land while data.get is in flight; subscribing now would
  // leave a listener behind that nothing can reach.
  if (lifecycle.disposed) return null;
  return new Promise<readonly Branch[] | null>((resolve) => {
    let sub: Disposable | null = null;
    let resolved = false;
    const watch = watchWhileCold();
    const settle = (branches: readonly Branch[] | null): void => {
      resolved = true;
      watch.dispose();
      sub?.dispose();
      resolve(branches);
    };
    const abandon = (): void => settle(null);
    sub = data.on(
      "repository.branches",
      (branches: Branch[] | undefined): void => {
        if (resolved || !branches) return;
        lifecycle.waits.delete(abandon);
        settle(branches);
      }
    );
    // Replay-1 can fire synchronously inside on(), settling before `sub` was
    // assigned; dispose here so that subscription can't leak.
    if (resolved) {
      sub.dispose();
      return;
    }
    lifecycle.waits.add(abandon);
  });
}

// Project the host's Branch list onto the upstream per-location streaming
// protocol: BRANCH_LIST_BEGIN, N × BRANCH_LIST_ENTRY, BRANCH_LIST_END for
// each requested location (both when the payload names neither), then a
// single COMPLETE so the visualizer's
// per-command bookkeeping clears.
//
// A request issued before the host's first complete branch list parks on a
// `repository.branches` subscription; dispose() removes it and abandons the
// wait, so teardown can't leave a listener waiting for a list that may never
// come.
export function createBranchListHandler(
  deps: BranchListHandlerDeps
): BranchListHandlerResult {
  const lifecycle: BranchListLifecycle = { disposed: false, waits: new Set() };

  const handler: CommandHandler = (commandId, payload) => {
    if (lifecycle.disposed) return;
    void shortCircuitBranchList(commandId, payload, deps, lifecycle);
  };

  function dispose(): void {
    if (lifecycle.disposed) return;
    lifecycle.disposed = true;
    // Each hook settles its own wait; none mutates `waits`, so iterating it
    // directly is safe.
    for (const abandon of lifecycle.waits) abandon();
    lifecycle.waits.clear();
  }

  return { handler, dispose };
}

async function shortCircuitBranchList(
  commandId: string,
  payload: unknown,
  deps: BranchListHandlerDeps,
  lifecycle: BranchListLifecycle
): Promise<void> {
  const { local, remote } = translateBranchListArgs(payload);
  const either = local || remote;
  const locations = (["local", "remote"] as const).filter(
    (name) => !either || (name === "local" ? local : remote)
  );
  let earlyBranchId: string | null = null;
  const watchCurrentBranch = (): Disposable =>
    deps.data.on("repository.currentBranch", (current: Branch | null) => {
      if (earlyBranchId !== null || !current || lifecycle.disposed) return;
      if (!locations.includes("local")) return;
      earlyBranchId = current.id;
      deps.emit(commandId, buildBranchListBegin(LOCATION_LOCAL));
      deps.emit(commandId, buildBranchListEntry(current, LOCATION_LOCAL));
    });
  const branches = await getLoadedBranches(
    deps.data,
    lifecycle,
    watchCurrentBranch
  );
  // Abandoned by dispose(), or torn down while the read was in flight: the
  // visualizer is gone, so emit nothing — not even COMPLETE.
  if (!branches || lifecycle.disposed) return;
  for (const locationName of locations) {
    const locationCode: LocationCode =
      locationName === "local" ? LOCATION_LOCAL : LOCATION_REMOTE;
    const subset = branches.filter((b) => b.location === locationName);
    const early = locationName === "local" ? earlyBranchId : null;
    if (early === null)
      deps.emit(commandId, buildBranchListBegin(locationCode));
    for (const b of subset) {
      if (b.id === early) continue;
      deps.emit(commandId, buildBranchListEntry(b, locationCode));
    }
    const earlyOutsideSubset =
      early !== null && !subset.some((b) => b.id === early);
    deps.emit(
      commandId,
      buildBranchListEnd(
        locationCode,
        subset.length + (earlyOutsideSubset ? 1 : 0)
      )
    );
  }
  deps.emit(commandId, buildComplete());
}

export interface BranchInfoHandlerDeps {
  data: Pick<PluginData, "get">;
  // Last-known category per branch id, filled from the host list; lets a
  // since-deleted branch still be answered authoritatively.
  knownCategories?: Record<string, string>;
  // Category-only replies are limited to these merge-parent lookups, and to
  // personal branches: a forced archive lookup on a removed shared branch must
  // get no info so the visualizer keeps the marker from its previous list
  // entry, even if a probe flagged the id before the removal reached it.
  probedBranches?: Record<string, true>;
  // Settles once personal tombstones have loaded (or on disposal/timeout); an
  // unclassified probed branch waits on it so a cold load doesn't answer empty
  // and make the visualizer drop the merge parent.
  personalIdsReady?: Promise<void>;
  // Resolves when a category for the branch becomes known, so a live id
  // arriving mid-wait ends it without waiting on the archive fetch.
  categoryKnown?: (branch: string) => CategoryWait;
  emit: LoreEventSink;
}

export interface CategoryWait {
  promise: Promise<void>;
  cancel(): void;
}

const PERSONAL_IDS_WAIT_MS = 10_000;

export interface PersonalIdsGate {
  readonly ready: Promise<void>;
  readonly isOpen: boolean;
  open(): void;
  rearm(): void;
}

export function createPersonalIdsGate(): PersonalIdsGate {
  let isOpen = false;
  let resolveCurrent!: () => void;
  let current = new Promise<void>((resolve) => {
    resolveCurrent = resolve;
  });
  return {
    get ready() {
      return current;
    },
    get isOpen() {
      return isOpen;
    },
    open() {
      isOpen = true;
      resolveCurrent();
    },
    rearm() {
      if (!isOpen) return;
      isOpen = false;
      current = new Promise<void>((resolve) => {
        resolveCurrent = resolve;
      });
    },
  };
}

async function waitForPersonalIds(
  ready: Promise<void>,
  categoryKnown?: CategoryWait
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PERSONAL_IDS_WAIT_MS);
  });
  try {
    await Promise.race([ready, timeout, categoryKnown?.promise ?? ready]);
  } finally {
    clearTimeout(timer);
    categoryKnown?.cancel();
  }
}

// Synthesize a branch-info response from the host's branch slice. The slice
// entry already carries everything the upstream branchInfo reducer needs
// (`parent`/`branchPoint` from `stack[0]`, plus pass-throughs). Emits
// COMPLETE only when the payload carries no branch id — no fetch in that
// case, nothing to look up.
export function createBranchInfoHandler(
  deps: BranchInfoHandlerDeps
): CommandHandler {
  return (commandId, payload) => {
    void shortCircuitBranchInfo(commandId, payload, deps);
  };
}

async function shortCircuitBranchInfo(
  commandId: string,
  payload: unknown,
  deps: BranchInfoHandlerDeps
): Promise<void> {
  const { branch } = translateBranchInfoArgs(payload);
  if (branch) {
    const branches = await deps.data.get("repository.branches");
    // Undefined (no complete branch list yet) is just "no match" — COMPLETE
    // still goes out so the visualizer's per-command bookkeeping clears.
    const match = branches?.find((b) => b.id === branch);
    const personalIdsReady = deps.personalIdsReady;
    if (
      !match &&
      !deps.knownCategories?.[branch] &&
      deps.probedBranches?.[branch] &&
      personalIdsReady
    )
      await waitForPersonalIds(personalIdsReady, deps.categoryKnown?.(branch));
    const known = deps.knownCategories?.[branch];
    if (match) deps.emit(commandId, buildBranchInfo(match));
    else if (known === "personal" && deps.probedBranches?.[branch])
      deps.emit(commandId, buildUnlistedBranchInfo(branch, known));
  }
  deps.emit(commandId, buildComplete());
}

export interface RevisionHistoryHandlerLog {
  warn(message: string, ...args: unknown[]): void;
}

export interface RevisionHistoryHandlerDeps {
  commands: Pick<PluginCommandsNamespace, "stream">;
  hashIndex: RevisionByHashIndex;
  emit: LoreEventSink;
  log: RevisionHistoryHandlerLog;
  // Called once per emitted revision entry. The hash index subscribes
  // here so revision-info lookups can resolve hashes to branches.
  onEntry?: (revisionHash: string, branchId: string) => void;
}

export interface RevisionHistoryHandlerResult {
  handler: CommandHandler;
  dispose(): void;
}

// Route a revision-history request through `commands.stream`. Routing:
//
//   1. Payload has `Branch` → stream under that branch via
//      `repository.fetchRevisions`.
//   2. Payload has `Revision` only → look the hash up in the index. Found →
//      stream under the resolved branch (missing-parent backfill).
//   3. Neither resolves → fall through to `repository.revisionHistory`,
//      capped at 100 and stopped at the first host-known revision. The stream
//      sends COMPLETE via its `complete` callback.
export function createRevisionHistoryHandler(
  deps: RevisionHistoryHandlerDeps
): RevisionHistoryHandlerResult {
  // Active stream handles keyed by commandId. A superseding request for the
  // same id cancels the previous handle before starting a new one.
  const activeHandles: Record<string, StreamHandle> = Object.create(null);
  let disposed = false;

  function trackHandle(commandId: string, handle: StreamHandle): void {
    activeHandles[commandId] = handle;
  }

  function untrackHandle(commandId: string): void {
    delete activeHandles[commandId];
  }

  // Cancel any in-flight stream for this commandId (supersede guard).
  function cancelPrevious(commandId: string): void {
    const prev = activeHandles[commandId];
    if (prev) {
      prev.cancel();
      delete activeHandles[commandId];
    }
  }

  const handler: CommandHandler = (commandId, payload) => {
    if (disposed) return;
    cancelPrevious(commandId);
    const args = translateRevisionHistoryArgs(payload);
    const branchId = resolveBranchId(payload, args.revision, deps.hashIndex);
    if (branchId) {
      // Forward `date` only when a Revision cursor is present (a real
      // progressive-load pagination cursor). On the initial-drain path
      // (Branch + date, no Revision) the host would return nothing for a
      // branch older than the date, so a personal branch's single revision
      // would never render; streamRevisions applies the date and keeps the
      // branch's own head.
      const dateToForward = args.revision !== undefined ? args.date : undefined;
      const initialDrainFloor =
        args.revision === undefined ? args.date : undefined;
      // Legacy-parity policy: the ceiling (500) reproduces the legacy
      // adapter's injected lengthCeiling. onlyBranch is forwarded verbatim
      // (the visualizer sends true — the lore-team spine optimization;
      // legacy also always sent true). The Revision cursor is forwarded as
      // `revision` so the host anchors the walk there; without it the
      // host falls back to the branch tip and a top-up past the ceiling
      // replays the newest page instead of extending history.
      streamRevisions(
        commandId,
        branchId,
        dateToForward,
        initialDrainFloor,
        args.revision,
        args.length ?? BRANCH_HISTORY_LENGTH_CEILING,
        args.onlyBranch,
        deps,
        trackHandle,
        untrackHandle
      );
      return;
    }
    streamRevisionHistory(commandId, args, deps, trackHandle, untrackHandle);
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const id of Object.keys(activeHandles)) {
      activeHandles[id].cancel();
      delete activeHandles[id];
    }
  }

  return { handler, dispose };
}

// Stream revisions for a single branch via the cohort-batched host command.
// Emits the upstream-compatible event sequence per revision and populates
// the hash index via onEntry — preserving the batcher's behavior.
function streamRevisions(
  commandId: string,
  branchId: string,
  date: number | undefined,
  floor: number | undefined,
  revision: string | undefined,
  length: number | undefined,
  onlyBranch: boolean | undefined,
  deps: RevisionHistoryHandlerDeps,
  track: (id: string, handle: StreamHandle) => void,
  untrack: (id: string) => void
): void {
  const streamArgs: {
    branchIds: string[];
    date?: number;
    revision?: string;
    length?: number;
    onlyBranch?: boolean;
  } = {
    branchIds: [branchId],
  };
  if (length !== undefined) streamArgs.length = length;
  if (date !== undefined) streamArgs.date = date;
  if (revision !== undefined) streamArgs.revision = revision;
  if (onlyBranch !== undefined) streamArgs.onlyBranch = onlyBranch;

  // Guard against a stream that settles synchronously inside stream():
  // complete/error would untrack before track runs, leaving a stale handle.
  let settled = false;

  const emitRevision = (r: Revision): void => {
    deps.emit(
      commandId,
      buildRevisionHistoryEntry({
        revision: r.revision,
        revisionNumber: r.revisionNumber,
        parent: [r.parent[0] ?? "", r.parent[1] ?? ""],
      })
    );
    for (const m of revisionMetadataSequence(r)) deps.emit(commandId, m);
  };

  // Buffered so the cutoff is applied once the branch's head is known.
  const buffered: Revision[] = [];
  const flushBuffered = (): void => {
    if (floor === undefined) return;
    for (const r of revisionsFromFloor(buffered, branchId, floor)) {
      emitRevision(r);
    }
    buffered.length = 0;
  };

  const handle = deps.commands.stream("repository.fetchRevisions", streamArgs, {
    next(item) {
      for (const r of item.revisions) {
        if (floor === undefined) {
          emitRevision(r);
        } else {
          buffered.push(r);
        }
        deps.onEntry?.(r.revision, branchId);
      }
    },
    error(err) {
      settled = true;
      untrack(commandId);
      deps.log.warn(
        `[branch-explorer/adapter] repository.fetchRevisions stream failed: ${err.message}; id=${commandId}`
      );
      // Emit COMPLETE with failed status (2) for fidelity with legacy
      // LORE COMPLETE events. The visualizer ignores the status field
      // for revision history but the shape matches the SDK's
      // LoreCompleteEventData.
      flushBuffered();
      deps.emit(commandId, buildComplete(2));
    },
    complete() {
      settled = true;
      untrack(commandId);
      flushBuffered();
      deps.emit(commandId, buildComplete());
    },
  });
  if (!settled) track(commandId, handle);
}

// A lane loaded past the visualizer's cutoff, with the fork points it carries
// onto `main`, leaves `main` in fragments that progressive load (extended only
// from the leftmost node) never fills. Like the host's dated walk, each
// first-parent chain stops at its first revision before the cutoff, so an
// out-of-order timestamp cannot leave a hole the visualizer's chain walk stops
// at. The branch's own head is kept so an old branch still renders; another
// branch's revision, such as an empty branch's fork, is not.
function revisionsFromFloor(
  revisions: readonly Revision[],
  branchId: string,
  floor: number
): Revision[] {
  const byId: Record<string, Revision> = Object.create(null);
  const firstParents: Record<string, true> = Object.create(null);
  for (const r of revisions) {
    byId[r.revision] = r;
    if (r.parent[0]) firstParents[r.parent[0]] = true;
  }
  const isBeforeFloor = (r: Revision): boolean =>
    typeof r.metadata?.timestamp === "number" && r.metadata.timestamp < floor;

  const kept: Record<string, true> = Object.create(null);
  for (const head of revisions) {
    if (firstParents[head.revision]) continue;
    let r: Revision | undefined = head;
    if (isBeforeFloor(head) && head.metadata.branch === branchId) {
      kept[head.revision] = true;
      r = byId[head.parent[0]];
    }
    while (r && !kept[r.revision] && !isBeforeFloor(r)) {
      kept[r.revision] = true;
      r = byId[r.parent[0]];
    }
  }
  return revisions.filter((r) => kept[r.revision]);
}

// Fall-through for Revision-only requests whose hash the index can't
// resolve (cross-branch missing-parent backfill). Streams individual
// Revision items via `repository.revisionHistory`.
function streamRevisionHistory(
  commandId: string,
  args: RevisionHistoryArgs,
  deps: RevisionHistoryHandlerDeps,
  track: (id: string, handle: StreamHandle) => void,
  untrack: (id: string) => void
): void {
  // Guard against a stream that settles synchronously inside stream():
  // complete/error would untrack before track runs, leaving a stale handle.
  let settled = false;

  const handle = deps.commands.stream(
    "repository.revisionHistory",
    {
      ...args,
      length: args.length ?? PARENT_HISTORY_LENGTH_CEILING,
      stopAtKnown: true,
    },
    {
      next(revision) {
        const parent0 = revision.parent[0] ?? "";
        const parent1 = revision.parent[1] ?? "";
        deps.emit(
          commandId,
          buildRevisionHistoryEntry({
            revision: revision.revision,
            revisionNumber: revision.revisionNumber,
            parent: [parent0, parent1],
          })
        );
        for (const m of revisionMetadataSequence(revision))
          deps.emit(commandId, m);
      },
      error(err) {
        settled = true;
        untrack(commandId);
        deps.log.warn(
          `[branch-explorer/adapter] repository.revisionHistory stream failed: ${err.message}; id=${commandId}`
        );
        deps.emit(commandId, buildComplete(2));
      },
      complete() {
        settled = true;
        untrack(commandId);
        deps.emit(commandId, buildComplete());
      },
    }
  );
  if (!settled) track(commandId, handle);
}

function resolveBranchId(
  payload: unknown,
  revision: string | undefined,
  hashIndex: RevisionByHashIndex
): string | null {
  const branchId = extractBranchIdFromRevisionHistoryPayload(payload);
  if (branchId) return branchId;
  if (!revision) return null;
  return hashIndex.lookup(revision);
}
