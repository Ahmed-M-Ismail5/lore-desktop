// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export function filterBranchesByName<T extends { name: string }>(
  branches: T[],
  query: string
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return branches;
  return branches.filter((branch) =>
    branch.name.toLowerCase().includes(needle)
  );
}
