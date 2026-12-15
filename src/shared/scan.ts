// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Repos over this tracked-file count skip auto-scan on load; user opts in
// via the "Scan now" banner. Count itself is cheap (tracked-tree read).
// A scan holds Lore's exclusive cross-process lock until it ends (blocking
// reads, writes, and CLI commands), so the gate is a time budget: about 5 s
// on a 4-core machine. Scan time grows with directories more than files: on
// a real game tree, ~100k files took 3.1-4.3 s on 4 cores, ~500k took
// 11-18 s and ~1M took 28 s.
export const SCAN_AUTO_THRESHOLD = 100_000;

// Separate gate for user-triggered checks (delete dialog has a 30 s timeout;
// view modal aborts when superseded or closed).
export const SCAN_CHECK_THRESHOLD = 1_000_000;

// Age at which the banner flips from "up to date" to "may be out of date".
export const SCAN_STALE_THRESHOLD_MS = 4 * 60 * 60 * 1000; // 4 hours
