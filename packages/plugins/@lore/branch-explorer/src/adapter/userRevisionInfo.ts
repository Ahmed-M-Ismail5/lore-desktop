// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Handlers for the two commands the shim never short-circuited — it passed
// them through to `lore.send` (see the shim's passthroughHandler). In-process
// there is no LORE to fall through to, so:
//
//   USER_INFO      → resolve display names via commands.call("repository.users"),
//                    emit one AUTH_USER_INFO event per resolved user, then COMPLETE.
//                    Id-less (the viz's current-user probe): answer from
//                    "repository.currentUser", waiting a bounded time for it.
//   REVISION_INFO  → serve from already-loaded revision data (hash index →
//                    branch → data.get("repository.revisions")). A hash that is
//                    not loaded (e.g. on a deleted or archived branch) falls
//                    through to `repository.revisionHistory`. The reply carries
//                    the revision's metadata, including its `branch`. If still
//                    unresolvable, emit COMPLETE (graceful no-op) and log.
//
// The visualizer issues REVISION_INFO id-less too; with no revision hash to
// look up it degrades to COMPLETE.

import {
  translateAuthUserInfoArgs,
  translateRevisionInfoArgs,
} from "./argsTranslation";
import {
  complete as buildComplete,
  revisionMetadataSequence,
} from "./upstreamEvents";
import { AUTH_USER_INFO_TAG, REVISION_INFO_TAG } from "./upstreamTags";

import type { CommandHandler } from "./commandRouter";
import type { RevisionByHashIndex } from "./revisionByHashIndex";
import type { LoreEventSink } from "./shortCircuits";
import type { UpstreamEvent } from "./upstreamEvents";
import type {
  Disposable,
  PluginData,
  PluginCommandsNamespace,
  Revision,
  StreamHandle,
} from "@lore-vcs/desktop-plugins-sdk";

function authUserInfo(id: string, name: string): UpstreamEvent {
  return {
    tag: AUTH_USER_INFO_TAG,
    tagName: "authUserInfo",
    data: { id, name },
  };
}

function revisionInfo(r: Revision): UpstreamEvent {
  return {
    tag: REVISION_INFO_TAG,
    tagName: "revisionInfo",
    data: {
      revision: r.revision,
      revisionNumber: r.revisionNumber,
      parent: r.parent,
    },
  };
}

export interface UserInfoHandlerLog {
  info(message: string, ...args: unknown[]): void;
}

export interface UserInfoHandlerDeps {
  commands: Pick<PluginCommandsNamespace, "call">;
  data: Pick<PluginData, "get" | "on">;
  emit: LoreEventSink;
  log: UserInfoHandlerLog;
}

export interface UserInfoHandlerResult {
  handler: CommandHandler;
  dispose(): void;
}

// How long an open current-user probe waits for the host to learn the user.
// Covers an authless server's lookup, which queues behind the repository
// load's own lore calls, with room for a slow load; past that the user is
// treated as unknown rather than holding a subscription indefinitely.
export const CURRENT_USER_WAIT_MS = 15_000;

type CurrentUser = { id: string; name: string };

// Same shape as the branch-list handler's lifecycle: `waits` holds one abandon
// hook per open probe so dispose() can end them without emitting.
interface UserInfoLifecycle {
  disposed: boolean;
  waits: Set<() => void>;
}

export function createUserInfoHandler(
  deps: UserInfoHandlerDeps
): UserInfoHandlerResult {
  const lifecycle: UserInfoLifecycle = { disposed: false, waits: new Set() };

  const handler: CommandHandler = (commandId, payload) => {
    if (lifecycle.disposed) return;
    void resolveUserInfo(commandId, payload, deps, lifecycle);
  };

  function dispose(): void {
    if (lifecycle.disposed) return;
    lifecycle.disposed = true;
    for (const abandon of lifecycle.waits) abandon();
    lifecycle.waits.clear();
  }

  return { handler, dispose };
}

