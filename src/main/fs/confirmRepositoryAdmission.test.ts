// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { confirmRepositoryAdmission } from "./confirmRepositoryAdmission";
import { openRepositoryFolder } from "./openRepositoryFolder";
import { normalizeRepositoryPath } from "../utils/normalizeRepositoryPath";

const { rows, showItemInFolder } = vi.hoisted(() => ({
  rows: {} as Record<string, { path: string; source: string }>,
  showItemInFolder: vi.fn(),
}));

vi.mock("../database/database", () => ({
  addKnownRepository: (key: string, repoPath: string, source: string) => {
    rows[key] ??= { path: repoPath, source };
  },
  findKnownRepositoryPath: (key: string) => rows[key]?.path ?? null,
  removeKnownRepository: (key: string) => {
    delete rows[key];
  },
}));
vi.mock("electron", () => ({ shell: { showItemInFolder } }));
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const root = normalizeRepositoryPath(
  mkdtempSync(path.join(tmpdir(), "confirm-admission-"))
);
const repo = path.join(root, "game");
mkdirSync(repo);
const repoKey = hashRepositoryPath(repo);
const caseInsensitiveFs = existsSync(path.join(root, "GAME"));

const askUser = vi.fn(async (_displayPath: string) => true);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  for (const key of Object.keys(rows)) delete rows[key];
  askUser.mockClear();
  askUser.mockResolvedValue(true);
  showItemInFolder.mockClear();
});

describe("confirmRepositoryAdmission", () => {
  it("registers the entry when the user accepts main's dialog", async () => {
    expect(await confirmRepositoryAdmission(repoKey, repo, askUser)).toEqual({
      ok: true,
    });
    expect(askUser).toHaveBeenCalledExactlyOnceWith(repo);
    expect(rows[repoKey]).toEqual({ path: repo, source: "confirmed" });
  });

  it("names the normalised path, not the renderer's spelling", async () => {
    const raw = `${repo}${path.sep}`;
    await confirmRepositoryAdmission(hashRepositoryPath(raw), raw, askUser);
    expect(askUser).toHaveBeenCalledWith(repo);
  });

  // Pre-registry list keys hash a path that was never realpath'd, e.g. a
  // symlinked location (macOS /var -> /private/var).
  it("admits a legacy key whose path is an alias of the real folder", async () => {
    const alias = path.join(root, "alias");
    symlinkSync(repo, alias);
    const legacyKey = hashRepositoryPath(alias);

    expect(await confirmRepositoryAdmission(legacyKey, alias, askUser)).toEqual(
      { ok: true }
    );
    expect(askUser).toHaveBeenCalledWith(repo);
    expect(rows[legacyKey]).toEqual({ path: repo, source: "confirmed" });
    expect(rows[repoKey]).toEqual({ path: repo, source: "confirmed" });

    expect(await openRepositoryFolder(legacyKey)).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(repo);
  });

  it.skipIf(!caseInsensitiveFs)(
    "admits a legacy key whose path differs from the folder in case",
    async () => {
      const mixedCase = path.join(root, "GaMe");
      const legacyKey = hashRepositoryPath(mixedCase);

      expect(
        await confirmRepositoryAdmission(legacyKey, mixedCase, askUser)
      ).toEqual({ ok: true });

      const normalized = normalizeRepositoryPath(mixedCase);
      expect(await openRepositoryFolder(legacyKey)).toEqual({ ok: true });
      expect(showItemInFolder).toHaveBeenCalledWith(normalized);
    }
  );

  it("registers nothing when the user cancels", async () => {
    askUser.mockResolvedValue(false);

    expect(await confirmRepositoryAdmission(repoKey, repo, askUser)).toEqual({
      ok: false,
      reason: "declined",
    });
    expect(rows[repoKey]).toBeUndefined();
  });

  it("does not ask again for a registered entry", async () => {
    rows[repoKey] = { path: repo, source: "clone" };

    expect(await confirmRepositoryAdmission(repoKey, repo, askUser)).toEqual({
      ok: true,
    });
    expect(askUser).not.toHaveBeenCalled();
  });

  it("refuses a key that does not hash from the path the renderer named", async () => {
    const other = hashRepositoryPath(path.join(root, "other"));

    expect(await confirmRepositoryAdmission(other, repo, askUser)).toEqual({
      ok: false,
      reason: "refused",
    });
    expect(askUser).not.toHaveBeenCalled();
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("refuses the canonical key offered for an alias path", async () => {
    const alias = path.join(root, "alias-2");
    symlinkSync(repo, alias);

    expect(await confirmRepositoryAdmission(repoKey, alias, askUser)).toEqual({
      ok: false,
      reason: "refused",
    });
    expect(askUser).not.toHaveBeenCalled();
  });

  it("shows control and bidi characters escaped, but registers the real path", async () => {
    const tricky = path.join(root, "evil\n\u202Egame");
    const key = hashRepositoryPath(tricky);

    expect(await confirmRepositoryAdmission(key, tricky, askUser)).toEqual({
      ok: true,
    });
    const shown = askUser.mock.calls[0][0];
    expect(shown).toBe(path.join(root, "evil\\u{000A}\\u{202E}game"));
    expect(shown).not.toMatch(/[\n\u202E]/);
    expect(rows[key]?.path).toBe(tricky);
  });

  it.each(["evil.app", "x.lnk", "X.EXE"])(
    "refuses the launchable name %s without asking",
    async (name) => {
      const target = path.join(root, name);
      const result = await confirmRepositoryAdmission(
        hashRepositoryPath(target),
        target,
        askUser
      );

      expect(result).toEqual({ ok: false, reason: "refused" });
      expect(askUser).not.toHaveBeenCalled();
    }
  );

  it("refuses a symlink to a launchable name", async () => {
    const bundle = path.join(root, "real.app");
    const link = path.join(root, "link");
    mkdirSync(bundle);
    symlinkSync(bundle, link);

    const result = await confirmRepositoryAdmission(
      hashRepositoryPath(link),
      link,
      askUser
    );

    expect(result).toEqual({ ok: false, reason: "refused" });
    expect(askUser).not.toHaveBeenCalled();
  });

  it.each([
    ["a relative path", "repos/game"],
    ["a traversal segment", `${repo}${path.sep}..${path.sep}game`],
    ["a NUL byte", `${repo}\0`],
  ])("refuses %s without asking", async (_label, candidate) => {
    expect(
      await confirmRepositoryAdmission(
        hashRepositoryPath(candidate),
        candidate,
        askUser
      )
    ).toEqual({ ok: false, reason: "refused" });
    expect(askUser).not.toHaveBeenCalled();
  });

  it("refuses a non-string path without asking", async () => {
    expect(await confirmRepositoryAdmission(repoKey, 7, askUser)).toEqual({
      ok: false,
      reason: "refused",
    });
    expect(askUser).not.toHaveBeenCalled();
  });
});
