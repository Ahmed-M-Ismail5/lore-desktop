// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Guards two defect classes the type system cannot see: a channel added to
// ipcEvent but never wired through preload is unreachable from the renderer,
// and two members sharing a value silently route two features onto one
// handler. preload is read as source text, not imported — it calls
// contextBridge at module load, and src/preload is in no vitest project.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ipcEvent } from "../ipcEvents";

const REPO_ROOT = join(__dirname, "..", "..", "..");
const PRELOAD_FILE = join(REPO_ROOT, "src", "preload", "index.ts");
const preloadSource = readFileSync(PRELOAD_FILE, "utf-8");

const channelValues = Object.values(ipcEvent);

const scopedMembers = Object.keys(ipcEvent).filter(
  (name) =>
    name.startsWith("PLUGIN_MGMT_") || name.startsWith("PLUGIN_RENDERER_ENTRY")
);

// 11 PLUGIN_MGMT_* + PLUGIN_RENDERER_ENTRY + PLUGIN_RENDERER_ENTRY_REGISTERED.
// A wrong prefix filter would otherwise let every it.each case vanish.
const EXPECTED_SCOPED_COUNT = 14;

describe("ipcEvent channel contract", () => {
  it("every ipcEvent value is unique", () => {
    const occurrences: Record<string, number> = Object.create(null);
    for (const value of channelValues) {
      occurrences[value] = (occurrences[value] ?? 0) + 1;
    }
    const duplicates = Object.keys(occurrences).filter(
      (value) => occurrences[value] > 1
    );

    expect(duplicates).toEqual([]);
    expect(new Set(channelValues).size).toBe(channelValues.length);
  });

  it("every channel value follows <domain>:<action>", () => {
    const malformed = channelValues.filter(
      (value) => !/^[a-z-]+:[A-Za-z.:-]+$/.test(value)
    );
    expect(malformed).toEqual([]);
  });

  it(`scopes exactly ${EXPECTED_SCOPED_COUNT} members (update this count when adding a plugin-mgmt or renderer-entry channel)`, () => {
    expect(scopedMembers).toHaveLength(EXPECTED_SCOPED_COUNT);
  });

  it("reads the real preload source", () => {
    expect(preloadSource.length).toBeGreaterThan(1000);
  });

  describe("every plugin-mgmt / renderer-entry channel is exposed by preload", () => {
    it.each(scopedMembers)("%s", (name) => {
      // \b stops PLUGIN_RENDERER_ENTRY being satisfied by
      // PLUGIN_RENDERER_ENTRY_REGISTERED.
      const reference = new RegExp(`ipcEvent\\.${name}\\b`);
      expect(
        reference.test(preloadSource),
        `${name} is declared in ipcEvent but never referenced in src/preload/index.ts — unreachable from the renderer`
      ).toBe(true);
    });
  });
});
