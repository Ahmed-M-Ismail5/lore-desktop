// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export interface BranchPush {
  branch: string;
  revision: string;
  revisionNumber: number;
}

export interface BranchPushBatch {
  repositoryPath: string;
  pushes: BranchPush[];
  overflowed?: boolean;
}
