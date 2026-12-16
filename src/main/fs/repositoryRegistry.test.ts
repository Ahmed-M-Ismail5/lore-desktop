// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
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
  admitAfterLoreSuccess,
  admitRepository,
  claimConfirmedTarget,
  claimParentCapability,
  findKnownRepository,
  findKnownRepositoryRecord,
  forgetKnownRepository,
  forgetKnownRepositoriesByPath,
  grantStandingParentCapability,
  isKnownRepositoryPath,
  isPlainDirectory,
  readFolderIdentity,
  recordDialogPick,
  recordMissingIdentity,
  redeemDialogTicket,
} from "./repositoryRegistry";
import { createScratchCloneDirectory } from "./scratchCloneDirectory";
import { normalizeRepositoryPath } from "../utils/normalizeRepositoryPath";

const { rows, identities, db, logWarn } = vi.hoisted(() => ({
  rows: {} as Record<string, { path: string; source: string }>,
  identities: {} as Record<string, { dev: string; ino: string } | null>,
  db: { failWrites: false },
  logWarn: vi.fn(),
}));

vi.mock("../database/database", () => ({
  addKnownRepository: (
    key: string,
    repoPath: string,
    source: string,
    identity: { dev: string; ino: string } | null = null,
    refreshIdentity = false
  ) => {
    if (db.failWrites) throw new Error("database is locked");
    if (!rows[key]) {
      rows[key] = { path: repoPath, source };
      identities[key] = identity;
    }
    if (refreshIdentity && identity) {
      for (const other of Object.keys(rows)) {
        if (rows[other].path === repoPath) identities[other] = identity;
      }
    }
  },
  backfillKnownRepositoryIdentity: (
    repoPath: string,
    identity: { dev: string; ino: string }
  ) => {
    for (const key of Object.keys(rows)) {
      if (rows[key].path === repoPath && !identities[key]) {
        identities[key] = identity;
      }
    }
  },
  findKnownRepositoryRecord: (key: string) =>
    rows[key]
      ? { path: rows[key].path, identity: identities[key] ?? null }
      : null,
  findKnownRepositoryPath: (key: string) => rows[key]?.path ?? null,
  removeKnownRepository: (key: string) => {
    delete rows[key];
  },
  removeKnownRepositoriesByPath: (repoPath: string) => {
    for (const key of Object.keys(rows)) {
      if (rows[key].path === repoPath) delete rows[key];
    }
  },
}));
vi.mock("electron-log", () => ({
  default: { warn: logWarn, error: vi.fn(), info: vi.fn() },
}));

const root = normalizeRepositoryPath(
  mkdtempSync(path.join(tmpdir(), "registry-"))
);
const repo = path.join(root, "game");
mkdirSync(repo);

const keyOf = (repoPath: string) =>
  hashRepositoryPath(normalizeRepositoryPath(repoPath));

// The two purposes main's folder dialog is opened for.
const pickExisting = (picked: string) =>
  recordDialogPick(picked, "existing-repository");
