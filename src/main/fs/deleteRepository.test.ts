// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  deleteRepository,
  type DeleteRepositoryDeps,
} from "./deleteRepository";
import { REPOSITORY_CHECK_TIMEOUT_MS } from "../utils/isRepositoryWithTimeout";

const {
  known,
  identities,
  removeRecentProject,
  forgetKnownRepository,
  evictVerifiedRoot,
  logError,
  logWarn,
} = vi.hoisted(() => {
  const known = {} as Record<string, string>;
  const identities = {} as Record<string, { dev: string; ino: string }>;
  return {
    known,
    identities,
    removeRecentProject: vi.fn(),
    forgetKnownRepository: vi.fn((key: string) => {
      delete known[key];
    }),
    evictVerifiedRoot: vi.fn(),
    logError: vi.fn(),
    logWarn: vi.fn(),
  };
});

vi.mock("electron-log", () => ({
  default: { warn: logWarn, error: logError, info: vi.fn() },
}));
vi.mock("./repositoryRegistry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findKnownRepository: (key: unknown) =>
    typeof key === "string" ? (known[key] ?? null) : null,
  findKnownRepositoryRecord: (key: unknown) =>
    typeof key === "string" && known[key]
      ? { path: known[key], identity: identities[key] ?? null }
      : null,
  forgetKnownRepository,
}));
vi.mock("../database/database", () => ({ removeRecentProject }));
vi.mock("../utils/repositoryRoot", () => ({ evictVerifiedRoot }));

