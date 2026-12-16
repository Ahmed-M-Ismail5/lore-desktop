// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { admitRepository } from "./fs/repositoryRegistry";
import { checkRepositoryRoot, isRepositoryRoot } from "./utils/repositoryRoot";

type OpenSource = "menu-open" | "second-instance" | "cli";
type IsRepository = (repoPath: string) => Promise<boolean>;

// Only a path main would load: the same shared marker-or-SDK check
// setRepositoryPathAndInitFS uses (repositoryRoot.ts). Checked here because
// opening may hand the path to another instance, so this one never learns
// whether it loaded. Not awaited: registration must not delay opening.
async function admitIfRepository(
  rawPath: string,
  source: OpenSource,
  isRepository: IsRepository
): Promise<void> {
  if (rawPath && (await isRepositoryRoot(rawPath, isRepository))) {
    admitRepository(rawPath, source);
  }
}

// The routes into handleOpenRepo, split by whether the path came from the user
// through something main controls. Open Recent does not register: its list is
// filled by LOAD_REPOSITORY, which the renderer drives.
export function createRepositoryOpenHandlers(
  openRepository: (rawPath: string) => void | Promise<void>,
  isRepository: IsRepository,
  onNotRepository: (rawPath: string) => void = () => {},
  onInconclusive: (rawPath: string) => void = () => {},
  enqueue: (task: () => Promise<void>) => Promise<void> = (task) => task()
) {
  // The user just picked this folder, so a non-repository gets feedback
  // instead of a blank window. An inconclusive check is reported here and not
  // forwarded: the open path would probe again (up to another timeout) and
  // may fail silently.
  // The queue slot is taken when the picker returns, so the SDK check cannot
  // let a later open overtake this one.
  const validateAndOpen = (rawPath: string) =>
    enqueue(async () => {
      await validateAndOpenNow(rawPath);
    });
  const validateAndOpenNow = async (rawPath: string) => {
    if (!rawPath) {
      await openRepository(rawPath);
      return;
    }
    const outcome = await checkRepositoryRoot(rawPath, isRepository);
    if (outcome === "not-repository") {
      onNotRepository(rawPath);
      return;
    }
    if (outcome === "inconclusive") {
      onInconclusive(rawPath);
      return;
    }
    admitRepository(rawPath, "menu-open");
    await openRepository(rawPath);
  };
  const admitAndOpen = (source: OpenSource) => (rawPath: string) => {
    void admitIfRepository(rawPath, source, isRepository);
    void enqueue(async () => {
      await openRepository(rawPath);
    });
  };
  return {
    openFromMenuDialog: (rawPath: string) => validateAndOpen(rawPath),
    openFromSecondInstance: admitAndOpen("second-instance"),
    openRecent: (rawPath: string) => {
      void enqueue(async () => {
        await openRepository(rawPath);
      });
    },
  };
}

// A spawned instance gets its path from the instance that spawned it, which
// already admitted it if it was entitled to (Open Recent spawns one too).
export function admitCommandLineRepository(
  rawPath: string,
  isSpawnedInstance: boolean,
  isRepository: IsRepository
): void {
  if (!isSpawnedInstance) void admitIfRepository(rawPath, "cli", isRepository);
}
