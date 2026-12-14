// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  collectLocalChangeBlockingPaths,
  createLocalChangeBlockingPathCollector,
  isMissingRepositoryMetadataError,
  isSwfsRelayRequiredMessage,
  isTransientConnectionError,
  parseLocalChangeBlockingPath,
  stripLocationSuffix,
  stripVariantSuffix,
} from "@shared/loreErrors";
import { describe, expect, it } from "vitest";

describe("stripLocationSuffix", () => {
  it("strips a Windows-path source location (ref 21534)", () => {
    expect(
      stripLocationSuffix(
        "Unable to create a branch without a previous revision, commit something first at lore-revision\\src\\branch\\create.rs:23:1"
      )
    ).toBe(
      "Unable to create a branch without a previous revision, commit something first"
    );
  });

  it("strips a location with a wide column (ref 21534)", () => {
    expect(
      stripLocationSuffix(
        "Branch main already exists, use switch instead at lore-revision\\src\\branch\\create.rs:195:28"
      )
    ).toBe("Branch main already exists, use switch instead");
  });

  it("strips a location without a column", () => {
    expect(stripLocationSuffix("boom at path/to/file.rs:42")).toBe("boom");
  });

  it("leaves messages without a trailing location untouched", () => {
    expect(stripLocationSuffix("Branch main already exists")).toBe(
      "Branch main already exists"
    );
  });
});

describe("stripVariantSuffix", () => {
  it("still trims the technical variant suffix", () => {
    expect(stripVariantSuffix("Boom | Variant(x)")).toBe("Boom");
  });
});

describe("isTransientConnectionError", () => {
  it("matches the clone error reported in ref 20164", () => {
    expect(
      isTransientConnectionError(
        "reading immutable data: Not connected to remote: get: Failed sending command: Server returned error code 3."
      )
    ).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(isTransientConnectionError("NOT CONNECTED TO REMOTE")).toBe(true);
  });

  it("does not match unrelated errors", () => {
    expect(isTransientConnectionError("Repository already exists")).toBe(false);
  });

  it("handles an undefined message", () => {
    expect(isTransientConnectionError(undefined)).toBe(false);
  });
});

describe("isMissingRepositoryMetadataError", () => {
  it("matches main's refusal for a path without .lore/.urc", () => {
    expect(
      isMissingRepositoryMetadataError(
        "Error invoking remote method 'lore:invoke': Error: authLoginInteractive: not a repository: /repo"
      )
    ).toBe(true);
  });

  it("ignores other errors", () => {
    expect(isMissingRepositoryMetadataError("Branch has diverged")).toBe(false);
    expect(isMissingRepositoryMetadataError(undefined)).toBe(false);
  });
});

describe("isSwfsRelayRequiredMessage", () => {
  it("matches Lore's generic internal refusal", () => {
    expect(isSwfsRelayRequiredMessage("Repository not found")).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(isSwfsRelayRequiredMessage("REPOSITORY NOT FOUND")).toBe(true);
  });

  it("does not match unrelated errors", () => {
    expect(isSwfsRelayRequiredMessage("Branch has diverged")).toBe(false);
  });

  it("handles an undefined message", () => {
    expect(isSwfsRelayRequiredMessage(undefined)).toBe(false);
  });
});

describe("parseLocalChangeBlockingPath", () => {
  it("extracts path from incoming-size message with spaces", () => {
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: dir/sub/my file.txt (incoming size 16 bytes, file system size 14 bytes)"
      )
    ).toBe("dir/sub/my file.txt");
  });

  it("extracts path from moved-file message", () => {
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: to-move.txt, which the incoming revision moves to moved.txt"
      )
    ).toBe("to-move.txt");
  });

  it("extracts path from bare File has local changes message and normalizes Windows separators", () => {
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: Content\\Assets\\Hero.uasset"
      )
    ).toBe("Content/Assets/Hero.uasset");
  });

  it("extracts path from deleted-file-modified messages with or without metadata suffix", () => {
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: to-delete.txt"
      )
    ).toBe("to-delete.txt");
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: dir\\sub\\b.txt, size 6 mtime 123, revision mode 0 size 3 hash abc"
      )
    ).toBe("dir/sub/b.txt");
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: dir/locked.txt, not readable"
      )
    ).toBe("dir/locked.txt");
  });

  it("preserves filenames containing metadata delimiters when trailing metadata is well-formed", () => {
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: data (incoming size 5).csv (incoming size 16 bytes, file system size 14 bytes)"
      )
    ).toBe("data (incoming size 5).csv");
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: data, size 2.csv (incoming size 16 bytes, file system size 14 bytes)"
      )
    ).toBe("data, size 2.csv");
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: data, size 2.csv, size 6 mtime 123, revision mode 0 size 3 hash abc"
      )
    ).toBe("data, size 2.csv");
  });

  it("fails closed when a delimiter appears inside a filename ambiguously", () => {
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: data (incoming size 5).csv"
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: a, which the incoming revision moves to b, which the incoming revision moves to c"
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath(
        "File has local changes: a, which the incoming revision moves to "
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: data, size 2.csv"
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath(
        "Deleted file is currently modified in file system: a, not readable, not readable"
      )
    ).toBeNull();
  });

  it("ignores non-matching errors and empty messages", () => {
    expect(
      parseLocalChangeBlockingPath(
        "Local modifications prevent synchronization"
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath(
        "Deleted directory has modified files in file system: dir"
      )
    ).toBeNull();
    expect(
      parseLocalChangeBlockingPath("File has local changes:   ")
    ).toBeNull();
    expect(parseLocalChangeBlockingPath(undefined)).toBeNull();
  });
});

describe("collectLocalChangeBlockingPaths", () => {
  it("deduplicates paths, handles prototype-named paths, and flags overflow", () => {
    const result = collectLocalChangeBlockingPaths(
      [
        "File has local changes: a.txt (incoming size 1 bytes, file system size 2 bytes)",
        "File has local changes: dir\\b.txt (incoming size 3 bytes, file system size 4 bytes)",
        "File has local changes: dir/b.txt (incoming size 3 bytes, file system size 4 bytes)",
        "File has local changes: constructor (incoming size 1 bytes, file system size 2 bytes)",
        "File has local changes: __proto__ (incoming size 1 bytes, file system size 2 bytes)",
        "Local modifications prevent synchronization",
      ],
      3
    );

    expect(result).toEqual({
      paths: ["a.txt", "dir/b.txt", "constructor"],
      hasMore: true,
    });
  });

  it("does not flag overflow when duplicates arrive at the limit", () => {
    const collector = createLocalChangeBlockingPathCollector(2);
    collector.addMessage("File has local changes: a.txt");
    collector.addMessage("File has local changes: b.txt");
    collector.addMessage("File has local changes: a.txt");

    expect(collector.getResult()).toEqual({
      paths: ["a.txt", "b.txt"],
      hasMore: false,
    });

    collector.addMessage("File has local changes: c.txt");
    expect(collector.getResult()).toEqual({
      paths: ["a.txt", "b.txt"],
      hasMore: true,
    });
  });
});