async function resolveUserInfo(
  commandId: string,
  payload: unknown,
  deps: UserInfoHandlerDeps,
  lifecycle: UserInfoLifecycle
): Promise<void> {
  const { userIds } = translateAuthUserInfoArgs(payload);
  // Id-less USER_INFO is the viz's current-user probe: the one event it gets
  // back becomes its "me", which gates menus on other users' personal
  // branches. The viz sends it once, on mount, and accepts the answer whenever
  // it arrives, so an unknown user keeps the probe open until one is known.
  if (!userIds || userIds.length === 0) {
    const user =
      (await readCurrentUser(deps)) ??
      (lifecycle.disposed ? null : await waitForCurrentUser(deps, lifecycle));
    if (lifecycle.disposed) return;
    if (user) {
      deps.emit(commandId, authUserInfo(user.id, user.name));
    } else {
      deps.log.info(
        `[branch-explorer/adapter] current user unknown; id=${commandId}; emitting COMPLETE`
      );
    }
    deps.emit(commandId, buildComplete());
    return;
  }
  const resolved = await deps.commands.call("repository.users", {
    userIds: [...userIds],
  });
  // Emit only for resolved users; the viz caches ids left unresolved at
  // COMPLETE as "[unknown]", so skipping null entries preserves that path.
  for (const id of userIds) {
    const entry = resolved[id];
    if (entry) deps.emit(commandId, authUserInfo(id, entry.name));
  }
  deps.emit(commandId, buildComplete());
}

const asCurrentUser = (value: unknown): CurrentUser | null => {
  const user = value as Partial<CurrentUser> | null | undefined;
  return typeof user?.id === "string" &&
    user.id &&
    typeof user.name === "string"
    ? { id: user.id, name: user.name }
    : null;
};

async function readCurrentUser(
  deps: UserInfoHandlerDeps
): Promise<CurrentUser | null> {
  try {
    return asCurrentUser(await deps.data.get("repository.currentUser"));
  } catch {
    return null;
  }
}

// Resolves with the first known user, or null on timeout or dispose().
function waitForCurrentUser(
  deps: UserInfoHandlerDeps,
  lifecycle: UserInfoLifecycle
): Promise<CurrentUser | null> {
  return new Promise((resolve) => {
    let sub: Disposable | null = null;
    let settled = false;
    const settle = (user: CurrentUser | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lifecycle.waits.delete(abandon);
      sub?.dispose();
      resolve(user);
    };
    const abandon = (): void => settle(null);
    const timer = setTimeout(abandon, CURRENT_USER_WAIT_MS);
    lifecycle.waits.add(abandon);
    try {
      sub = deps.data.on("repository.currentUser", (value: unknown) => {
        const user = asCurrentUser(value);
        if (user) settle(user);
      });
    } catch {
      // A denied or failed subscription can never deliver a user.
      settle(null);
      return;
    }
    // Replay-1 can settle synchronously inside on(), before `sub` was assigned.
    if (settled) sub.dispose();
  });
}

export interface RevisionInfoHandlerLog {
  info(message: string, ...args: unknown[]): void;
}

export interface RevisionInfoHandlerDeps {
  commands: Pick<PluginCommandsNamespace, "stream">;
  data: Pick<PluginData, "get">;
  hashIndex: RevisionByHashIndex;
  // In-flight probes, so the owner can cancel them on disposal.
  streams?: Set<StreamHandle>;
  isDisposed?: () => boolean;
  // Branch ids seen in revision-info replies: the only ones the branch-info
  // handler may answer category-only.
  probedBranches?: Record<string, true>;
  probeLimiter?: ProbeLimiter;
  emit: LoreEventSink;
  log: RevisionInfoHandlerLog;
}

export const MAX_CONCURRENT_PROBES = 3;

export interface ProbeLimiter {
  run(task: () => Promise<Revision | null>): Promise<Revision | null>;
  clear(): void;
}

