// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { WindowKind } from "./types";

// Weak, so a tagged window is still collected once closed.
const kinds = new WeakMap<object, WindowKind>();

export function setWindowKind(window: object, kind: WindowKind): void {
  kinds.set(window, kind);
}

export function windowKindOf(window: object): WindowKind {
  return kinds.get(window) ?? "other";
}
