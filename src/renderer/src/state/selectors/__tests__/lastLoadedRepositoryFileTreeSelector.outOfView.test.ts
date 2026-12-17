// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "@renderer/state/slices/repositoriesSlice";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositoryFileTreeSelector } from "../lastLoadedRepositoryFileTreeSelector";

import type { RemoteTreeEntry } from "@renderer/state/actions/loreRevisionTreeListChildren";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { RootState } from "@renderer/state/store";
import type { FsNode } from "@shared/fs";

const REPO_PATH = "/repos/view-filtered";
const REVISION = "rev-local-1";

const makeStatusFile = (path: string): SliceRepository["statusFiles"][number] =>
  ({
    path,
    size: 1,
    action: LoreFileAction.MODIFY,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

// Mirrors the shape setDirectoryListings produces: a nested tree under one
// revisionLocal bucket. "weapons" is on disk — a view only excludes what Lore
// never materializes — but the decoration under test doesn't depend on that;
// it just marks whatever relativePath is in outOfViewPaths.
const makeFsNodes = (): FsNode[] =>
  [
    {
      name: "weapons",
      relativePath: "weapons",
      fullPath: `${REPO_PATH}/weapons`,
      type: "directory",
      isFetched: true,
      children: [
        {
          name: "rifle.uasset",
          relativePath: "weapons/rifle.uasset",
          fullPath: `${REPO_PATH}/weapons/rifle.uasset`,
          type: "file",
          isFetched: true,
        },
      ],
    },
    {
      name: "characters",
      relativePath: "characters",
      fullPath: `${REPO_PATH}/characters`,
      type: "directory",
      isFetched: true,
      children: [],
    },
  ] as unknown as FsNode[];

const buildState = (
  outOfViewPaths: string[],
  trackedChildren: Record<string, RemoteTreeEntry[]> = {}
): RootState => {
  const repositories = repositoriesReducer(
    repositoriesInitialState,
    loreLoadRepository.fulfilled(
      {
        id: "repo-view-filtered",
        repositoryPath: REPO_PATH,
        repositoryName: "view-filtered",
        statusRevision: {
          repository: "repo-view-filtered",
          branch: "branch-1",
          branchName: "main",
          revision: REVISION,
          revisionNumber: 1,
          revisionLocal: REVISION,
          revisionLocalNumber: 1,
        },
        statusFiles: [makeStatusFile("weapons/rifle.uasset")],
        ignoredPaths: [],
        outOfViewPaths,
        orgName: null,
        serverUrl: null,
      } as unknown as SliceRepository,
      "req",
      { path: REPO_PATH }
    )
  );

  return {
    repositories,
    filesTree: {
      list: { [REVISION]: makeFsNodes() },
      files: {},
      staleFiles: {},
      filters: { onlyModifiedFiles: false },
      isLoadingStagedFolders: false,
      trackedChildren: { [REVISION]: trackedChildren },
    },
    submitFlow: {
      conflictResolutions: {},
      blockConflictResolutions: {},
      optimisticStaging: {},
    },
  } as unknown as RootState;
};

describe("lastLoadedRepositoryFileTreeSelector out-of-view decoration", () => {
  it("marks a node matching outOfViewPaths as isOutOfView and isDirectlyOutOfView", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState(["weapons"]));

    const weapons = tree.find((n) => n.relativePath === "weapons");
    expect(weapons?.isOutOfView).toBe(true);
    expect(weapons?.isDirectlyOutOfView).toBe(true);
  });

  it("inherits isOutOfView down to descendants of an excluded dir", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState(["weapons"]));

    const weapons = tree.find((n) => n.relativePath === "weapons");
    const rifle = weapons?.children?.find(
      (n) => n.relativePath === "weapons/rifle.uasset"
    );
    expect(rifle?.isOutOfView).toBe(true);
  });

  it("leaves a node not covered by outOfViewPaths as isOutOfView: false", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState(["weapons"]));

    const characters = tree.find((n) => n.relativePath === "characters");
    expect(characters?.isOutOfView).toBe(false);
  });

  it("marks nothing as out of view when outOfViewPaths is empty", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState([]));

    expect(tree.every((n) => n.isOutOfView === false)).toBe(true);
  });

  // ref 25524: a folder created on disk after a sparse clone, inside what
  // the view excludes, is never reported itself — only the file under it
  // is. It must still dim, like a .loreignore-excluded folder.
  it("marks a folder out of view when only a child path is reported, not the folder itself", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(
      buildState(["weapons/rifle.uasset"])
    );

    const weapons = tree.find((n) => n.relativePath === "weapons");
    expect(weapons?.isOutOfView).toBe(true);
    const rifle = weapons?.children?.find(
      (n) => n.relativePath === "weapons/rifle.uasset"
    );
    expect(rifle?.isOutOfView).toBe(true);
  });

  // "weapons" is the mixed case: isOutOfView comes only from the child's
  // propagation, so isDirectlyOutOfView must stay false (see
  // FsNode.isDirectlyOutOfView in shared/fs.ts).
  it("does not mark a mixed folder (excluded only via a child) as isDirectlyOutOfView, but does mark the matching child", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(
      buildState(["weapons/rifle.uasset"])
    );

    const weapons = tree.find((n) => n.relativePath === "weapons");
    expect(weapons?.isDirectlyOutOfView).toBe(false);
    const rifle = weapons?.children?.find(
      (n) => n.relativePath === "weapons/rifle.uasset"
    );
    expect(rifle?.isDirectlyOutOfView).toBe(true);
  });

  it("leaves an unrelated sibling folder untouched when only a nephew path is reported", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(
      buildState(["weapons/rifle.uasset"])
    );

    const characters = tree.find((n) => n.relativePath === "characters");
    expect(characters?.isOutOfView).toBe(false);
  });

  // Unlike "weapons" above, this folder is deleted from disk entirely, not
  // just materialized-with-an-excluded-child.
  describe("a fully sparse-excluded top-level folder (no disk node at all)", () => {
    it("synthesizes a stub node so the toggle has a row to reveal", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(buildState(["art"]));

      const art = tree.find((n) => n.relativePath === "art");
      expect(art).toMatchObject({
        name: "art",
        type: "directory",
        isOutOfView: true,
        isDirectlyOutOfView: true,
        // Not true + [] — an open click while this is the only data
        // available must still reach onDirectoryClick (see
        // FilesTreeConnected's desiredOpenPathsRef for why).
        isFetched: false,
      });
    });

    it("leaves unrelated disk-backed nodes alone", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(buildState(["art"]));

      const weapons = tree.find((n) => n.relativePath === "weapons");
      expect(weapons?.isOutOfView).toBe(false);
    });

    it("does not duplicate a stub for a path that already has a disk node", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["weapons"])
      );

      expect(tree.filter((n) => n.relativePath === "weapons")).toHaveLength(1);
    });

    it("does not synthesize a stub for a nested missing path (scoped to top-level only)", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["weapons/materials"])
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      expect(
        weapons?.children?.find((n) => n.relativePath === "weapons/materials")
      ).toBeUndefined();
    });
  });

  // Once a tracked-children fetch has landed for a path, mergeTrackedChildren
  // takes over from the outOfViewPaths-only fallback above.
  describe("merging a fetched tracked-children list", () => {
    it("upgrades the root-level stub with the real type and a trackedNodeId", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["art"], {
          "": [{ name: "art", nodeId: 42, type: "directory", size: 0 }],
        })
      );

      const art = tree.find((n) => n.relativePath === "art");
      expect(art).toMatchObject({
        type: "directory",
        isOutOfView: true,
        isDirectlyOutOfView: true,
        trackedNodeId: 42,
        // Unlike the fallback stub, a real tracked entry can be expanded
        // further — isFetched: true + [] would short-circuit that.
        isFetched: false,
      });
    });

    // A root-level tracked entry absent from the disk list could be
    // excluded, or the disk listing (which races the tracked fetch) just
    // hasn't landed yet for an otherwise ordinary entry. Only outOfViewPaths
    // can tell the two apart at root — a folder named "Engine" that exists
    // on disk but hadn't been listed yet must not get flagged "hidden by
    // your view" just because the tracked list won that race.
    it("omits a root tracked entry outOfViewPaths doesn't name, rather than guessing it's excluded", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState([], {
          "": [{ name: "docs.txt", nodeId: 7, type: "file", size: 12 }],
        })
      );

      expect(tree.find((n) => n.relativePath === "docs.txt")).toBeUndefined();
    });

    it("still synthesizes a root tracked entry once outOfViewPaths actually names it", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["docs.txt"], {
          "": [{ name: "docs.txt", nodeId: 7, type: "file", size: 12 }],
        })
      );

      const docs = tree.find((n) => n.relativePath === "docs.txt");
      expect(docs).toMatchObject({
        type: "file",
        isOutOfView: true,
        isDirectlyOutOfView: true,
        trackedNodeId: 7,
        isFetched: true,
      });
    });

    // The actual repro: a real, in-view directory ("Engine") not yet in the
    // disk list (its own listing hadn't landed), racing against an
    // unrelated real exclusion ("art") the root tracked fetch reports in
    // the same response.
    it("does not flag a genuinely in-view root folder as hidden just because its disk listing hasn't landed yet", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["art"], {
          "": [
            { name: "art", nodeId: 42, type: "directory", size: 0 },
            { name: "Engine", nodeId: 50, type: "directory", size: 0 },
          ],
        })
      );

      expect(tree.find((n) => n.relativePath === "art")).toMatchObject({
        isDirectlyOutOfView: true,
      });
      expect(tree.find((n) => n.relativePath === "Engine")).toBeUndefined();
    });

    // Same race as the root-level repro above, one level down: a real,
    // in-view nested folder not yet in its parent's disk listing must not
    // be mistaken for excluded just because the gate used to only apply
    // at the root.
    it("does not flag a genuinely in-view nested folder as hidden just because its disk listing hasn't landed yet", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["weapons/materials"], {
          weapons: [
            { name: "materials", nodeId: 11, type: "directory", size: 0 },
            { name: "concept", nodeId: 12, type: "directory", size: 0 },
          ],
        })
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      expect(
        weapons?.children?.find((n) => n.relativePath === "weapons/materials")
      ).toMatchObject({ isDirectlyOutOfView: true });
      expect(
        weapons?.children?.find((n) => n.relativePath === "weapons/concept")
      ).toBeUndefined();
    });

    it("appends a sparse-excluded nested child under its already-materialized parent", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["weapons/materials"], {
          weapons: [
            { name: "materials", nodeId: 11, type: "directory", size: 0 },
          ],
        })
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      const materials = weapons?.children?.find(
        (n) => n.relativePath === "weapons/materials"
      );
      expect(materials).toMatchObject({
        type: "directory",
        isOutOfView: true,
        isDirectlyOutOfView: true,
        trackedNodeId: 11,
      });
      // The sibling that does exist on disk must be untouched.
      expect(weapons?.children?.map((n) => n.relativePath)).toContain(
        "weapons/rifle.uasset"
      );
    });

    it("attaches trackedNodeId to an existing disk child without marking it out of view", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState([], {
          weapons: [
            { name: "rifle.uasset", nodeId: 5, type: "file", size: 100 },
          ],
        })
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      const rifle = weapons?.children?.find(
        (n) => n.relativePath === "weapons/rifle.uasset"
      );
      expect(rifle?.trackedNodeId).toBe(5);
      expect(rifle?.isOutOfView).toBe(false);
    });

    // Previously a synthetic directory's isFetched stayed false forever, so
    // FilesTree never rendered its children once they arrived.
    it("flips a synthetic directory to isFetched once its own tracked level resolves, and renders its children", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["art"], {
          "": [{ name: "art", nodeId: 42, type: "directory", size: 0 }],
          art: [{ name: "concept.png", nodeId: 43, type: "file", size: 5 }],
        })
      );

      const art = tree.find((n) => n.relativePath === "art");
      expect(art?.isFetched).toBe(true);
      expect(art?.children).toEqual([
        expect.objectContaining({
          relativePath: "art/concept.png",
          trackedNodeId: 43,
          isOutOfView: true,
        }),
      ]);
    });

    it("recurses two sparse-excluded levels deep once each level's own listing has landed", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["art"], {
          "": [{ name: "art", nodeId: 42, type: "directory", size: 0 }],
          art: [{ name: "concept", nodeId: 43, type: "directory", size: 0 }],
          "art/concept": [
            { name: "hero.png", nodeId: 44, type: "file", size: 9 },
          ],
        })
      );

      const concept = tree
        .find((n) => n.relativePath === "art")
        ?.children?.find((n) => n.relativePath === "art/concept");
      expect(concept?.isFetched).toBe(true);
      expect(concept?.children).toEqual([
        expect.objectContaining({ relativePath: "art/concept/hero.png" }),
      ]);
    });

    it("leaves an already disk-fetched mixed directory's isFetched alone", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState([], {
          weapons: [
            { name: "materials", nodeId: 11, type: "directory", size: 0 },
          ],
        })
      );

      expect(tree.find((n) => n.relativePath === "weapons")?.isFetched).toBe(
        true
      );
    });

    it("flags a synthesized node as tracked-only, so callers can skip a disk-listing request for it", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["art"], {
          "": [{ name: "art", nodeId: 42, type: "directory", size: 0 }],
        })
      );

      expect(tree.find((n) => n.relativePath === "art")?.isTrackedOnly).toBe(
        true
      );
    });

    it("does not flag an existing disk node as tracked-only when it merely gains a trackedNodeId", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState([], {
          weapons: [
            { name: "rifle.uasset", nodeId: 5, type: "file", size: 100 },
          ],
        })
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      const rifle = weapons?.children?.find(
        (n) => n.relativePath === "weapons/rifle.uasset"
      );
      expect(weapons?.isTrackedOnly).toBeUndefined();
      expect(rifle?.isTrackedOnly).toBeUndefined();
    });

    // mergeTrackedChildren appended synthesized
    // entries without re-sorting; only the root array got sortAndDedupeNodes.
    it("sorts a sparse-excluded child into name order instead of trailing after it", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["weapons/ammo"], {
          weapons: [{ name: "ammo", nodeId: 11, type: "directory", size: 0 }],
        })
      );

      const weapons = tree.find((n) => n.relativePath === "weapons");
      // "ammo" sorts before "rifle.uasset" by name, and directories sort
      // before files — either way it must not land after rifle.uasset.
      expect(weapons?.children?.map((n) => n.name)).toEqual([
        "ammo",
        "rifle.uasset",
      ]);
    });

    it("does not merge tracked children into the changes/conflicts (forceOnlyModified) variant", () => {
      const state = buildState(["art"], {
        "": [{ name: "art", nodeId: 42, type: "directory", size: 0 }],
      });

      const tree = lastLoadedRepositoryFileTreeSelector(state, true);

      expect(tree.find((n) => n.relativePath === "art")).toBeUndefined();
    });

    // Null-prototype guard: a folder named like an Object.prototype member
    // must not be misread as already-cached before it's actually fetched.
    it("treats a path named like an inherited Object.prototype member as a real, uncached entry", () => {
      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["toString"], {
          "": [{ name: "toString", nodeId: 7, type: "directory", size: 0 }],
          toString: [{ name: "inner.txt", nodeId: 8, type: "file", size: 1 }],
        })
      );

      const node = tree.find((n) => n.relativePath === "toString");
      expect(node?.trackedNodeId).toBe(7);
      expect(node?.isFetched).toBe(true);
      expect(node?.children).toEqual([
        expect.objectContaining({ relativePath: "toString/inner.txt" }),
      ]);
    });

    // A member whose inherited value isn't array-like (unlike toString's
    // function, which happens to have a numeric .length) hits a different
    // failure mode on a plain object: `for...of` on the inherited
    // Object constructor throws "is not iterable" outright, rather than
    // silently misreading the entry as already cached.
    it("treats a path named like Object.prototype's constructor as a real, uncached entry", () => {
      expect(() =>
        lastLoadedRepositoryFileTreeSelector(
          buildState(["constructor"], {
            "": [
              { name: "constructor", nodeId: 7, type: "directory", size: 0 },
            ],
            constructor: [
              { name: "inner.txt", nodeId: 8, type: "file", size: 1 },
            ],
          })
        )
      ).not.toThrow();

      const tree = lastLoadedRepositoryFileTreeSelector(
        buildState(["constructor"], {
          "": [{ name: "constructor", nodeId: 7, type: "directory", size: 0 }],
          constructor: [
            { name: "inner.txt", nodeId: 8, type: "file", size: 1 },
          ],
        })
      );
      const node = tree.find((n) => n.relativePath === "constructor");
      expect(node?.trackedNodeId).toBe(7);
      expect(node?.isFetched).toBe(true);
      expect(node?.children).toEqual([
        expect.objectContaining({ relativePath: "constructor/inner.txt" }),
      ]);
    });
  });
});