// Registered paths are realpath'd at admission; macOS's tmpdir is not.
const root = realpathSync.native(
  mkdtempSync(path.join(tmpdir(), "delete-repo-"))
);
let repo: string;
const isRepository = vi.fn(async (_p: string) => true);
const countUncommittedChanges = vi.fn(
  async (_p: string): Promise<number | null> => 0
);
const confirm = vi.fn(async (_c: unknown) => true);
const moveToTrash = vi.fn(async (p: string) => {
  rmSync(p, { recursive: true, force: true });
});
const deps: DeleteRepositoryDeps = {
  isRepository,
  countUncommittedChanges,
  confirm,
  moveToTrash,
};

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  repo = mkdtempSync(path.join(root, "game-"));
  mkdirSync(path.join(repo, ".lore"));
  for (const key of Object.keys(known)) delete known[key];
  for (const key of Object.keys(identities)) delete identities[key];
  isRepository.mockClear();
  isRepository.mockResolvedValue(true);
  countUncommittedChanges.mockReset();
  countUncommittedChanges.mockResolvedValue(0);
  confirm.mockReset();
  confirm.mockResolvedValue(true);
  moveToTrash.mockClear();
  removeRecentProject.mockReset();
  forgetKnownRepository.mockClear();
  evictVerifiedRoot.mockClear();
  logError.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("deleteRepository", () => {
  // Once the move has run the folder is gone; reporting failure would keep a dead
  // entry in the renderer's list.
  it("still succeeds when dropping the registry row fails after the move", async () => {
    known["key-1"] = repo;
    forgetKnownRepository.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: true,
    });
    expect(existsSync(repo)).toBe(false);
    expect(removeRecentProject).toHaveBeenCalledWith(repo);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("drops the canonical row too when deleting by a legacy key", async () => {
    known["legacy-key"] = repo;

    expect(await deleteRepository("legacy-key", deps)).toEqual({
      ok: true,
    });
    expect(forgetKnownRepository).toHaveBeenCalledWith("legacy-key");
    expect(forgetKnownRepository).toHaveBeenCalledWith(
      hashRepositoryPath(repo)
    );
  });

  it("still succeeds when dropping the recent entry fails after the move", async () => {
    known["key-1"] = repo;
    removeRecentProject.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: true,
    });
    expect(existsSync(repo)).toBe(false);
    expect(forgetKnownRepository).toHaveBeenCalledWith("key-1");
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("removes the registered path, its registry row and its recent entry", async () => {
    known["key-1"] = repo;

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: true,
    });
    expect(isRepository).toHaveBeenCalledWith(repo);
    expect(existsSync(repo)).toBe(false);
    expect(known["key-1"]).toBeUndefined();
    expect(removeRecentProject).toHaveBeenCalledWith(repo);
  });

  // So a folder recreated at this path doesn't ride on the deleted folder's
  // cached SDK "yes" in repositoryRoot.ts's verified-root cache.
  it("evicts the verified-root cache entry on a successful delete", async () => {
    known["key-1"] = repo;

    await deleteRepository("key-1", deps);

    expect(evictVerifiedRoot).toHaveBeenCalledExactlyOnceWith(repo);
  });

  it("does not evict the cache when the delete does not go through", async () => {
    known["key-1"] = repo;
    confirm.mockResolvedValue(false);

    await deleteRepository("key-1", deps);

    expect(evictVerifiedRoot).not.toHaveBeenCalled();
  });

  it("refuses an unregistered key without checking or deleting", async () => {
    expect(await deleteRepository("unknown", deps)).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(isRepository).not.toHaveBeenCalled();
    expect(existsSync(repo)).toBe(true);
  });

  it("refuses a path sent in place of a key", async () => {
    known["key-1"] = repo;
    expect(await deleteRepository(repo, deps)).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(existsSync(repo)).toBe(true);
  });

  it.each([undefined, null, 42, {}, ""])("refuses %j", async (value) => {
    expect(await deleteRepository(value, deps)).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(isRepository).not.toHaveBeenCalled();
  });

  it("refuses a registered path that is no longer a repository, keeping the row", async () => {
    known["key-1"] = repo;
    isRepository.mockResolvedValue(false);

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "not-a-repository",
    });
    expect(existsSync(repo)).toBe(true);
    expect(known["key-1"]).toBe(repo);
    expect(removeRecentProject).not.toHaveBeenCalled();
  });

  it("treats a failing repository check as not a repository", async () => {
    known["key-1"] = repo;
    isRepository.mockRejectedValue(new Error("boom"));

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "not-a-repository",
    });
    expect(existsSync(repo)).toBe(true);
  });

  it("refuses without deleting when the repository check hangs", async () => {
    vi.useFakeTimers();
    known["key-1"] = repo;
    isRepository.mockReturnValueOnce(new Promise<boolean>(() => {}));

    const result = deleteRepository("key-1", deps);
    await vi.waitFor(() => expect(isRepository).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(REPOSITORY_CHECK_TIMEOUT_MS);

    expect(await result).toEqual({ ok: false, reason: "not-a-repository" });
    expect(existsSync(repo)).toBe(true);
  });

  // The SDK call has no cancel; the log must not suggest it was stopped.
  it("logs a timed-out check as abandoned, not cancelled", async () => {
    vi.useFakeTimers();
    known["key-1"] = repo;
    isRepository.mockReturnValueOnce(new Promise<boolean>(() => {}));
    logWarn.mockClear();

    const result = deleteRepository("key-1", deps);
    await vi.waitFor(() => expect(isRepository).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(REPOSITORY_CHECK_TIMEOUT_MS);
    await result;

    const messages = logWarn.mock.calls.map(([message]) => String(message));
    expect(messages).toContainEqual(
      expect.stringContaining(
        "Repository check timed out after 30 s; abandoned, the status call may still be running"
      )
    );
    expect(messages.join("\n")).not.toMatch(/cancel/i);
  });
  it("moves the folder to the Trash rather than deleting it", async () => {
    known["key-1"] = repo;

    await deleteRepository("key-1", deps);

    expect(moveToTrash).toHaveBeenCalledExactlyOnceWith(repo);
  });

  // The renderer's "type DELETE" dialog is not authority.
  it("asks in main's own dialog, showing main's uncommitted count", async () => {
    known["key-1"] = repo;
    countUncommittedChanges.mockResolvedValue(3);

    await deleteRepository("key-1", deps);

    expect(countUncommittedChanges).toHaveBeenCalledWith(repo);
    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      shownPath: repo,
      uncommittedChanges: 3,
    });
  });

  it.each([
    ["could not be counted", null],
    ["count failed", new Error("worker died")],
  ])("still asks when the changes %s", async (_label, outcome) => {
    known["key-1"] = repo;
    if (outcome instanceof Error) {
      countUncommittedChanges.mockRejectedValue(outcome);
    } else {
      countUncommittedChanges.mockResolvedValue(outcome);
    }

    await deleteRepository("key-1", deps);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ uncommittedChanges: null })
    );
  });

  it.each([
    ["declines", () => confirm.mockResolvedValue(false)],
    ["dialog fails", () => confirm.mockRejectedValue(new Error("no window"))],
  ])("keeps everything when the user %s", async (_label, arrange) => {
    known["key-1"] = repo;
    arrange();

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "declined",
    });
    expect(moveToTrash).not.toHaveBeenCalled();
    expect(existsSync(repo)).toBe(true);
    expect(known["key-1"]).toBe(repo);
  });

  // What the user approved must be the folder that is moved.
  it("refuses when the folder is swapped while the user is asked", async () => {
    known["key-1"] = repo;
    const original = `${repo}-original`;
    confirm.mockImplementation(async () => {
      renameSync(repo, original);
      mkdirSync(repo);
      return true;
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(moveToTrash).not.toHaveBeenCalled();
    expect(existsSync(original)).toBe(true);
  });

  it("refuses when the folder is swapped during the repository check", async () => {
    known["key-1"] = repo;
    isRepository.mockImplementationOnce(async (p: string) => {
      renameSync(p, `${p}-original`);
      mkdirSync(p);
      return true;
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "not-a-repository",
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses when the folder stops being a repository while the user is asked", async () => {
    known["key-1"] = repo;
    confirm.mockImplementation(async () => {
      isRepository.mockResolvedValue(false);
      return true;
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(moveToTrash).not.toHaveBeenCalled();
  });

  it("refuses when the registry entry is dropped while the user is asked", async () => {
    known["key-1"] = repo;
    confirm.mockImplementation(async () => {
      delete known["key-1"];
      return true;
    });

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(moveToTrash).not.toHaveBeenCalled();
  });

  it("refuses a registered path that is a symlink", async () => {
    const outside = mkdtempSync(path.join(root, "outside-"));
    const link = path.join(root, `link-${path.basename(repo)}`);
    symlinkSync(outside, link);
    known["key-1"] = link;

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "not-a-repository",
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(outside)).toBe(true);
  });

  it("refuses a second request while the first is waiting on the user", async () => {
    known["key-1"] = repo;
    let answer: (value: boolean) => void = () => {};
    confirm.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answer = resolve))
    );

    const first = deleteRepository("key-1", deps);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "busy",
    });
    answer(false);
    expect(await first).toEqual({ ok: false, reason: "declined" });
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("asks again for each request: a confirmation is never reused", async () => {
    known["key-1"] = repo;
    confirm.mockResolvedValueOnce(false);
    await deleteRepository("key-1", deps);

    await deleteRepository("key-1", deps);

    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("does not fall back to a permanent delete when the Trash fails", async () => {
    known["key-1"] = repo;
    moveToTrash.mockRejectedValueOnce(new Error("no trash on this volume"));

    expect(await deleteRepository("key-1", deps)).toEqual({
      ok: false,
      reason: "trash-failed",
    });
    expect(existsSync(repo)).toBe(true);
    expect(known["key-1"]).toBe(repo);
    expect(removeRecentProject).not.toHaveBeenCalled();
  });

  // Finding 16: the path is re-resolved at delete time, so it must still name
  // the folder that was admitted, not whichever one it reaches now.
  describe("the folder that was admitted", () => {
    const identityOf = (p: string) => {
      const stats = lstatSync(p, { bigint: true });
      return { dev: stats.dev.toString(), ino: stats.ino.toString() };
    };

    it("deletes when the recorded identity still matches", async () => {
      known["key-1"] = repo;
      identities["key-1"] = identityOf(repo);

      expect(await deleteRepository("key-1", deps)).toEqual({ ok: true });
    });

    it("refuses when an ancestor was retargeted to another repository", async () => {
      const parent = mkdtempSync(path.join(root, "parent-"));
      const admitted = path.join(parent, "nested");
      mkdirSync(path.join(admitted, ".lore"), { recursive: true });
      known["key-1"] = admitted;
      identities["key-1"] = identityOf(admitted);
      const other = mkdtempSync(path.join(root, "other-"));
      mkdirSync(path.join(other, "nested", ".lore"), { recursive: true });
      renameSync(parent, `${parent}-moved`);
      symlinkSync(other, parent);

      expect(await deleteRepository("key-1", deps)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(moveToTrash).not.toHaveBeenCalled();
      expect(existsSync(path.join(other, "nested"))).toBe(true);
    });

    it("refuses when the folder was replaced in place since admission", async () => {
      known["key-1"] = repo;
      identities["key-1"] = identityOf(repo);
      renameSync(repo, `${repo}-original`);
      mkdirSync(path.join(repo, ".lore"), { recursive: true });

      expect(await deleteRepository("key-1", deps)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(moveToTrash).not.toHaveBeenCalled();
    });

    it("refuses an unrecorded legacy row whose path resolves elsewhere now", async () => {
      const parent = mkdtempSync(path.join(root, "legacy-"));
      const admitted = path.join(parent, "nested");
      mkdirSync(path.join(admitted, ".lore"), { recursive: true });
      known["key-1"] = admitted;
      const other = mkdtempSync(path.join(root, "legacy-other-"));
      mkdirSync(path.join(other, "nested", ".lore"), { recursive: true });
      renameSync(parent, `${parent}-moved`);
      symlinkSync(other, parent);

      expect(await deleteRepository("key-1", deps)).toEqual({
        ok: false,
        reason: "changed",
      });
    });

    it("still deletes an unrecorded legacy row that resolves to itself", async () => {
      known["key-1"] = repo;

      expect(await deleteRepository("key-1", deps)).toEqual({ ok: true });
    });

    it("deletes when only the device number changed, as after a remount", async () => {
      known["key-1"] = repo;
      identities["key-1"] = { ...identityOf(repo), dev: "999999999" };

      expect(await deleteRepository("key-1", deps)).toEqual({ ok: true });
    });

    it("deletes the same folder reached by a new spelling, as after a case-only rename", async () => {
      const parent = mkdtempSync(path.join(root, "respelled-"));
      const admitted = path.join(parent, "nested");
      mkdirSync(path.join(admitted, ".lore"), { recursive: true });
      known["key-1"] = admitted;
      identities["key-1"] = identityOf(admitted);
      renameSync(parent, `${parent}-moved`);
      symlinkSync(`${parent}-moved`, parent);

      expect(await deleteRepository("key-1", deps)).toEqual({ ok: true });
      expect(existsSync(path.join(`${parent}-moved`, "nested"))).toBe(false);
    });

    it("refuses when both the device and the realpath changed", async () => {
      const parent = mkdtempSync(path.join(root, "both-changed-"));
      const admitted = path.join(parent, "nested");
      mkdirSync(path.join(admitted, ".lore"), { recursive: true });
      known["key-1"] = admitted;
      identities["key-1"] = { ...identityOf(admitted), dev: "999999999" };
      renameSync(parent, `${parent}-moved`);
      symlinkSync(`${parent}-moved`, parent);

      expect(await deleteRepository("key-1", deps)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(moveToTrash).not.toHaveBeenCalled();
    });

    it("refuses when the folder is replaced while the user is asked", async () => {
      known["key-1"] = repo;
      identities["key-1"] = identityOf(repo);
      confirm.mockImplementation(async () => {
        renameSync(repo, `${repo}-swapped`);
        mkdirSync(path.join(repo, ".lore"), { recursive: true });
        return true;
      });

      expect(await deleteRepository("key-1", deps)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(moveToTrash).not.toHaveBeenCalled();
    });
  });
});
