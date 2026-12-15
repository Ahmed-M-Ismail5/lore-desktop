// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  buildEntry,
  humanize,
  parseOneline,
  parseSubject,
  upsertEntry,
} from "../generate-changelog.mjs";

describe("parseSubject", () => {
  it("parses type, scope, and subject", () => {
    expect(parseSubject("feat(updates): show changelog")).toEqual({
      type: "feat",
      scope: "updates",
      breaking: false,
      subject: "show changelog",
    });
  });

  it("parses a scopeless commit and a breaking marker", () => {
    expect(parseSubject("fix: correct thing")).toMatchObject({
      type: "fix",
      scope: null,
    });
    expect(parseSubject("feat(api)!: drop v1")).toMatchObject({
      breaking: true,
    });
  });

  it("returns null for non-conventional subjects", () => {
    expect(parseSubject("random commit message")).toBeNull();
    expect(parseSubject("Merge branch main")).toBeNull();
  });
});

describe("humanize", () => {
  it("capitalizes and strips trailing ticket refs", () => {
    expect(humanize("guard archive of default branch (ref 20928)")).toBe(
      "Guard archive of default branch"
    );
    expect(humanize("support loreignore")).toBe("Support loreignore");
  });

  it("strips a trailing comma-separated list of ticket refs", () => {
    expect(
      humanize("read named views (ref 25952, ref 25949, ref 25942, ref 25933)")
    ).toBe("Read named views");
  });

  it("strips a single ref N trailer", () => {
    expect(humanize("fix thing (ref 123)")).toBe("Fix thing");
  });

  it("leaves a trailing parenthetical that isn't only ticket refs", () => {
    expect(humanize("clarify wording (not a ticket)")).toBe(
      "Clarify wording (not a ticket)"
    );
  });
});

describe("buildEntry", () => {
  // Newest-first, mirroring `lore revision history --oneline`.
  const commits = parseOneline(
    [
      "1241 chore: bump version to 0.8.501",
      "1239 docs(decision): add ADR for local repositories",
      "1238 fix(deb): fix Linux package maintainer field",
      "1236 chore(deps): move @lore-vcs/sdk to peerDependencies",
      "1235 feat(branches): attribute local-only authors to current user",
      "1232 feat(files-tree): support loreignore",
      "1230 fix(conflicts): sync file preview scrolling across panels",
      "1229 chore: bump version to 0.8.500",
      "1225 fix(revisions): keep the branch-dropdown selection",
    ].join("\n")
  );

  it("collects feat+fix since the previous release into separate lists", () => {
    const entry = buildEntry(commits, "0.8.501", "2026-07-22");
    expect(entry).toEqual({
      version: "0.8.501",
      date: "2026-07-22",
      features: [
        "Attribute local-only authors to current user",
        "Support loreignore",
      ],
      fixes: [
        "Fix Linux package maintainer field",
        "Sync file preview scrolling across panels",
      ],
    });
  });

  it("stops at the previous version's bump (excludes prior release's commits)", () => {
    const entry = buildEntry(commits, "0.8.501", "2026-07-22");
    // 1225 belongs to 0.8.500 — must not leak into 0.8.501.
    expect(entry.fixes).not.toContain("Keep the branch-dropdown selection");
  });

  it("drops chore/deps/docs and the current version's own bump", () => {
    const entry = buildEntry(commits, "0.8.501", "2026-07-22");
    const all = [...entry.features, ...entry.fixes];
    expect(all).not.toContain("Bump version to 0.8.501");
    expect(all.some((i) => /peerDependencies|ADR/i.test(i))).toBe(false);
  });

  it("dedupes identical humanized items", () => {
    const dupes = parseOneline(
      [
        "3 fix(a): same fix",
        "2 fix(b): same fix",
        "1 chore: bump version to 0.1.0",
      ].join("\n")
    );
    expect(buildEntry(dupes, "0.2.0", "2026-01-01").fixes).toEqual([
      "Same fix",
    ]);
  });

  it("treats a nightly version (no own bump) as cumulative since the last release", () => {
    // A nightly has no matching "bump version to" commit, so it walks back to
    // the last release bump and collects everything after it.
    const nightly = parseOneline(
      [
        "3245 feat(x): add feature X",
        "3244 fix(y): fix bug Y",
        "3240 chore: bump version to 0.9.000",
        "3230 feat(z): shipped in the 0.9.000 release",
      ].join("\n")
    );
    const entry = buildEntry(nightly, "0.9.000-nightly.3245", "2026-08-05");
    expect(entry.features).toEqual(["Add feature X"]);
    expect(entry.fixes).toEqual(["Fix bug Y"]);
    expect([...entry.features, ...entry.fixes]).not.toContain(
      "Shipped in the 0.9.000 release"
    );
  });
});

describe("upsertEntry", () => {
  it("replaces an existing entry for the same version and prepends", () => {
    const existing = [
      { version: "0.8.500", date: "2026-07-16", items: ["old"] },
    ];
    const next = upsertEntry(existing, {
      version: "0.8.501",
      date: "2026-07-22",
      items: ["new"],
    });
    expect(next.map((e) => e.version)).toEqual(["0.8.501", "0.8.500"]);
  });

  it("overwrites when the version already exists", () => {
    const existing = [{ version: "0.8.501", date: "x", items: ["stale"] }];
    const next = upsertEntry(existing, {
      version: "0.8.501",
      date: "2026-07-22",
      items: ["fresh"],
    });
    expect(next).toHaveLength(1);
    expect(next[0].items).toEqual(["fresh"]);
  });
});
