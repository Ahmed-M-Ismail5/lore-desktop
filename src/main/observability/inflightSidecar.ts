// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { join } from "node:path";

import { isLoreCommandName } from "../lore-allowlist";

import type {
  AbandonedCommandRecord,
  InFlightCommandSnapshot,
  Lane,
  StuckLevel,
} from "./types";

export type SidecarFs = Pick<
  typeof nodeFs,
  | "constants"
  | "mkdirSync"
  | "openSync"
  | "writeFileSync"
  | "closeSync"
  | "renameSync"
  | "rmSync"
  | "readdirSync"
  | "lstatSync"
  | "fstatSync"
  | "readSync"
>;

type Log = { warn(...a: unknown[]): void };

export interface SidecarCommand {
  command: string;
  lane: Lane;
  phase: InFlightCommandSnapshot["phase"];
  ageMs: number;
  startedAt: number;
  lockWaitWarned: boolean;
  highestLevel?: StuckLevel;
}

export const SIDECAR_MIN_WALL_MS = 5_000;
const WARN_THROTTLE_MS = 60_000;
// Bounds the work a planted file can cause; the writer keeps under it too.
export const MAX_SIDECAR_BYTES = 256 * 1024;
// Room for the envelope around the commands, with any `truncated` count.
const ENVELOPE_BYTES = 64;
// Windows reports sharing violations (an antivirus or indexer holding the file)
// as EPERM or EBUSY; they clear quickly, and main must not sleep.
const SHARING_RETRIES = 3;
// Only names this module writes; [1-9] keeps pid 0 and leading zeros out.
const SIDECAR_NAME = /^inflight-([1-9]\d*)\.json$/;
const TEMP_NAME = /^inflight-([1-9]\d*)\.[0-9a-f]{16}\.tmp$/;
const CLAIMED_NAME = /^inflight-[1-9]\d*\.claimed-([1-9]\d*)-[0-9a-f]{16}$/;
const LANES: Record<string, true> = Object.assign(Object.create(null), {
  "in-process": true,
  "shared-worker": true,
  "dedicated-worker": true,
  "revision-history-worker": true,
  "main-direct": true,
});
const PHASES: Record<string, true> = Object.assign(Object.create(null), {
  queued: true,
  waiting: true,
  streaming: true,
});
const LEVELS: Record<string, true> = Object.assign(Object.create(null), {
  1: true,
  2: true,
  4: true,
});

export function sidecarFileNameFor(pid: number): string {
  return `inflight-${pid}.json`;
}

const defaultRandomSuffix = () => randomBytes(8).toString("hex");

const errorCode = (err: unknown) =>
  (err as { code?: unknown } | undefined)?.code;

// EPERM means the pid exists but belongs to someone else, so only ESRCH is dead.
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) !== "ESRCH";
  }
}

function withSharingRetry<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      const code = errorCode(err);
      if (
        attempt >= SHARING_RETRIES ||
        (code !== "EPERM" && code !== "EBUSY")
      ) {
        throw err;
      }
    }
  }
}

function throttledWarner(log: Log, now: () => number) {
  let lastWarnAt = -Infinity;
  return (message: string, err?: unknown) => {
    try {
      const at = now();
      if (at - lastWarnAt < WARN_THROTTLE_MS) return;
      lastWarnAt = at;
      log.warn(message, err);
    } catch {
      // Nowhere left to report it.
    }
  };
}

// Keeps the oldest commands, the likeliest to be stuck, and counts the rest.
function serializeBounded(commands: SidecarCommand[]): string {
  const oldestFirst = [...commands].sort((a, b) => a.startedAt - b.startedAt);
  const kept: SidecarCommand[] = [];
  let bytes = ENVELOPE_BYTES;
  for (const c of oldestFirst) {
    const size = Buffer.byteLength(JSON.stringify(c)) + 1;
    if (bytes + size > MAX_SIDECAR_BYTES) break;
    bytes += size;
    kept.push(c);
  }
  return JSON.stringify({
    schemaVersion: 1,
    truncated: oldestFirst.length - kept.length,
    commands: kept,
  });
}

