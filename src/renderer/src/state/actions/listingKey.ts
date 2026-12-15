// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Relative path of a listing request ("/a/b" -> "a/b", "/" -> "").
export const listingKey = (path: string) =>
  path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
