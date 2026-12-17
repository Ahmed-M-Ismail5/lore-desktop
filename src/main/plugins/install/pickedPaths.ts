// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Paths the native file picker returned to the renderer this session. The
// renderer realm is shared with plugin bundles, so the only install source
// main trusts is one it handed out itself; membership is the exact string
// returned, so the check needs no filesystem access.
export interface PickedPaths {
  record(filePath: string): void;
  has(filePath: string): boolean;
  consume(filePath: string): void;
  // Binds a fingerprint main computed in a successful preview to a picked path.
  issue(filePath: string, fingerprint: string): void;
  isIssued(filePath: string, fingerprint: string): boolean;
}

// Bounded so repeated picking cannot grow the set forever; 32 is far more
// than one session needs.
export const PICKED_PATHS_LIMIT = 32;

const ISSUED_PER_PATH_LIMIT = 8;

export function createPickedPaths(limit = PICKED_PATHS_LIMIT): PickedPaths {
  // Null-prototype: keys are user-chosen filesystem paths.
  const members: Record<string, true> = Object.create(null);
  const order: string[] = [];
  // Several fingerprints per path: a stale inspection finishing late must not
  // displace the one the newer ready row was shown with.
  const issued: Record<string, string[]> = Object.create(null);

  return {
    record(filePath) {
      // Re-picking counts as fresh for eviction; the issued fingerprint is kept
      // so the staged preview stays installable (install re-checks the bytes).
      if (members[filePath]) order.splice(order.indexOf(filePath), 1);
      members[filePath] = true;
      order.push(filePath);
      while (order.length > limit) {
        const oldest = order.shift();
        if (oldest !== undefined) {
          delete members[oldest];
          delete issued[oldest];
        }
      }
    },
    has(filePath) {
      return !!members[filePath];
    },
    consume(filePath) {
      if (!members[filePath]) return;
      delete members[filePath];
      delete issued[filePath];
      const at = order.indexOf(filePath);
      if (at >= 0) order.splice(at, 1);
    },
    issue(filePath, fingerprint) {
      if (!members[filePath]) return;
      const list = (issued[filePath] ??= []);
      if (list.includes(fingerprint)) return;
      list.push(fingerprint);
      if (list.length > ISSUED_PER_PATH_LIMIT) list.shift();
    },
    isIssued(filePath, fingerprint) {
      return !!members[filePath] && !!issued[filePath]?.includes(fingerprint);
    },
  };
}

// Session-wide instance shared by the picker handler and the installer.
export const pickedPaths = createPickedPaths();