export function createInflightSidecar(opts: {
  dir: string;
  pid: number;
  log: Log;
  now?: () => number;
  fs?: SidecarFs;
  randomSuffix?: () => string;
}) {
  const fs = opts.fs ?? nodeFs;
  const now = opts.now ?? Date.now;
  const randomSuffix = opts.randomSuffix ?? defaultRandomSuffix;
  const filePath = join(opts.dir, sidecarFileNameFor(opts.pid));
  const warn = throttledWarner(opts.log, now);
  // Assumed present at start, so a file left by an earlier run of this pid goes.
  let present = true;
  // The logs folder may not exist until the journal's first flush.
  let dirReady = false;

  function remove(): void {
    if (!present) return;
    try {
      withSharingRetry(() => fs.rmSync(filePath, { force: true }));
      present = false;
    } catch (err) {
      warn("[observability] could not remove the in-flight file", err);
    }
  }

  function write(commands: SidecarCommand[]): void {
    if (commands.length === 0) {
      remove();
      return;
    }
    let tempPath: string;
    let created = false;
    let openFd: number | undefined;
    try {
      const content = serializeBounded(commands);
      if (!dirReady) {
        fs.mkdirSync(opts.dir, { recursive: true });
        dirReady = true;
      }
      // Unpredictable and created exclusively, so nothing planted at the
      // name is written through; not matched by SIDECAR_NAME, so a scan
      // never reads a half-written file.
      tempPath = join(opts.dir, `inflight-${opts.pid}.${randomSuffix()}.tmp`);
      openFd = fs.openSync(tempPath, "wx", 0o600);
      created = true;
      fs.writeFileSync(openFd, content);
      const fd = openFd;
      // Cleared first: after a failed close the fd may be reused, so it is
      // never closed twice.
      openFd = undefined;
      fs.closeSync(fd);
    } catch (err) {
      warn("[observability] could not write the in-flight file", err);
      if (openFd !== undefined) {
        try {
          fs.closeSync(openFd);
        } catch {
          // Nothing more to do with a descriptor that will not close.
        }
      }
      // A failed exclusive open leaves whatever is at the name alone.
      if (created) removeTemp(tempPath!);
      return;
    }
    try {
      // Replaces the previous file in one step, so it stays valid on failure.
      withSharingRetry(() => fs.renameSync(tempPath, filePath));
      present = true;
    } catch (err) {
      warn("[observability] could not write the in-flight file", err);
      removeTemp(tempPath);
    }
  }

  function removeTemp(tempPath: string): void {
    try {
      withSharingRetry(() => fs.rmSync(tempPath, { force: true }));
    } catch {
      // Its pid is ours, so the next launch's scan removes it.
    }
  }

  return { write, remove };
}

const isNonNegativeNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// process.kill rejects a pid above INT32_MAX with ERR_INVALID_ARG_TYPE, which
// the liveness check would read as alive forever.
const MAX_PID = 0x7fffffff;

function pidOf(digits: string): number | undefined {
  const pid = Number(digits);
  return Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_PID
    ? pid
    : undefined;
}

interface ParsedSidecar {
  commands: SidecarCommand[];
  truncated: number;
}

// Fields are rebuilt one by one, so a tampered file cannot add anything else.
// Command names are checked against the allowlist, which covers every name the
// timeline records, main-direct calls included.
function parseSidecar(text: string): ParsedSidecar | undefined {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { schemaVersion, truncated, commands } = parsed as Record<
    string,
    unknown
  >;
  if (schemaVersion !== 1 || !isCount(truncated) || !Array.isArray(commands)) {
    return undefined;
  }
  const result: SidecarCommand[] = [];
  for (const raw of commands) {
    if (typeof raw !== "object" || raw === null) return undefined;
    const c = raw as Record<string, unknown>;
    if (
      !isLoreCommandName(c.command) ||
      typeof c.lane !== "string" ||
      !LANES[c.lane] ||
      typeof c.phase !== "string" ||
      !PHASES[c.phase] ||
      !isNonNegativeNumber(c.ageMs) ||
      !isNonNegativeNumber(c.startedAt) ||
      typeof c.lockWaitWarned !== "boolean" ||
      (c.highestLevel !== undefined &&
        (typeof c.highestLevel !== "number" || !LEVELS[String(c.highestLevel)]))
    ) {
      return undefined;
    }
    const command: SidecarCommand = {
      command: c.command,
      lane: c.lane as Lane,
      phase: c.phase as SidecarCommand["phase"],
      ageMs: c.ageMs,
      startedAt: c.startedAt,
      lockWaitWarned: c.lockWaitWarned,
    };
    if (c.highestLevel !== undefined) {
      command.highestLevel = c.highestLevel as StuckLevel;
    }
    result.push(command);
  }
  return { commands: result, truncated };
}

