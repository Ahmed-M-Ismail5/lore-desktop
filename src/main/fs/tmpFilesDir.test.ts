// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TMP_FILES_DIR_PREFIX,
  createTmpFilesDir,
  getTmpFilesDir,
  removeTmpFilesDir,
  sweepStaleTmpFilesDirs,
} from "./tmpFilesDir";

afterEach(async () => {
  await removeTmpFilesDir();
});

describe("tmpFilesDir", () => {
  it("is empty while no repository is loaded", () => {
    expect(getTmpFilesDir()).toBe("");
  });

  it("creates a private directory under the OS temp dir", () => {
    const dir = createTmpFilesDir("/repos/game");

    expect(path.dirname(dir)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(dir)).toMatch(
      new RegExp(`^lore-desktop-files-${process.pid}-game-`)
    );
    expect(getTmpFilesDir()).toBe(dir);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("gives two repositories with the same folder name different roots", async () => {
    const first = createTmpFilesDir("/team-a/game");
    removeTmpFilesDir();
    const second = createTmpFilesDir("/team-b/game");

    expect(second).not.toBe(first);
  });

  it("starts a new root on every load and removes the previous one", async () => {
    const first = createTmpFilesDir("/repos/game");
    const second = createTmpFilesDir("/repos/game");

    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(existsSync(first)).toBe(false));
  });

  it("removes a root that still holds files", async () => {
    const dir = createTmpFilesDir("/repos/game");
    writeFileSync(path.join(dir, "left-over.txt"), "x");

    await removeTmpFilesDir();

    expect(existsSync(dir)).toBe(false);
    expect(getTmpFilesDir()).toBe("");
  });

  it("keeps an odd repository name out of the directory name", () => {
    const dir = createTmpFilesDir("/repos/we ird$name");

    expect(path.basename(dir)).toMatch(
      new RegExp(`^lore-desktop-files-${process.pid}-we_ird_name-`)
    );
  });
});

describe("sweepStaleTmpFilesDirs", () => {
  const MONTH_AGO_MS = 30 * 24 * 60 * 60 * 1000;
  const made: string[] = [];
  const makeDir = (name: string) => {
    const dir = path.join(os.tmpdir(), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "out.bin"), "x");
    const when = (Date.now() - MONTH_AGO_MS) / 1000;
    utimesSync(dir, when, when);
    made.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of made.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes a folder whose process is gone and keeps a live one, however old", async () => {
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const tag = `${process.pid}-${Date.now()}`;
    const crashed = makeDir(`${TMP_FILES_DIR_PREFIX}${deadPid}-game-${tag}`);
    const live = makeDir(`${TMP_FILES_DIR_PREFIX}${process.pid}-game-${tag}`);
    writeFileSync(path.join(live, "out.bin"), "written just now");
    const noPid = makeDir(`${TMP_FILES_DIR_PREFIX}game-${tag}`);
    const otherFeature = makeDir(`lore-desktop-view-files-${deadPid}-${tag}`);

    await sweepStaleTmpFilesDirs();

    expect(existsSync(crashed)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(noPid)).toBe(true);
    expect(existsSync(otherFeature)).toBe(true);
  });
});
