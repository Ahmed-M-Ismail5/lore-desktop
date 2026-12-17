// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import * as fsPromises from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openRepositoryFolder } from "./openRepositoryFolder";
import { normalizeRepositoryPath } from "../utils/normalizeRepositoryPath";

const { showItemInFolder, openPath, known } = vi.hoisted(() => ({
  showItemInFolder: vi.fn(),
  openPath: vi.fn(),
  known: {} as Record<string, string>,
}));

vi.mock("electron", () => ({ shell: { showItemInFolder, openPath } }));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("./repositoryRegistry", () => ({
  findKnownRepository: (key: unknown) =>
    typeof key === "string" ? (known[key] ?? null) : null,
}));

beforeEach(() => {
  showItemInFolder.mockClear();
  openPath.mockClear();
  for (const key of Object.keys(known)) delete known[key];
});

describe("openRepositoryFolder", () => {
  it("reveals the path main registered for the key", async () => {
    known["key-1"] = tmpdir();

    expect(await openRepositoryFolder("key-1")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(tmpdir());
    // openPath would launch a swapped-in executable or .app.
    expect(openPath).not.toHaveBeenCalled();
  });

  it("refuses an unregistered key without touching the shell", async () => {
    expect(await openRepositoryFolder("unknown")).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it("refuses a path sent in place of a key", async () => {
    known["key-1"] = "/repos/game";
    expect(await openRepositoryFolder("/repos/game")).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 42, {}, ""])("refuses %j", async (value) => {
    expect(await openRepositoryFolder(value)).toEqual({
      ok: false,
      reason: "not-registered",
    });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});

describe("openRepositoryFolder — missing entry", () => {
  let root: string;
  beforeEach(() => {
    root = normalizeRepositoryPath(
      mkdtempSync(path.join(tmpdir(), "open-folder-"))
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("opens the missing entry's parent, never the other clone", async () => {
    const parent = path.join(root, "a");
    const other = path.join(root, "b", "game");
    mkdirSync(parent);
    mkdirSync(other, { recursive: true });
    known["missing"] = path.join(parent, "game-renamed-away");
    known["other"] = other;

    expect(await openRepositoryFolder("missing")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(parent);
    expect(showItemInFolder).not.toHaveBeenCalledWith(other);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("walks up to the nearest existing ancestor", async () => {
    known["missing"] = path.join(root, "x", "y", "game");
    expect(await openRepositoryFolder("missing")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(root);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("reveals an existing entry itself rather than its parent", async () => {
    const own = path.join(root, "game");
    mkdirSync(own);
    known["own"] = own;
    expect(await openRepositoryFolder("own")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(own);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("reveals, never opens, a launchable-named parent", async () => {
    const bundle = path.join(root, "Thing.app");
    mkdirSync(bundle);
    known["missing"] = path.join(bundle, "game");
    expect(await openRepositoryFolder("missing")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(bundle);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("skips a symlinked parent", async () => {
    const real = path.join(root, "real");
    mkdirSync(real);
    const link = path.join(root, "link");
    symlinkSync(real, link);
    known["missing"] = path.join(link, "game");
    expect(await openRepositoryFolder("missing")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(root);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("skips an ancestor reached through a symlink higher up", async () => {
    const archive = path.join(root, "archive");
    mkdirSync(path.join(archive, "team"), { recursive: true });
    const work = path.join(root, "work");
    symlinkSync(archive, work);
    known["missing"] = path.join(work, "team", "game");
    expect(await openRepositoryFolder("missing")).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(root);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("fails instead of walking up when a probe errors with EACCES", async () => {
    const parent = path.join(root, "a");
    mkdirSync(parent);
    known["missing"] = path.join(parent, "game");
    const actual = await vi.importActual<typeof fsPromises>("fs/promises");
    vi.mocked(fsPromises.lstat).mockImplementation(((p: string) =>
      p === parent
        ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
        : actual.lstat(p)) as typeof fsPromises.lstat);
    try {
      expect(await openRepositoryFolder("missing")).toEqual({
        ok: false,
        reason: "not-a-repository",
      });
      expect(showItemInFolder).not.toHaveBeenCalled();
    } finally {
      vi.mocked(fsPromises.lstat).mockImplementation(actual.lstat);
    }
  });
});
