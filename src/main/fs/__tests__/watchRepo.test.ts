// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import path, { sep as PATH_SEP } from "path";

import { describe, expect, it } from "vitest";

import { createMetaChangeLog, squashByAncestry, watchRepo } from "../watchRepo";

const p = (...segments: string[]) => PATH_SEP + segments.join(PATH_SEP);

describe("squashByAncestry", () => {
  it("returns short batches untouched", () => {
    expect(squashByAncestry([])).toEqual([]);
    expect(squashByAncestry([p("a")])).toEqual([p("a")]);
  });

  it("dedupes repeated paths", () => {
    expect(squashByAncestry([p("a"), p("a")])).toEqual([p("a")]);
  });

  it("drops a descendant when its parent is in the batch", () => {
    expect(squashByAncestry([p("a"), p("a", "b")])).toEqual([p("a")]);
  });

  it("drops a descendant regardless of input order", () => {
    expect(squashByAncestry([p("a", "b"), p("a")])).toEqual([p("a")]);
  });

  it("drops a deep descendant of a kept ancestor", () => {
    expect(squashByAncestry([p("a", "b", "c", "d"), p("a")])).toEqual([p("a")]);
  });

  // Prefix matching must respect separator boundaries: "/a" is not an
  // ancestor of "/ab".
  it("does not treat a name prefix as an ancestor", () => {
    expect(squashByAncestry([p("a"), p("ab")]).sort()).toEqual(
      [p("a"), p("ab")].sort()
    );
    expect(squashByAncestry([p("a", "b"), p("a", "bc")]).sort()).toEqual(
      [p("a", "b"), p("a", "bc")].sort()
    );
  });

  it("keeps unrelated siblings", () => {
    expect(squashByAncestry([p("x", "y"), p("a", "b")]).sort()).toEqual(
      [p("a", "b"), p("x", "y")].sort()
    );
  });

  it("keeps only the shallowest ancestor of a chain", () => {
    expect(squashByAncestry([p("a", "b", "c"), p("a"), p("a", "b")])).toEqual([
      p("a"),
    ]);
  });

  it("collapses a large batch to one when the common ancestor is reported", () => {
    const paths = [p("repo")];
    for (let dir = 1; dir <= 20; dir++) {
      for (let file = 1; file <= 50; file++) {
        paths.push(p("repo", `d${dir}`, `f${file}.js`));
      }
    }

    expect(squashByAncestry(paths)).toEqual([p("repo")]);
  });

  // The timeout is the assertion: a quadratic ancestor lookup takes ~19 s here.
  it("stays linear on 20k parentless paths", () => {
    const paths: string[] = [];
    for (let dir = 1; dir <= 200; dir++) {
      for (let file = 1; file <= 100; file++) {
        paths.push(p("repo", `d${dir}`, `sub${dir}`, `f${file}.js`));
      }
    }
    expect(paths).toHaveLength(20_000);
    expect(squashByAncestry(paths)).toHaveLength(20_000);
  }, 10_000);
});

describe("createMetaChangeLog", () => {
  it("names each distinct entry once and counts every event", () => {
    const metaLog = createMetaChangeLog();
    metaLog.add(".lore/index");
    metaLog.add(".lore/index");
    metaLog.add(".lore/HEAD");
    expect(metaLog.drain()).toBe(
      "Repository meta change (3 events): .lore/index, .lore/HEAD"
    );
  });

  it("marks the list as truncated past the limit", () => {
    const metaLog = createMetaChangeLog(2);
    for (const name of ["a", "b", "c", "a"]) metaLog.add(name);
    expect(metaLog.drain()).toBe("Repository meta change (4 events): a, b, …");
  });

  it("remembers when the batch's first change happened until drained", () => {
    const metaLog = createMetaChangeLog();
    expect(metaLog.firstEventAt()).toBeUndefined();
    metaLog.add("a", 100);
    metaLog.add("b", 200);
    expect(metaLog.firstEventAt()).toBe(100);
    metaLog.drain();
    expect(metaLog.firstEventAt()).toBeUndefined();
  });

  it("starts empty after a drain", () => {
    const metaLog = createMetaChangeLog(1);
    metaLog.add("a");
    metaLog.add("b");
    metaLog.drain();
    metaLog.add("c");
    expect(metaLog.drain()).toBe("Repository meta change (1 events): c");
  });
});

describe("watchRepo", () => {
  // A repo switch closes the watcher; a check still waiting on the debounce
  // would otherwise report the old repo's state against the new one.
  it("drops a pending metadata change when closed", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "watch-repo-")));
    mkdirSync(path.join(repo, ".lore"));
    let metaChanges = 0;
    const handle = watchRepo(
      repo,
      [".lore"],
      () => {},
      () => metaChanges++,
      () => {}
    );
    try {
      await new Promise((r) => setTimeout(r, 300));
      rmSync(path.join(repo, ".lore"), { recursive: true });
      await new Promise((r) => setTimeout(r, 300));
      handle.close();
      await new Promise((r) => setTimeout(r, 2000));
      expect(metaChanges).toBe(0);
    } finally {
      handle.close();
      rmSync(repo, { recursive: true, force: true });
    }
  }, 10_000);
});
