// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Confirming closes the dialog before the diff settles; this blocks a second
// merge flow from starting in that window.
let active = false;

export function tryBeginMergeFlow(): boolean {
  if (active) return false;
  active = true;
  return true;
}

export function endMergeFlow(): void {
  active = false;
}