export function createProbeLimiter(max = MAX_CONCURRENT_PROBES): ProbeLimiter {
  let active = 0;
  let queue: Array<{
    task: () => Promise<Revision | null>;
    resolve: (value: Revision | null) => void;
  }> = [];
  const pump = (): void => {
    while (active < max && queue.length) {
      const next = queue.shift()!;
      active++;
      next
        .task()
        .catch(() => null)
        .then((value) => {
          active--;
          next.resolve(value);
          pump();
        });
    }
  };
  return {
    run: (task) =>
      new Promise((resolve) => {
        queue.push({ task, resolve });
        pump();
      }),
    clear() {
      const dropped = queue;
      queue = [];
      for (const item of dropped) item.resolve(null);
    },
  };
}

export function createRevisionInfoHandler(
  deps: RevisionInfoHandlerDeps
): CommandHandler {
  return (commandId, payload) => {
    void resolveRevisionInfo(commandId, payload, deps);
  };
}

async function resolveRevisionInfo(
  commandId: string,
  payload: unknown,
  deps: RevisionInfoHandlerDeps
): Promise<void> {
  const { revision } = translateRevisionInfoArgs(payload);
  const found = revision ? await lookupRevision(revision, deps) : null;
  if (found) {
    const probedBranch = found.metadata?.branch;
    if (deps.probedBranches && probedBranch) {
      // A listed branch is never category-probed; flagging it would leak the
      // category-only reply into a later forced archive lookup after removal.
      const listed = await deps.data
        .get("repository.branches")
        .catch(() => null);
      if (!listed?.some((b) => b.id === probedBranch))
        deps.probedBranches[probedBranch] = true;
    }
    deps.emit(commandId, revisionInfo(found));
    for (const m of revisionMetadataSequence(found)) deps.emit(commandId, m);
  } else {
    const truncated = revision ? revision.slice(0, 12) : "none";
    deps.log.info(
      `[branch-explorer/adapter] revisionInfo unresolved; id=${commandId} revision=${truncated}; emitting COMPLETE`
    );
  }
  deps.emit(commandId, buildComplete());
}

// Resolve a revision hash to its full record via the hash index (hash →
// branchId) then the branch's cached revisions; otherwise ask the host.
async function lookupRevision(
  hash: string,
  deps: RevisionInfoHandlerDeps
): Promise<Revision | null> {
  const branchId = deps.hashIndex.lookup(hash);
  if (branchId) {
    const revisions = await deps.data.get("repository.revisions", {
      branchId,
    });
    const cached = revisions.find((r) => r.revision === hash);
    if (cached) return cached;
  }
  // Disposal clears tracked streams; a probe started now would never be cancelled.
  if (deps.isDisposed?.()) return null;
  const limiter = deps.probeLimiter;
  return limiter
    ? limiter.run(() =>
        deps.isDisposed?.() ? Promise.resolve(null) : fetchRevision(hash, deps)
      )
    : fetchRevision(hash, deps);
}

// The history walk yields the anchor revision first; cancel once it arrives
// so the walk does not run on through ancestors.
function fetchRevision(
  hash: string,
  deps: RevisionInfoHandlerDeps
): Promise<Revision | null> {
  return new Promise((resolve) => {
    let handle: StreamHandle | null = null;
    let settled = false;
    const settle = (value: Revision | null): void => {
      if (settled) return;
      settled = true;
      if (handle) deps.streams?.delete(handle);
      handle?.cancel();
      resolve(value);
    };
    try {
      handle = deps.commands.stream(
        "repository.revisionHistory",
        { revision: hash, length: 1 },
        {
          next(revision) {
            if (revision.revision !== hash) return;
            // Not indexed: a hash-index hit would route the follow-up walk
            // through fetchRevisions and lose its stop-at-known behavior.
            settle(revision);
          },
          error(err) {
            deps.log.info(
              `[branch-explorer/adapter] repository.revisionHistory failed for revisionInfo: ${err.message}`
            );
            settle(null);
          },
          complete() {
            settle(null);
          },
        }
      );
    } catch {
      settle(null);
      return;
    }
    if (settled) (handle as StreamHandle | null)?.cancel();
    else if (handle) deps.streams?.add(handle);
  });
}