// Windows has no O_NOFOLLOW, so the open may follow a link: lstat first, then
// require the opened descriptor to be that same file (dev and ino) before
// reading. O_NONBLOCK keeps a planted FIFO from blocking the open.
function readClaimed(
  fs: SidecarFs,
  path: string
): { text: string; mtimeMs: number } | undefined {
  const linkStat = fs.lstatSync(path);
  if (!linkStat.isFile()) return undefined;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(
    path,
    O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0)
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.dev !== linkStat.dev ||
      stat.ino !== linkStat.ino ||
      stat.size > MAX_SIDECAR_BYTES
    ) {
      return undefined;
    }
    // One byte over the cap tells a file that grew after the fstat.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (;;) {
      const read = fs.readSync(
        fd,
        buffer,
        length,
        buffer.length - length,
        null
      );
      if (read === 0) break;
      length += read;
      if (length > MAX_SIDECAR_BYTES || length === buffer.length) {
        return undefined;
      }
    }
    return { text: buffer.toString("utf8", 0, length), mtimeMs: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

// Records the commands of instances that ended without a clean quit. Runs once
// at start; never throws.
export function recordAbandonedCommands(opts: {
  dir: string;
  pid: number;
  emit(record: AbandonedCommandRecord): void;
  nowIso(): string;
  log: Log;
  isPidAlive?: (pid: number) => boolean;
  fs?: SidecarFs;
  randomSuffix?: () => string;
}): void {
  const fs = opts.fs ?? nodeFs;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const randomSuffix = opts.randomSuffix ?? defaultRandomSuffix;
  const isEnded = (pid: number | undefined): pid is number =>
    pid !== undefined && pid !== opts.pid && !isPidAlive(pid);
  let entries: nodeFs.Dirent[];
  try {
    entries = fs.readdirSync(opts.dir, { withFileTypes: true });
  } catch {
    // No logs folder yet means no earlier instance left a file.
    return;
  }
  for (const entry of entries) {
    try {
      // isFile is false for symlinks, so a planted link is never followed.
      if (!entry.isFile()) continue;
      const name = String(entry.name);
      const leftover = TEMP_NAME.exec(name) ?? CLAIMED_NAME.exec(name);
      if (leftover) {
        if (isEnded(pidOf(leftover[1]))) {
          withSharingRetry(() =>
            fs.rmSync(join(opts.dir, name), { force: true })
          );
        }
        continue;
      }
      const match = SIDECAR_NAME.exec(name);
      const pid = match ? pidOf(match[1]) : undefined;
      if (!isEnded(pid)) continue;
      // Claimed by rename first, so of two instances starting at once only
      // the winner reads it; the loser's rename finds nothing.
      const claimed = join(
        opts.dir,
        `inflight-${pid}.claimed-${opts.pid}-${randomSuffix()}`
      );
      try {
        withSharingRetry(() => fs.renameSync(join(opts.dir, name), claimed));
      } catch (err) {
        if (errorCode(err) === "ENOENT") continue;
        throw err;
      }
      try {
        let parsed: ParsedSidecar | undefined;
        let mtimeMs = 0;
        try {
          const read = readClaimed(fs, claimed);
          if (read) {
            parsed = parseSidecar(read.text);
            mtimeMs = read.mtimeMs;
          }
        } catch {
          parsed = undefined;
        }
        if (!parsed) {
          opts.log.warn("[observability] removing a malformed in-flight file");
          continue;
        }
        const previousSessionEndedApproxAt = new Date(mtimeMs).toISOString();
        let truncated = parsed.truncated;
        for (const c of parsed.commands) {
          const record: AbandonedCommandRecord = {
            kind: "abandonedCommand",
            schemaVersion: 1,
            timestamp: opts.nowIso(),
            ...c,
            previousSessionEndedApproxAt,
          };
          // On the first record only, so summing the field counts each once.
          if (truncated > 0) record.truncated = truncated;
          truncated = 0;
          opts.emit(record);
        }
      } finally {
        withSharingRetry(() => fs.rmSync(claimed, { force: true }));
      }
    } catch (err) {
      opts.log.warn("[observability] could not process an in-flight file", err);
    }
  }
}
