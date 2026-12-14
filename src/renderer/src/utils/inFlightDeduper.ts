// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export interface InFlightDeduper {
  // Starts `start` unless `key` is already running, in which case the running
  // promise is returned and nothing new starts.
  run: <T>(key: string, start: () => PromiseLike<T>) => PromiseLike<T>;
}

// Keys derive from user-controlled strings (branch ids, revisions), hence the
// null-prototype map.
export function createInFlightDeduper(): InFlightDeduper {
  const running: Record<string, PromiseLike<unknown>> = Object.create(null);
  return {
    run: <T>(key: string, start: () => PromiseLike<T>) => {
      if (key in running) return running[key] as PromiseLike<T>;
      const started = start();
      running[key] = started;
      const release = () => {
        if (running[key] === started) delete running[key];
      };
      started.then(release, release);
      return started;
    },
  };
}
