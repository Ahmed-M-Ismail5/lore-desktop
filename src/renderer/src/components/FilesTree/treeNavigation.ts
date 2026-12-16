// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { FilesTreeRow } from "./flattenFilesTree";

// Placeholder rows ("empty", "hidden") are text, not items.
export const isNavigableRow = (row: FilesTreeRow) =>
  row.kind === "node" || row.kind === "more";

const findNavigable = (
  rows: readonly FilesTreeRow[],
  from: number,
  step: 1 | -1
): number => {
  for (let i = from; i >= 0 && i < rows.length; i += step) {
    if (isNavigableRow(rows[i])) return i;
  }
  return -1;
};

export const nextNavigableIndex = (
  rows: readonly FilesTreeRow[],
  index: number
) => findNavigable(rows, index + 1, 1);

export const previousNavigableIndex = (
  rows: readonly FilesTreeRow[],
  index: number
) => findNavigable(rows, index - 1, -1);

export const firstNavigableIndex = (rows: readonly FilesTreeRow[]) =>
  findNavigable(rows, 0, 1);

export const lastNavigableIndex = (rows: readonly FilesTreeRow[]) =>
  findNavigable(rows, rows.length - 1, -1);

// Nearest navigable row at or above index, else the first below it; used when
// the focused row leaves the list.
export const closestNavigableIndex = (
  rows: readonly FilesTreeRow[],
  index: number
) => {
  const above = findNavigable(rows, Math.min(index, rows.length - 1), -1);
  return above >= 0 ? above : firstNavigableIndex(rows);
};

export const parentRowIndex = (
  rows: readonly FilesTreeRow[],
  index: number
) => {
  const level = rows[index].level;
  for (let i = index - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.kind === "node" && row.level < level) return i;
  }
  return -1;
};

// First item inside an open folder, past any placeholder; -1 when none.
export const firstChildRowIndex = (
  rows: readonly FilesTreeRow[],
  index: number
) => {
  const child = nextNavigableIndex(rows, index);
  return child >= 0 && rows[child].level > rows[index].level ? child : -1;
};

const parentDirectory = (relativePath: string) =>
  relativePath.slice(0, Math.max(0, relativePath.lastIndexOf("/")));

// First row of `directory` whose key is not in `previousKeys`. A page can sort
// in among rows already shown, so position alone can't identify it.
export const firstNewChildIndex = (
  rows: readonly FilesTreeRow[],
  directory: string,
  previousKeys: Readonly<Record<string, true>>
) =>
  rows.findIndex(
    (row) =>
      row.kind === "node" &&
      !(row.key in previousKeys) &&
      parentDirectory(row.node.relativePath) === directory
  );
