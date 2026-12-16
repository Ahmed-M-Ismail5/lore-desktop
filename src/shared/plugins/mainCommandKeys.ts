// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Kept apart from the main handlers so the renderer can check collisions
// without bundling main-process code; a main-side test keeps it in sync.
export const mainCommandKeys: readonly string[] = ["app.versions"];
