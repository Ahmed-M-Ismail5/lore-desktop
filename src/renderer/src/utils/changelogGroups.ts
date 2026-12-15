// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ChangelogEntry } from "@shared/autoUpdater";

export interface ChangelogGroupData {
  heading?: string;
  items: string[];
}

// The Desktop version is the bundled SDK version with its patch digit
// multiplied by 100, so a main release's patch is a multiple of 100
// (0.8.200, 0.15.0) while an interim patch-only release isn't (0.8.201).
// Anchored to the end: a nightly build's version (e.g. 0.15.0-nightly.3245)
// has a stable-looking prefix but must never count as a main bump.
export function isMainVersionBump(version: string): boolean {
  const match = version.match(/^\d+\.\d+\.(\d+)$/);
  return match !== null && Number(match[1]) % 100 === 0;
}

// A new-shape entry (features/fixes) renders as two headed groups; a legacy
// entry (items only) renders as one unheaded group. upgradeNotes leads, but
// only on a main version bump — dropped on an interim patch, even if authored.
export function changelogGroups(
  entry: ChangelogEntry | undefined,
  headings: { features: string; fixes: string; upgradeNotes: string }
): ChangelogGroupData[] {
  if (!entry) return [];
  const groups: ChangelogGroupData[] = [];

  if (
    entry.upgradeNotes &&
    entry.upgradeNotes.length > 0 &&
    isMainVersionBump(entry.version)
  ) {
    groups.push({ heading: headings.upgradeNotes, items: entry.upgradeNotes });
  }

  if (entry.features || entry.fixes) {
    groups.push({ heading: headings.features, items: entry.features ?? [] });
    groups.push({ heading: headings.fixes, items: entry.fixes ?? [] });
  } else {
    groups.push({ items: entry.items ?? [] });
  }

  return groups.filter((group) => group.items.length > 0);
}
