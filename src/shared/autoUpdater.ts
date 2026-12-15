// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export type UpdateStatusType =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "ready"
  | "error";

export interface UpdateInfo {
  version?: string;
  releaseDate?: string;
}

export interface UpdateStatus {
  status: UpdateStatusType;
  version?: string;
  releaseDate?: string;
  percent?: number;
  error?: string;
}

export interface ChangelogEntry {
  version: string;
  date: string;
  // Legacy shape (every entry through 0.15.0): a single flat list. Still read
  // and rendered as-is — only a new entry gets features/fixes below.
  items?: string[];
  features?: string[];
  fixes?: string[];
  // Hand-authored only; the generator never populates this.
  upgradeNotes?: string[];
}
