// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Kept out of awaitLoreInvoke so reducers can import it without pulling in the
// IPC layer, which many tests mock wholesale.
export const WOULD_BLOCK_ERROR_NAME = "WouldBlockError";

// noBlock refusal: another process held the repository. Matches an Error and
// a thunk's SerializedError alike.
export function isWouldBlockError(err: unknown): boolean {
  return (
    (err as { name?: unknown } | null | undefined)?.name ===
    WOULD_BLOCK_ERROR_NAME
  );
}
