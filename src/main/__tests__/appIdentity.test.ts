// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyAppIdentity,
  applySpawnedSessionData,
  cleanupStaleInstanceCaches,
  instanceCacheRoot,
  STABLE_USER_DATA_DIR,
} from "../appIdentity";

const APP_DATA = "/home/tester/Application Support";

const setPath = vi.fn();
const getPath = vi.fn((name: string) => {
  if (name === "appData") return APP_DATA;
  return path.join("/tmp", name);
});
// Default to a name that differs from the stable dir so tests prove the
// pinned path does NOT derive from app.getName()/setName().
const getName = vi.fn(() => "Lore Desktop");

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => getPath(name),
    setPath: (name: string, value: string) => setPath(name, value),
    getName: () => getName(),
  },
}));

const existsSync = vi.fn(() => true);
const mkdirSync = vi.fn();

const readdirSync = vi.fn((): string[] => []);
const rmSync = vi.fn();

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock("fs", () => ({
  readdirSync: () => readdirSync(),
  rmSync: (p: string, opts?: unknown) => rmSync(p, opts),
  existsSync: (p: string) => existsSync(p),
  mkdirSync: (p: string, opts?: unknown) => mkdirSync(p, opts),
}));

describe("applyAppIdentity", () => {
  beforeEach(() => {
    setPath.mockClear();
    getPath.mockClear();
    getName.mockClear();
    existsSync.mockClear();
    mkdirSync.mockClear();
    existsSync.mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pins userData to {appData}/lore-desktop regardless of the app name", () => {
    applyAppIdentity();

    expect(setPath).toHaveBeenCalledWith(
      "userData",
      path.join(APP_DATA, STABLE_USER_DATA_DIR)
    );
    // The stable dir is a hardcoded constant, not derived from the mutable
    // app name — so setName ordering can never move the data directory.
    expect(STABLE_USER_DATA_DIR).toBe("lore-desktop");
    expect(setPath).toHaveBeenCalledTimes(1);
  });

  it("creates the data directory when it does not yet exist", () => {
    existsSync.mockReturnValue(false);

    applyAppIdentity();

    const expected = path.join(APP_DATA, STABLE_USER_DATA_DIR);
    expect(mkdirSync).toHaveBeenCalledWith(expected, { recursive: true });
    expect(setPath).toHaveBeenCalledWith("userData", expected);
  });

  it("does not recreate the data directory when it already exists", () => {
    existsSync.mockReturnValue(true);

    applyAppIdentity();

    expect(mkdirSync).not.toHaveBeenCalled();
  });

  it("is idempotent — pins the same path on repeated calls", () => {
    applyAppIdentity();
    applyAppIdentity();

    const expected = path.join(APP_DATA, STABLE_USER_DATA_DIR);
    expect(setPath).toHaveBeenNthCalledWith(1, "userData", expected);
    expect(setPath).toHaveBeenNthCalledWith(2, "userData", expected);
  });
});

describe("per-instance Chromium cache", () => {
  beforeEach(() => {
    setPath.mockClear();
    rmSync.mockClear();
    readdirSync.mockReset();
  });

  it("leaves the primary instance on the default session data", () => {
    expect(applySpawnedSessionData({}, 10)).toBeNull();
    expect(setPath).not.toHaveBeenCalled();
  });

  it("gives a spawned instance its own session data under the shared root", () => {
    const dir = applySpawnedSessionData({ LORE_SPAWNED: "1" }, 42, "abcd1234");

    const expected = path.join(instanceCacheRoot(APP_DATA), "pid-42-abcd1234");
    expect(dir).toBe(expected);
    expect(setPath).toHaveBeenCalledTimes(1);
    expect(setPath).toHaveBeenCalledWith("sessionData", expected);
  });

  it("gives two spawned instances different caches", () => {
    const a = applySpawnedSessionData({ LORE_SPAWNED: "1" }, 1);
    const b = applySpawnedSessionData({ LORE_SPAWNED: "1" }, 2);
    expect(a).not.toBe(b);
  });

  it("gives a recycled PID a fresh cache", () => {
    const first = applySpawnedSessionData({ LORE_SPAWNED: "1" }, 7);
    const second = applySpawnedSessionData({ LORE_SPAWNED: "1" }, 7);
    expect(first).not.toBe(second);
  });

  it("removes only caches of instances that are gone", () => {
    readdirSync.mockReturnValue([
      "pid-1-aa",
      "pid-2-bb",
      "pid-3",
      "other",
      "pid-x",
      "pid-4-not-hex",
    ]);

    cleanupStaleInstanceCaches(null, (pid) => pid === 1);

    const root = instanceCacheRoot(APP_DATA);
    expect(rmSync.mock.calls).toEqual([
      [path.join(root, "pid-2-bb"), { recursive: true, force: true }],
      [path.join(root, "pid-3"), { recursive: true, force: true }],
    ]);
  });

  it("removes a dead instance's cache under this process's PID but keeps its own", () => {
    const root = instanceCacheRoot(APP_DATA);
    const own = path.join(root, `pid-${process.pid}-0123abcd`);
    readdirSync.mockReturnValue([
      `pid-${process.pid}-0123abcd`,
      `pid-${process.pid}-ffff0000`,
      `pid-${process.pid}`,
    ]);

    cleanupStaleInstanceCaches(own, () => true);

    expect(rmSync.mock.calls).toEqual([
      [
        path.join(root, `pid-${process.pid}-ffff0000`),
        { recursive: true, force: true },
      ],
      [path.join(root, `pid-${process.pid}`), { recursive: true, force: true }],
    ]);
  });

  it("tolerates a missing cache root", () => {
    readdirSync.mockImplementation(() => {
      throw Object.assign(new Error("none"), { code: "ENOENT" });
    });
    expect(() => cleanupStaleInstanceCaches(null, () => false)).not.toThrow();
  });
});
