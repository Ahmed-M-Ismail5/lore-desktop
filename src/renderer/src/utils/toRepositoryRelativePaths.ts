// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { toForwardSlashes } from "./toForwardSlashes";

// A root may be stored with a trailing separator; both conversions below supply
// their own "/", so trimming stops "/repo/" joining to "/repo//src/a.txt".
const normalizeRepositoryPath = (repositoryPath: string): string =>
  toForwardSlashes(repositoryPath).replace(/\/+$/, "");

// Null when the path is outside the repository, a distinction the pass-through
// contract of toRepositoryRelativePath cannot express. The "/" on the prefix
// keeps a sibling repository (/repo-other against /repo) out.
export const toRepositoryRelativePathOrNull = (
  repositoryPath: string,
  path: string
): string | null => {
  const normalizedRepository = normalizeRepositoryPath(repositoryPath);
  const normalized = toForwardSlashes(path);
  return normalized.startsWith(`${normalizedRepository}/`)
    ? normalized.slice(normalizedRepository.length + 1)
    : null;
};

// The repository root itself counts as inside: an overflow can name the root.
export const isInRepository = (repositoryPath: string, path: string): boolean =>
  toForwardSlashes(path).replace(/\/+$/, "") ===
    normalizeRepositoryPath(repositoryPath) ||
  toRepositoryRelativePathOrNull(repositoryPath, path) !== null;

// Write actions carry absolute paths, but status-file events report
// repository-relative ones, so state is keyed by them. Scoped
// repositoryStatus.paths are sent in the same form; main makes them absolute
// before the SDK sees them. Callers may already hold a relative path, so a path
// outside the repo passes through unchanged rather than being rejected.
export const toRepositoryRelativePath = (
  repositoryPath: string,
  path: string
): string =>
  toRepositoryRelativePathOrNull(repositoryPath, path) ??
  toForwardSlashes(path);

export const toRepositoryRelativePaths = (
  repositoryPath: string,
  paths: string[]
): string[] =>
  paths.map((path) => toRepositoryRelativePath(repositoryPath, path));

// Inverse of toRepositoryRelativePath: statusFiles are keyed repo-relative, SDK
// file arguments take absolute. Leading separators on the relative side are
// dropped so an already-rooted "/src/a.txt" cannot produce "/repo//src/a.txt".
export const toRepositoryFullPath = (
  repositoryPath: string,
  relativePath: string
): string =>
  `${normalizeRepositoryPath(repositoryPath)}/${toForwardSlashes(
    relativePath
  ).replace(/^\/+/, "")}`;
