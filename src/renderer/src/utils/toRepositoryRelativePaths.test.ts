// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  isInRepository,
  toRepositoryFullPath,
  toRepositoryRelativePath,
  toRepositoryRelativePathOrNull,
  toRepositoryRelativePaths,
} from "./toRepositoryRelativePaths";

describe("toRepositoryRelativePath", () => {
  it("strips the repository prefix", () => {
    expect(toRepositoryRelativePath("/repo", "/repo/src/a.txt")).toBe(
      "src/a.txt"
    );
  });

  it("normalizes backslashes on both sides", () => {
    expect(
      toRepositoryRelativePath("C:\\work\\repo", "C:\\work\\repo\\src\\a.txt")
    ).toBe("src/a.txt");
  });

  it("tolerates a trailing separator on the repository path", () => {
    expect(toRepositoryRelativePath("/repo/", "/repo/a.txt")).toBe("a.txt");
  });

  it("passes an already-relative path through unchanged", () => {
    expect(toRepositoryRelativePath("/repo", "src/a.txt")).toBe("src/a.txt");
  });

  it("does not strip a sibling repository sharing the name prefix", () => {
    expect(toRepositoryRelativePath("/repo", "/repo-other/a.txt")).toBe(
      "/repo-other/a.txt"
    );
  });

  it("maps every entry", () => {
    expect(
      toRepositoryRelativePaths("/repo", ["/repo/a.txt", "/repo/b/c.txt"])
    ).toEqual(["a.txt", "b/c.txt"]);
  });

  // The app receives absolute paths built by different code paths; on Windows
  // some carry backslashes and some forward, sometimes mixed in one string.
  it("handles a mixed-separator path against a backslash repository root", () => {
    expect(
      toRepositoryRelativePath("C:\\work\\repo", "C:\\work\\repo/src\\a.txt")
    ).toBe("src/a.txt");
  });

  it("handles a forward-slash repository root with backslash paths", () => {
    expect(
      toRepositoryRelativePath("C:/work/repo", "C:\\work\\repo\\a.txt")
    ).toBe("a.txt");
  });

  it("returns the repository root itself unchanged rather than an empty path", () => {
    expect(toRepositoryRelativePath("/repo", "/repo")).toBe("/repo");
  });
});

describe("toRepositoryRelativePathOrNull", () => {
  it("strips the repository prefix", () => {
    expect(toRepositoryRelativePathOrNull("/repo", "/repo/src/a.txt")).toBe(
      "src/a.txt"
    );
  });

  it("normalizes backslashes on both sides", () => {
    expect(
      toRepositoryRelativePathOrNull(
        "C:\\work\\repo",
        "C:\\work\\repo\\src\\a.txt"
      )
    ).toBe("src/a.txt");
  });

  // The watcher resolves its paths with node's path.resolve (native
  // separators) while repositoryPath is the unresolved CLI argument, so the
  // two genuinely can disagree on slash style.
  it("matches a backslash path against a forward-slash repository root", () => {
    expect(
      toRepositoryRelativePathOrNull("C:/work/repo", "C:\\work\\repo\\a.txt")
    ).toBe("a.txt");
  });

  it("tolerates a trailing separator on the repository path", () => {
    expect(toRepositoryRelativePathOrNull("/repo/", "/repo/a.txt")).toBe(
      "a.txt"
    );
  });

  // The distinction the pass-through variant cannot express.
  it("returns null for a sibling repository sharing the name prefix", () => {
    expect(
      toRepositoryRelativePathOrNull("/repo", "/repo-other/a.txt")
    ).toBeNull();
  });

  it("returns null for an already-relative path", () => {
    expect(toRepositoryRelativePathOrNull("/repo", "src/a.txt")).toBeNull();
  });

  it("returns null for the repository root itself", () => {
    expect(toRepositoryRelativePathOrNull("/repo", "/repo")).toBeNull();
  });

  it("returns an empty string for the repository root with a trailing slash", () => {
    expect(toRepositoryRelativePathOrNull("/repo", "/repo/")).toBe("");
  });

  it("agrees with the pass-through variant wherever it does not return null", () => {
    const cases: [string, string][] = [
      ["/repo", "/repo/src/a.txt"],
      ["C:\\work\\repo", "C:\\work\\repo\\src\\a.txt"],
      ["/repo/", "/repo/a.txt"],
      ["/repo", "/repo-other/a.txt"],
      ["/repo", "src/a.txt"],
      ["/repo", "/repo"],
    ];

    for (const [repo, path] of cases) {
      const orNull = toRepositoryRelativePathOrNull(repo, path);
      if (orNull !== null) {
        expect(toRepositoryRelativePath(repo, path)).toBe(orNull);
      }
    }
  });
});

// The reverse direction: statusFiles are keyed repo-relative while the SDK's
// file arguments are absolute, so folder expansion has to hop back. A root
// stored as "/repo/" used to join to "/repo//src/a.txt", which the forward
// conversion then mis-sliced to "/src/a.txt" and mis-scoped the status read.
describe("toRepositoryFullPath", () => {
  it("joins a relative path onto the repository root", () => {
    expect(toRepositoryFullPath("/repo", "src/a.txt")).toBe("/repo/src/a.txt");
  });

  it("does not double the separator for a root with a trailing slash", () => {
    expect(toRepositoryFullPath("/repo/", "src/a.txt")).toBe("/repo/src/a.txt");
    expect(toRepositoryFullPath("/repo///", "src/a.txt")).toBe(
      "/repo/src/a.txt"
    );
  });

  it("normalizes a Windows root and a Windows relative path", () => {
    expect(toRepositoryFullPath("C:\\work\\repo", "src\\a.txt")).toBe(
      "C:/work/repo/src/a.txt"
    );
  });

  it("drops leading separators on the relative side", () => {
    expect(toRepositoryFullPath("/repo", "/src/a.txt")).toBe("/repo/src/a.txt");
  });

  it("round-trips with toRepositoryRelativePath", () => {
    for (const root of ["/repo", "/repo/", "C:\\work\\repo"]) {
      const full = toRepositoryFullPath(root, "src/deep/a.txt");
      expect(toRepositoryRelativePath(root, full)).toBe("src/deep/a.txt");
    }
  });

  it("keeps a sibling repository out of the round trip", () => {
    expect(
      toRepositoryRelativePathOrNull(
        "/repo",
        toRepositoryFullPath("/repo-other", "a.txt")
      )
    ).toBeNull();
  });
});

describe("isInRepository", () => {
  it("accepts the root and paths beneath it", () => {
    expect(isInRepository("/repo", "/repo")).toBe(true);
    expect(isInRepository("/repo/", "/repo/")).toBe(true);
    expect(isInRepository("/repo", "/repo/src/a.txt")).toBe(true);
  });

  it("rejects a sibling sharing the name prefix", () => {
    expect(isInRepository("/repo", "/repo-other/a.txt")).toBe(false);
  });

  it("rejects an unrelated path", () => {
    expect(isInRepository("/repo", "/elsewhere/a.txt")).toBe(false);
  });

  it("handles mixed separators", () => {
    expect(isInRepository("C:\\work\\repo", "C:/work/repo/a.txt")).toBe(true);
    expect(isInRepository("C:/work/repo", "C:\\work\\repo-x\\a.txt")).toBe(
      false
    );
  });
});
