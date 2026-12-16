// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { realpath } from "node:fs/promises";
import path from "node:path";

import { lore } from "@lore-vcs/sdk";
import {
  LoreEventTag,
  LoreRepositoryInstanceVfs,
} from "@lore-vcs/sdk/types/enums";
import log from "electron-log";

import { displayPath } from "../utils/displayPath";

// A wedged Lore service never completes the instance list. The SDK call
// cannot be cancelled and keeps running after this.
export const VFS_TYPE_READ_TIMEOUT_MS = 5_000;

interface ListedInstance {
  path: string;
  vfsType: LoreRepositoryInstanceVfs;
}

const comparable = (p: string) => {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

// Async so a listed path on a dead share cannot block the main process.
async function comparableRealpath(p: string): Promise<string> {
  try {
    return comparable(await realpath(p));
  } catch {
    return comparable(p);
  }
}

// Native instance lists still running, timed out or not: quit must not call
// the blocking lore.shutdown() while one is.
let runningLists = 0;
// Lists past their timeout and still running. A new list would only hang
// beside them, so reads answer UNKNOWN without one until they end.
let hungLists = 0;
let idleWaiters: Array<() => void> = [];
// Set once quit starts draining: a list started after that could outlive the
// drain and block lore.shutdown().
let closed = false;

function listSettled(): void {
  runningLists -= 1;
  if (runningLists > 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

export function closeVfsTypeReadsWithin(ms: number): Promise<boolean> {
  closed = true;
  if (runningLists === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onIdle = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      idleWaiters = idleWaiters.filter((waiter) => waiter !== onIdle);
      resolve(false);
    }, ms);
    idleWaiters.push(onIdle);
  });
}

// closeVfsTypeReadsWithin is one-way, as at quit; tests share the module.
export function __reopenVfsTypeReadsForTests(): void {
  closed = false;
}

// Reads to the end even after a timeout: stopping the stream does not stop
// the native call, so only its end says it is no longer running.
async function listInstances(
  repositoryRoot: string,
  abandoned: () => boolean
): Promise<ListedInstance[] | undefined> {
  const instances: ListedInstance[] = [];
  let status = 1;
  runningLists += 1;
  try {
    for await (const event of lore
      .repositoryInstanceList({ repositoryPath: repositoryRoot }, {})
      .asyncIter()) {
      if (event.tag === LoreEventTag.REPOSITORY_INSTANCE) {
        instances.push({ path: event.data.path, vfsType: event.data.vfsType });
      } else if (event.tag === LoreEventTag.COMPLETE) {
        status = event.data.status;
      }
    }
  } finally {
    if (abandoned()) hungLists -= 1;
    listSettled();
  }
  return status === 0 ? instances : undefined;
}

async function matchInstance(
  repositoryRoot: string,
  instances: ListedInstance[],
  abandoned: () => boolean
): Promise<LoreRepositoryInstanceVfs> {
  const lexicalTarget = comparable(repositoryRoot);
  const lexical = instances.find((i) => comparable(i.path) === lexicalTarget);
  if (lexical) return lexical.vfsType;
  // Lore may list the instance under another spelling (a symlink, /var vs
  // /private/var on macOS).
  const target = await comparableRealpath(repositoryRoot);
  for (const instance of instances) {
    if (abandoned()) break;
    if ((await comparableRealpath(instance.path)) === target) {
      return instance.vfsType;
    }
  }
  return LoreRepositoryInstanceVfs.UNKNOWN;
}

// Never throws: UNKNOWN is itself the "couldn't tell" answer.
export async function readRepositoryVfsType(
  repositoryRoot: string
): Promise<LoreRepositoryInstanceVfs> {
  if (closed || hungLists > 0) return LoreRepositoryInstanceVfs.UNKNOWN;
  let timedOut = false;
  let listRunning = false;
  const abandoned = () => timedOut;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LoreRepositoryInstanceVfs>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (listRunning) hungLists += 1;
      log.warn(
        `VFS type read timed out after ${VFS_TYPE_READ_TIMEOUT_MS / 1000} s; abandoned, the instance list may still be running (${displayPath(repositoryRoot)})`
      );
      resolve(LoreRepositoryInstanceVfs.UNKNOWN);
    }, VFS_TYPE_READ_TIMEOUT_MS);
  });
  const read = (async () => {
    listRunning = true;
    let instances: ListedInstance[] | undefined;
    try {
      instances = await listInstances(repositoryRoot, abandoned);
    } finally {
      listRunning = false;
    }
    if (!instances) return LoreRepositoryInstanceVfs.UNKNOWN;
    return matchInstance(repositoryRoot, instances, abandoned);
  })().catch((error: unknown) => {
    log.warn(`VFS type read failed (${displayPath(repositoryRoot)}):`, error);
    return LoreRepositoryInstanceVfs.UNKNOWN;
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

// The loaded repository's read, keyed by path so an answer never goes to
// another repository; `result` stays unset while the read runs.
let loadedRead:
  | {
      path: string;
      vfsType: Promise<LoreRepositoryInstanceVfs>;
      result?: LoreRepositoryInstanceVfs;
    }
  | undefined;

// Reuses a read of the same path that is running or found the type; reads
// again after UNKNOWN, so reopening recovers from a timed-out read.
export function refreshLoadedVfsTypeRead(repositoryRoot: string): void {
  if (
    loadedRead?.path === repositoryRoot &&
    loadedRead.result !== LoreRepositoryInstanceVfs.UNKNOWN
  ) {
    return;
  }
  const read: NonNullable<typeof loadedRead> = {
    path: repositoryRoot,
    vfsType: readRepositoryVfsType(repositoryRoot),
  };
  void read.vfsType.then((vfsType) => {
    read.result = vfsType;
  });
  loadedRead = read;
}

export function clearLoadedVfsTypeRead(): void {
  loadedRead = undefined;
}

// repositoryPath is "" when nothing is loaded or another repository was
// loaded during the read.
export async function loadedVfsType(): Promise<{
  repositoryPath: string;
  vfsType: LoreRepositoryInstanceVfs;
}> {
  const none = {
    repositoryPath: "",
    vfsType: LoreRepositoryInstanceVfs.UNKNOWN,
  };
  let read = loadedRead;
  if (!read) return none;
  let vfsType = await read.vfsType;
  // A reopen of the same repository may have started a newer read; follow it.
  // Each read is bounded by its own timeout.
  while (loadedRead !== read) {
    if (loadedRead?.path !== read.path) return none;
    read = loadedRead;
    vfsType = await read.vfsType;
  }
  return { repositoryPath: read.path, vfsType };
}