const pickLocation = (picked: string) =>
  recordDialogPick(picked, "new-repository-location");

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  for (const key of Object.keys(rows)) delete rows[key];
  db.failWrites = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("admitRepository", () => {
  it("registers the normalised path under the renderer's key", () => {
    const key = admitRepository(`${repo}${path.sep}`, "cli");

    expect(key).toBe(keyOf(repo));
    expect(rows[keyOf(repo)]).toEqual({ path: repo, source: "cli" });
    expect(findKnownRepository(key)).toBe(repo);
  });

  it.each([
    "evil.app",
    "EVIL.APP",
    "Evil.App",
    "evil.pkg",
    "evil.mpkg",
    "run.command",
    "x.terminal",
    "x.webloc",
    "x.workflow",
    "x.lnk",
    "X.LNK",
    "x.url",
    "x.exe",
    "x.BAT",
    "x.cmd",
    "x.ps1",
    "x.js",
    "x.msi",
    "x.jar",
    "x.exe.",
    "x.exe ",
  ])("refuses the launchable name %s", (name) => {
    const target = path.join(root, name);
    expect(admitRepository(target, "cli")).toBeNull();
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("reports a failed registry write instead of throwing", () => {
    db.failWrites = true;
    expect(admitRepository(repo, "clone")).toBeNull();
  });

  it("refuses an innocent name that resolves to a launchable one", () => {
    const bundle = path.join(root, "linked.app");
    const link = path.join(root, "innocent");
    mkdirSync(bundle);
    symlinkSync(bundle, link);

    expect(admitRepository(link, "second-instance")).toBeNull();
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it.each([
    ["a relative path", "some/repo"],
    ["a traversal segment", `${root}${path.sep}..${path.sep}x`],
    ["a NUL byte", `${repo}\0`],
    ["an empty string", ""],
    ["a non-string", 42],
  ])("refuses %s", (_label, candidate) => {
    expect(admitRepository(candidate, "cli")).toBeNull();
    expect(Object.keys(rows)).toHaveLength(0);
  });
});

describe("findKnownRepository", () => {
  it("knows nothing about an unregistered key", () => {
    expect(findKnownRepository(keyOf(repo))).toBeNull();
  });

  it.each([undefined, null, 42, ""])("rejects the key %j", (key) => {
    expect(findKnownRepository(key)).toBeNull();
  });

  it("keeps an entry whose folder has gone (an offline share)", () => {
    const gone = path.join(root, "offline");
    mkdirSync(gone);
    const key = admitRepository(gone, "cli");
    rmSync(gone, { recursive: true });

    expect(findKnownRepository(key)).toBe(gone);
  });

  it("forgets an entry on request", () => {
    const key = admitRepository(repo, "cli") as string;
    forgetKnownRepository(key);
    expect(findKnownRepository(key)).toBeNull();
  });

  it("forgets every key filed for a path, canonical and alias alike", () => {
    const key = admitRepository(repo, "cli", "legacy-alias-key") as string;
    forgetKnownRepositoriesByPath(repo);
    expect(findKnownRepository(key)).toBeNull();
    expect(findKnownRepository("legacy-alias-key")).toBeNull();
  });
});

describe("dialog tickets", () => {
  it("admits the picked path on its first redemption only", () => {
    pickExisting(repo);

    redeemDialogTicket(repo);
    expect(rows[keyOf(repo)]).toEqual({ path: repo, source: "dialog" });

    delete rows[keyOf(repo)];
    redeemDialogTicket(repo);
    expect(rows[keyOf(repo)]).toBeUndefined();
  });

  it("matches the normalised spelling of the picked path", () => {
    pickExisting(`${repo}${path.sep}`);
    redeemDialogTicket(repo);
    expect(rows[keyOf(repo)]?.source).toBe("dialog");
  });

  it("does not admit a path the dialog never returned", () => {
    pickExisting(root);
    redeemDialogTicket(repo);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("expires after two minutes", () => {
    vi.useFakeTimers();
    pickExisting(repo);
    vi.advanceTimersByTime(2 * 60_000);

    redeemDialogTicket(repo);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("is still good just before expiry", () => {
    vi.useFakeTimers();
    pickExisting(repo);
    vi.advanceTimersByTime(2 * 60_000 - 1);

    redeemDialogTicket(repo);
    expect(rows[keyOf(repo)]?.source).toBe("dialog");
  });

  it("still applies the name rule", () => {
    const bundle = path.join(root, "picked.app");
    mkdirSync(bundle);
    pickExisting(bundle);
    redeemDialogTicket(bundle);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("applies the name rule to the picked spelling, not only its target", () => {
    const target = path.join(root, "plain-target");
    const pickedLink = path.join(root, "picked-link.app");
    mkdirSync(target);
    symlinkSync(target, pickedLink);

    pickExisting(pickedLink);
    redeemDialogTicket(target);
    expect(Object.keys(rows)).toHaveLength(0);
  });
});

describe("clone and create targets", () => {
  // A fresh parent per test: capabilities live in module state.
  let parent: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(root, "parent-"));
  });

  it.each([
    ["repositoryClone", "clone"],
    ["repositoryCreate", "create"],
  ])(
    "admits a %s target whose parent was picked in main's dialog",
    (loreLibCall, source) => {
      const target = path.join(parent, "new");
      pickLocation(parent);

      const held = claimParentCapability(target);
      mkdirSync(target);
      admitAfterLoreSuccess(loreLibCall, target, held);

      expect(held).toBe(true);
      expect(rows[keyOf(target)]).toEqual({ path: target, source });
    }
  );

  it("does not admit a target in a typed location", () => {
    const target = path.join(parent, "typed");

    const held = claimParentCapability(target);
    admitAfterLoreSuccess("repositoryClone", target, held);

    expect(held).toBe(false);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("does not admit a target when the dialog picked another parent", () => {
    const otherParent = mkdtempSync(path.join(root, "other-parent-"));
    pickLocation(otherParent);

    expect(claimParentCapability(path.join(parent, "new"))).toBe(false);
  });

  it("matches the parent's normalised spelling", () => {
    pickLocation(`${parent}${path.sep}`);
    expect(claimParentCapability(path.join(parent, "new"))).toBe(true);
  });

  // The forms prefill the last pick on later opens; without this a remembered
  // folder would get the "not chosen with Browse" confirmation.
  it("stays a parent for later targets, so the remembered folder needs no confirmation", () => {
    pickLocation(parent);

    expect(claimParentCapability(path.join(parent, "first"))).toBe(true);
    expect(claimParentCapability(path.join(parent, "second"))).toBe(true);
  });

  it("does not expire", () => {
    vi.useFakeTimers();
    pickLocation(parent);
    vi.advanceTimersByTime(24 * 60 * 60_000);

    expect(claimParentCapability(path.join(parent, "new"))).toBe(true);
  });

  it("is replaced by the next pick", () => {
    const nextParent = mkdtempSync(path.join(root, "next-parent-"));
    pickLocation(parent);
    pickLocation(nextParent);

    expect(claimParentCapability(path.join(parent, "new"))).toBe(false);
    expect(claimParentCapability(path.join(nextParent, "new"))).toBe(true);
  });

  it("is not replaced by a pick for another purpose", () => {
    const repoPick = mkdtempSync(path.join(root, "existing-"));
    pickLocation(parent);
    pickExisting(repoPick);

    expect(claimParentCapability(path.join(parent, "new"))).toBe(true);
  });

  it("does not cover a subfolder of the picked folder", () => {
    pickLocation(parent);
    mkdirSync(path.join(parent, "team"));

    expect(claimParentCapability(path.join(parent, "team", "game"))).toBe(
      false
    );
  });

  it("stays with the picked folder, not wherever it later resolves to", () => {
    const pickedLink = path.join(root, `picked-link-${path.basename(parent)}`);
    const elsewhere = mkdtempSync(path.join(root, "elsewhere-"));
    symlinkSync(parent, pickedLink);
    pickLocation(pickedLink);
    rmSync(pickedLink);
    symlinkSync(elsewhere, pickedLink);

    expect(claimParentCapability(path.join(pickedLink, "new"))).toBe(false);
    expect(claimParentCapability(path.join(parent, "new"))).toBe(true);
  });

  it("does not admit a target that did not hold the capability", () => {
    const target = path.join(parent, "new");
    pickLocation(parent);

    admitAfterLoreSuccess("repositoryClone", target, false);

    expect(Object.keys(rows)).toHaveLength(0);
  });

  it.each(["repositoryClone", "repositoryCreate"])(
    "applies the name rule to a %s target",
    (loreLibCall) => {
      const target = path.join(parent, "clone.app");
      pickLocation(parent);

      admitAfterLoreSuccess(loreLibCall, target, claimParentCapability(target));

      expect(Object.keys(rows)).toHaveLength(0);
    }
  );

  it("keeps a preview scratch clone out of the registry", async () => {
    const scratch = await createScratchCloneDirectory();
    admitAfterLoreSuccess("repositoryClone", scratch, true);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  describe("an existing target", () => {
    const run = (loreLibCall: string, target: string) => {
      const held = claimParentCapability(target);
      admitAfterLoreSuccess(loreLibCall, target, held);
      return held;
    };

    it.each(["repositoryClone", "repositoryCreate"])(
      "%s: refuses a target that is a symlink to a folder outside the parent",
      (loreLibCall) => {
        const outside = mkdtempSync(path.join(root, "outside-"));
        const target = path.join(parent, "escape");
        symlinkSync(outside, target);
        pickLocation(parent);

        expect(run(loreLibCall, target)).toBe(false);
        expect(Object.keys(rows)).toHaveLength(0);
      }
    );

    it("does not spend the parent's capability on a refused symlink", () => {
      const outside = mkdtempSync(path.join(root, "outside-"));
      symlinkSync(outside, path.join(parent, "escape"));
      pickLocation(parent);

      claimParentCapability(path.join(parent, "escape"));

      expect(claimParentCapability(path.join(parent, "real"))).toBe(true);
    });

    it("refuses a symlink target under main's default location too", () => {
      const outside = mkdtempSync(path.join(root, "outside-"));
      const target = path.join(parent, "escape");
      symlinkSync(outside, target);
      grantStandingParentCapability(parent);

      expect(run("repositoryClone", target)).toBe(false);
      expect(Object.keys(rows)).toHaveLength(0);
      grantStandingParentCapability("");
    });

    it("refuses a target that is a file", () => {
      const target = path.join(parent, "file");
      writeFileSync(target, "x");
      pickLocation(parent);

      expect(run("repositoryCreate", target)).toBe(false);
      expect(Object.keys(rows)).toHaveLength(0);
    });

    it.each(["repositoryClone", "repositoryCreate"])(
      "%s: admits a real empty folder",
      (loreLibCall) => {
        const target = path.join(parent, "empty");
        mkdirSync(target);
        pickLocation(parent);

        expect(run(loreLibCall, target)).toBe(true);
        expect(rows[keyOf(target)]?.path).toBe(target);
      }
    );

    it("admits a target that does not exist yet", () => {
      const target = path.join(parent, "absent");
      pickLocation(parent);

      const held = claimParentCapability(target);
      mkdirSync(target);
      admitAfterLoreSuccess("repositoryClone", target, held);

      expect(held).toBe(true);
      expect(rows[keyOf(target)]?.path).toBe(target);
    });

    it("refuses at admission a target swapped for a symlink after the claim", () => {
      const outside = mkdtempSync(path.join(root, "outside-"));
      const target = path.join(parent, "swapped");
      pickLocation(parent);

      const held = claimParentCapability(target);
      symlinkSync(outside, target);
      admitAfterLoreSuccess("repositoryClone", target, held);

      expect(held).toBe(true);
      expect(Object.keys(rows)).toHaveLength(0);
    });

    // Same parent, so a parent-only comparison would pass and register the
    // sibling's real path.
    it("refuses at admission a target swapped for a symlink to a sibling repository", () => {
      const sibling = path.join(parent, "sibling");
      mkdirSync(path.join(sibling, ".lore"), { recursive: true });
      const target = path.join(parent, "swapped-to-sibling");
      pickLocation(parent);

      const held = claimParentCapability(target);
      symlinkSync(sibling, target);
      admitAfterLoreSuccess("repositoryClone", target, held);

      expect(held).toBe(true);
      expect(Object.keys(rows)).toHaveLength(0);
    });

    it("registers a real directory created by the command", () => {
      const target = path.join(parent, "created");
      pickLocation(parent);

      const held = claimParentCapability(target);
      mkdirSync(path.join(target, ".lore"), { recursive: true });
      admitAfterLoreSuccess("repositoryCreate", target, held);

      expect(rows[keyOf(target)]).toEqual({ path: target, source: "create" });
    });
  });
});

describe("claimConfirmedTarget", () => {
  let parent: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(root, "confirmed-"));
  });

  it("covers an approved typed target and its retries", () => {
    const target = path.join(parent, "typed");

    expect(claimConfirmedTarget(target)).toBe(true);
    expect(claimParentCapability(target)).toBe(true);
    expect(claimParentCapability(target)).toBe(true);
  });

  it("covers only the approved target, not its siblings", () => {
    expect(claimConfirmedTarget(path.join(parent, "typed"))).toBe(true);
    expect(claimParentCapability(path.join(parent, "sibling"))).toBe(false);
  });

  it("admits the approved target once the clone succeeds", () => {
    const target = path.join(parent, "typed");
    const held = claimConfirmedTarget(target);
    mkdirSync(target);

    admitAfterLoreSuccess("repositoryClone", target, held);

    expect(rows[keyOf(target)]).toEqual({ path: target, source: "clone" });
  });

  it("refuses a target that is a symlink", () => {
    const outside = mkdtempSync(path.join(root, "outside-"));
    const target = path.join(parent, "escape");
    symlinkSync(outside, target);

    expect(claimConfirmedTarget(target)).toBe(false);
  });

  it.each([
    ["a relative path", "typed"],
    ["a traversal segment", "/a/../b"],
    ["a non-string", 42],
  ])("refuses %s", (_label, target) => {
    expect(claimConfirmedTarget(target)).toBe(false);
  });
});

describe("isPlainDirectory", () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(path.join(root, "plain-"));
  });

  it("accepts a real directory whose realpath is exactly the expected one", () => {
    const dir = path.join(base, "dir");
    mkdirSync(dir);
    expect(isPlainDirectory(dir, dir)).toBe(true);
  });

  it("refuses a symlink, even to a real directory with the expected realpath", () => {
    const dir = path.join(base, "dir");
    const link = path.join(base, "link");
    mkdirSync(dir);
    symlinkSync(dir, link);
    expect(isPlainDirectory(link, dir)).toBe(false);
    expect(isPlainDirectory(link, link)).toBe(false);
  });

  it("refuses a file", () => {
    const file = path.join(base, "file");
    writeFileSync(file, "x");
    expect(isPlainDirectory(file, file)).toBe(false);
  });

  it("refuses a real directory whose realpath is not the expected one", () => {
    const dir = path.join(base, "dir");
    mkdirSync(dir);
    expect(isPlainDirectory(dir, path.join(base, "other"))).toBe(false);
  });

  it("refuses a missing path", () => {
    const missing = path.join(base, "missing");
    expect(isPlainDirectory(missing, missing)).toBe(false);
  });

  // The start check compares against the parent's realpath, so a parent
  // reached through a symlink (macOS /var -> /private/var) still matches.
  it("lets a clone start in a real empty folder under a symlinked parent", () => {
    const realParent = mkdtempSync(path.join(root, "real-parent-"));
    const linkedParent = path.join(root, `linked-${path.basename(realParent)}`);
    symlinkSync(realParent, linkedParent);
    mkdirSync(path.join(realParent, "empty"));
    recordDialogPick(linkedParent, "new-repository-location");

    expect(claimParentCapability(path.join(linkedParent, "empty"))).toBe(true);
  });
});

describe("dialog purposes", () => {
  let picked: string;
  beforeEach(() => {
    picked = mkdtempSync(path.join(root, "picked-"));
  });

  it("an existing-repository pick admits the picked folder, but is no parent", () => {
    pickExisting(picked);

    expect(claimParentCapability(path.join(picked, "clone"))).toBe(false);
    redeemDialogTicket(picked);
    expect(rows[keyOf(picked)]?.source).toBe("dialog");
  });

  it("a new-repository-location pick is a parent, but is not admitted itself", () => {
    pickLocation(picked);

    redeemDialogTicket(picked);
    expect(Object.keys(rows)).toHaveLength(0);
    expect(claimParentCapability(path.join(picked, "clone"))).toBe(true);
  });

  it.each([undefined, "", "view-file", 42, "EXISTING-REPOSITORY"])(
    "a pick for the purpose %j grants nothing",
    (purpose) => {
      recordDialogPick(picked, purpose);

      redeemDialogTicket(picked);
      expect(Object.keys(rows)).toHaveLength(0);
      expect(claimParentCapability(path.join(picked, "clone"))).toBe(false);
    }
  );
});

describe("the default location main hands out", () => {
  // A fresh default per test: main holds one standing grant, and each grant
  // replaces it.
  let defaultFolder: string;
  beforeEach(() => {
    defaultFolder = path.join(
      mkdtempSync(path.join(root, "home-")),
      "repositories"
    );
    mkdirSync(defaultFolder);
  });

  const cloneInto = (target: string, loreLibCall = "repositoryClone") => {
    const held = claimParentCapability(target);
    mkdirSync(target, { recursive: true });
    admitAfterLoreSuccess(loreLibCall, target, held);
    return held;
  };

  it.each([
    ["repositoryClone", "clone"],
    ["repositoryCreate", "create"],
  ])(
    "admits a %s target in it without any dialog pick",
    (loreLibCall, source) => {
      grantStandingParentCapability(defaultFolder);
      const target = path.join(defaultFolder, "game");

      expect(cloneInto(target, loreLibCall)).toBe(true);
      expect(rows[keyOf(target)]).toEqual({ path: target, source });
    }
  );

  it("is not spent: every target in it is admitted", () => {
    grantStandingParentCapability(defaultFolder);
    const first = path.join(defaultFolder, "first");
    const second = path.join(defaultFolder, "second");

    expect(cloneInto(first)).toBe(true);
    expect(cloneInto(second)).toBe(true);
    expect(rows[keyOf(first)]?.source).toBe("clone");
    expect(rows[keyOf(second)]?.source).toBe("clone");
  });

  it("does not cover its subfolders", () => {
    grantStandingParentCapability(defaultFolder);
    const target = path.join(defaultFolder, "team", "game");
    mkdirSync(path.dirname(target));

    expect(cloneInto(target)).toBe(false);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("does not cover another folder, such as a last-used or typed one", () => {
    grantStandingParentCapability(defaultFolder);
    const lastUsed = mkdtempSync(path.join(root, "last-used-"));

    expect(cloneInto(path.join(lastUsed, "game"))).toBe(false);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("matches once a default that did not exist when granted is created", () => {
    // Through a symlinked parent, as macOS's /var -> /private/var would be.
    const realHome = mkdtempSync(path.join(root, "real-home-"));
    const linkedHome = path.join(root, `linked-${path.basename(realHome)}`);
    symlinkSync(realHome, linkedHome);
    const notYetCreated = path.join(linkedHome, "repositories");
    grantStandingParentCapability(notYetCreated);

    mkdirSync(notYetCreated);
    const target = path.join(notYetCreated, "game");

    expect(cloneInto(target)).toBe(true);
    expect(rows[keyOf(target)]?.path).toBe(
      path.join(realHome, "repositories", "game")
    );
  });

  it("still applies the name rule to the target", () => {
    grantStandingParentCapability(defaultFolder);
    const target = path.join(defaultFolder, "game.app");

    cloneInto(target);

    expect(Object.keys(rows)).toHaveLength(0);
  });
});

describe("admitAfterLoreSuccess on reads", () => {
  it.each(["repositoryStatus", "repositoryInfo"])(
    "redeems a dialog ticket on %s",
    (loreLibCall) => {
      pickExisting(repo);
      admitAfterLoreSuccess(loreLibCall, repo, false);
      expect(rows[keyOf(repo)]?.source).toBe("dialog");
    }
  );

  it("does not admit a status read without a ticket", () => {
    admitAfterLoreSuccess("repositoryStatus", repo, false);
    expect(Object.keys(rows)).toHaveLength(0);
  });

  it("ignores other commands", () => {
    pickExisting(repo);
    admitAfterLoreSuccess("branchList", repo, true);
    expect(Object.keys(rows)).toHaveLength(0);
  });
});

describe("isKnownRepositoryPath", () => {
  it("knows a registered repository by any spelling of its path", () => {
    const alias = path.join(root, "game-alias");
    symlinkSync(repo, alias);
    admitRepository(repo, "cli");

    expect(isKnownRepositoryPath(repo)).toBe(true);
    expect(isKnownRepositoryPath(`${repo}${path.sep}`)).toBe(true);
    expect(isKnownRepositoryPath(alias)).toBe(true);
  });

  it("does not know an unregistered path", () => {
    expect(isKnownRepositoryPath(repo)).toBe(false);
    expect(isKnownRepositoryPath("")).toBe(false);
  });
});

describe("logging", () => {
  it("logs a refused path with control and bidi characters escaped", () => {
    admitRepository("relative\n\u202Epath", "cli");

    const message = String(logWarn.mock.calls.at(-1)?.[0]);
    expect(message).toContain("relative\\u{000A}\\u{202E}path");
    expect(message).not.toMatch(/[\n\u202E]/);
  });
});

// Finding 16: delete compares against what was admitted, so admission must
// record which folder it was.
describe("admitted folder identity", () => {
  it("records the folder's device and inode at admission", () => {
    const target = mkdtempSync(path.join(root, "identity-"));

    const key = admitRepository(target, "cli");

    expect(findKnownRepositoryRecord(key)).toEqual({
      path: normalizeRepositoryPath(target),
      identity: readFolderIdentity(normalizeRepositoryPath(target)),
    });
    expect(readFolderIdentity(target)?.ino).toMatch(/^\d+$/);
  });

  it("backfills a row admitted without one, and never overwrites one", () => {
    const target = normalizeRepositoryPath(
      mkdtempSync(path.join(root, "legacy-"))
    );
    const key = keyOf(target);
    rows[key] = { path: target, source: "confirmed" };
    identities[key] = null;

    recordMissingIdentity(target);
    const first = identities[key];
    rmSync(target, { recursive: true });
    mkdirSync(target);
    recordMissingIdentity(target);

    expect(first).toMatchObject({ dev: expect.any(String) });
    expect(identities[key]).toBe(first);
    expect(identities[key]).not.toEqual(readFolderIdentity(target));
  });

  it("replaces the identity when main witnesses the path admitted again", () => {
    const target = mkdtempSync(path.join(root, "recloned-"));
    const key = admitRepository(target, "dialog");
    const first = findKnownRepositoryRecord(key)?.identity;
    rmSync(target, { recursive: true });
    mkdirSync(target);

    admitRepository(target, "cli");

    expect(findKnownRepositoryRecord(key)).toEqual({
      path: normalizeRepositoryPath(target),
      identity: readFolderIdentity(normalizeRepositoryPath(target)),
    });
    expect(findKnownRepositoryRecord(key)?.identity).not.toEqual(first);
    expect(rows[key].source).toBe("dialog");
  });

  it("keeps the identity when a nested open admits the path again", () => {
    const target = mkdtempSync(path.join(root, "nested-again-"));
    const key = admitRepository(target, "dialog");
    const first = findKnownRepositoryRecord(key)?.identity;
    rmSync(target, { recursive: true });
    mkdirSync(target);

    admitRepository(target, "nested");

    expect(findKnownRepositoryRecord(key)?.identity).toEqual(first);
  });

  it("reads no identity for a symlink or a missing path", () => {
    const real = mkdtempSync(path.join(root, "real-"));
    const link = path.join(root, `link-${path.basename(real)}`);
    symlinkSync(real, link);

    expect(readFolderIdentity(link)).toBeNull();
    expect(readFolderIdentity(path.join(root, "missing"))).toBeNull();
  });
});
