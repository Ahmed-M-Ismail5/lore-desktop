// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "fs";
import { join } from "path";

import { REPOSITORY_METADATA_FOLDER_NAMES } from "@shared/fs";

import type { Stats } from "fs";

const EPOCH_BYTES = 16;
const ID_BYTES = 8;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

export type RepositoryEpoch = { id: string; counter: bigint };

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

const isEpochSizedFile = (stats: Stats) =>
  stats.isFile() && stats.size === EPOCH_BYTES;

function readEpochFile(file: string): RepositoryEpoch | null {
  let fd: number | undefined;
  try {
    if (!isEpochSizedFile(lstatSync(file))) return null;
    fd = openSync(file, OPEN_FLAGS);
    if (!isEpochSizedFile(fstatSync(fd))) return null;
    const buffer = Buffer.alloc(EPOCH_BYTES + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read !== EPOCH_BYTES) return null;
    return {
      id: buffer.subarray(0, ID_BYTES).toString("hex"),
      counter: buffer.readBigUInt64LE(ID_BYTES),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readRepositoryEpoch(
  repositoryPath: string
): RepositoryEpoch | null {
  const folder = [...REPOSITORY_METADATA_FOLDER_NAMES]
    .reverse()
    .find((name) => isDirectory(join(repositoryPath, name)));
  return folder
    ? readEpochFile(join(repositoryPath, folder, "mutable", "epoch"))
    : null;
}

export const isSameEpoch = (a: RepositoryEpoch, b: RepositoryEpoch) =>
  a.id === b.id && a.counter === b.counter;
