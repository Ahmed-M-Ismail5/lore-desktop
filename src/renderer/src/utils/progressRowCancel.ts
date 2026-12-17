// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Keyed by requestId (runtime-controlled ulid).
const rowCancels: Record<string, () => void> = Object.create(null);

// For a row whose operation spans several Lore commands (a clone's retries),
// so the row's Cancel aborts the whole request instead of one commandId.
export function registerProgressRowCancel(
  requestId: string,
  cancel: () => void
): () => void {
  rowCancels[requestId] = cancel;
  return () => {
    if (rowCancels[requestId] === cancel) delete rowCancels[requestId];
  };
}

// Scans run under their requestId as Lore commandId, so loreCancel stops them.
export function cancelProgressRowRequest(requestId: string): void {
  if (Object.hasOwn(rowCancels, requestId)) {
    rowCancels[requestId]();
    return;
  }
  window.api.loreCancel(requestId);
}
