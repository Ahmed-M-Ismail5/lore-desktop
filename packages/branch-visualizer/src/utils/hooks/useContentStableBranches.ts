// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useRef } from "react";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";

type BranchPoint = IBranchListEntry["stack"][number];

const sameFields = <T extends object>(a: T, b: T): boolean => {
  const keys = Object.keys(a) as (keyof T)[];
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        Object.is(a[key], b[key])
    )
  );
};

const sameStack = (a: BranchPoint[], b: BranchPoint[]): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((point, index) => sameFields(point, b[index])));

// Every field is compared, not only the ones the layout reads: the layout
// hands these entries on to the renderer through the graph view.
const sameBranchEntry = (a: IBranchListEntry, b: IBranchListEntry): boolean =>
  a === b ||
  (sameStack(a.stack, b.stack) &&
    sameFields({ ...a, stack: null }, { ...b, stack: null }));

export const sameBranchList = (
  a: IBranchListEntry[],
  b: IBranchListEntry[]
): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((entry, index) => sameBranchEntry(entry, b[index])));

// The branch selector rebuilds its array whenever any of its inputs changes,
// often with equal content; a new array would start a full layout rebuild.
export const useContentStableBranches = (
  branches: IBranchListEntry[]
): IBranchListEntry[] => {
  const latestRef = useRef(branches);
  if (!sameBranchList(latestRef.current, branches))
    latestRef.current = branches;
  return latestRef.current;
};
