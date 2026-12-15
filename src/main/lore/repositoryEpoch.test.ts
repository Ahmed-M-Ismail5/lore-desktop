// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { execFileSync } from "child_process";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readRepositoryEpoch } from "./repositoryEpoch";

import type * as fs from "fs";

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

let repo: string;

const write = (folder: string, bytes: number[]) => {
  mkdirSync(join(repo, folder, "mutable"), { recursive: true });
  writeFileSync(join(repo, folder, "mutable", "epoch"), Buffer.from(bytes));
};

const epochFile = () => join(repo, ".lore", "mutable", "epoch");

const EPOCH = [
  0x2c, 0x9b, 0xc3, 0x1f, 0x50, 0x8f, 0x15, 0xf6, 0x9b, 0, 0, 0, 0, 0, 0, 0,
];

describe("readRepositoryEpoch", () => {
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "lore-epoch-read-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads the store id and the little-endian counter", () => {
    write(".lore", EPOCH);
    expect(readRepositoryEpoch(repo)).toEqual({
      id: "2c9bc31f508f15f6",
      counter: 155n,
    });
  });

  it("reads a legacy metadata folder", () => {
    write(".urc", EPOCH);
    expect(readRepositoryEpoch(repo)?.counter).toBe(155n);
  });

  it("prefers .lore over a leftover .urc", () => {
    write(".urc", EPOCH);
    write(".lore", [...EPOCH.slice(0, 8), 7, 0, 0, 0, 0, 0, 0, 0]);
    expect(readRepositoryEpoch(repo)?.counter).toBe(7n);
  });

  it("does not fall back to a leftover .urc when the .lore epoch is unreadable", () => {
    write(".urc", EPOCH);
    write(".lore", EPOCH.slice(0, 15));
    expect(readRepositoryEpoch(repo)).toBeNull();
  });

  it("does not fall back to a leftover .urc when .lore has no epoch", () => {
    write(".urc", EPOCH);
    mkdirSync(join(repo, ".lore"));
    expect(readRepositoryEpoch(repo)).toBeNull();
  });

  it.each([
    ["empty", []],
    ["short", EPOCH.slice(0, 15)],
    ["long", [...EPOCH, 0]],
  ])("rejects an %s file", (_name, bytes) => {
    write(".lore", bytes);
    expect(readRepositoryEpoch(repo)).toBeNull();
  });

  it("rejects a folder in place of the file", () => {
    mkdirSync(join(repo, ".lore", "mutable", "epoch"), { recursive: true });
    expect(readRepositoryEpoch(repo)).toBeNull();
  });

  it("rejects an unreadable file", () => {
    write(".lore", EPOCH);
    vi.mocked(openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    expect(readRepositoryEpoch(repo)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "rejects a FIFO without blocking on it",
    () => {
      mkdirSync(join(repo, ".lore", "mutable"), { recursive: true });
      execFileSync("mkfifo", [epochFile()]);
      expect(readRepositoryEpoch(repo)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "rejects a symlink, even to a well-formed epoch",
    () => {
      write(".urc", EPOCH);
      mkdirSync(join(repo, ".lore", "mutable"), { recursive: true });
      symlinkSync(join(repo, ".urc", "mutable", "epoch"), epochFile());
      expect(readRepositoryEpoch(repo)).toBeNull();
    }
  );

  it("returns null without a metadata folder", () => {
    expect(readRepositoryEpoch(repo)).toBeNull();
  });
});
