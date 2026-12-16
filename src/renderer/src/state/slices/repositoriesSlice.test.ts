// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreRepositoryInstanceVfs } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { sliceTester } from "@renderer/utils/sliceTester";

import reducer, {
  addIgnoredPaths,
  initialState,
  setOutOfViewPaths,
  setRepoLastUpdated,
  setRepositoriesMissing,
  setRepositoryFileCount,
  setRepositoryScanState,
  setRepositoryVfsType,
  addUnscannedChanges,
  updateRevisionLocal,
} from "./repositoriesSlice";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { loreResolveCurrentUser } from "../actions/loreResolveCurrentUser";
import { reconcileAppliedRepositoryView } from "../actions/reconcileAppliedRepositoryView";

import type { SliceRepository } from "./repositoriesSlice";

const REPO_PATH = "/path/to/repo-1";
const REPO_KEY = hashRepositoryPath(REPO_PATH);

describe("repositoriesSlice", () => {
  const test = sliceTester(reducer);

  it("keys list by hashed repositoryPath and sets lastLoadedRepositoryHash when loading a repository", () => {
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
    });

    test(initialState, action, {
      ...initialState,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  describe("setOutOfViewPaths", () => {
    it("seeds outOfViewPaths on an existing repo entry, keyed by repositoryPath", () => {
      const existingRepo = {
        id: "repo-1",
        repositoryPath: REPO_PATH,
        statusRevision: { branch: "main" },
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: [],
      } as SliceRepository;

      const stateWithRepo = {
        ...initialState,
        list: { [REPO_KEY]: existingRepo },
        lastLoadedRepositoryHash: REPO_KEY,
      };

      test(
        stateWithRepo,
        setOutOfViewPaths({
          repositoryPath: REPO_PATH,
          outOfViewPaths: ["Content", "assets", "docs"],
        }),
        {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...existingRepo,
              outOfViewPaths: ["Content", "assets", "docs"],
            },
          },
        }
      );
    });

    it("is a no-op when there is no entry for the given repositoryPath", () => {
      test(
        initialState,
        setOutOfViewPaths({
          repositoryPath: REPO_PATH,
          outOfViewPaths: ["Content"],
        }),
        initialState
      );
    });

    it("keeps the outOfViewPaths array identity when the recomputed set is unchanged", () => {
      const existingRepo = {
        id: "repo-1",
        repositoryPath: REPO_PATH,
        statusRevision: { branch: "main" },
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: ["Content", "assets"],
      } as SliceRepository;
      const first = {
        ...initialState,
        list: { [REPO_KEY]: existingRepo },
      };

      // Different array, same paths in a different order.
      const second = reducer(
        first,
        setOutOfViewPaths({
          repositoryPath: REPO_PATH,
          outOfViewPaths: ["assets", "Content"],
        })
      );

      expect(second.list[REPO_KEY]?.outOfViewPaths).toBe(
        existingRepo.outOfViewPaths
      );
    });

    it("gives outOfViewPaths a new identity when the set actually changes", () => {
      const existingRepo = {
        id: "repo-1",
        repositoryPath: REPO_PATH,
        statusRevision: { branch: "main" },
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: ["Content"],
      } as SliceRepository;
      const first = {
        ...initialState,
        list: { [REPO_KEY]: existingRepo },
      };

      const second = reducer(
        first,
        setOutOfViewPaths({
          repositoryPath: REPO_PATH,
          outOfViewPaths: ["Content", "docs"],
        })
      );

      expect(second.list[REPO_KEY]?.outOfViewPaths).not.toBe(
        existingRepo.outOfViewPaths
      );
      expect(second.list[REPO_KEY]?.outOfViewPaths).toEqual([
        "Content",
        "docs",
      ]);
    });
  });

  describe("setRepositoriesMissing", () => {
    const repoAt = (path: string, extra: Partial<SliceRepository> = {}) =>
      ({
        id: "repo-1",
        repositoryPath: path,
        statusRevision: { branch: "main" },
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: [],
        ...extra,
      }) as SliceRepository;

    it("flags missing entries and unflags found ones by list key", () => {
      const otherPath = "/path/to/repo-2";
      const otherKey = hashRepositoryPath(otherPath);
      const stateWithRepos = {
        ...initialState,
        list: {
          [REPO_KEY]: repoAt(REPO_PATH),
          [otherKey]: repoAt(otherPath, { isMissing: true }),
        },
      };

      const next = reducer(
        stateWithRepos,
        setRepositoriesMissing({
          missingKeys: [REPO_KEY],
          foundKeys: [otherKey],
        })
      );

      expect(next.list[REPO_KEY]?.isMissing).toBe(true);
      expect(next.list[otherKey]?.isMissing).toBeUndefined();
      // Found entries drop the key entirely, matching a fresh load's shape.
      expect(Object.keys(next.list[otherKey] ?? {}).includes("isMissing")).toBe(
        false
      );
    });

    it("keeps the entry in the list when flagged missing", () => {
      const stateWithRepo = {
        ...initialState,
        list: { [REPO_KEY]: repoAt(REPO_PATH) },
      };

      const next = reducer(
        stateWithRepo,
        setRepositoriesMissing({ missingKeys: [REPO_KEY], foundKeys: [] })
      );

      expect(next.list[REPO_KEY]).toBeDefined();
      expect(next.list[REPO_KEY]?.repositoryPath).toBe(REPO_PATH);
    });

    it("is a no-op for keys without an entry", () => {
      test(
        initialState,
        setRepositoriesMissing({ missingKeys: ["ghost"], foundKeys: ["gone"] }),
        initialState
      );
    });
  });

  it("clears the missing flag when a load of the same path succeeds", () => {
    const missingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
      isMissing: true,
    } as SliceRepository;
    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: missingRepo },
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const next = reducer(
      stateWithRepo,
      loreLoadRepository.fulfilled(payload, "req-1", { path: REPO_PATH })
    );

    expect(next.list[REPO_KEY]?.isMissing).toBeUndefined();
  });

  it("preserves a persisted fileCount across loreLoadRepository.fulfilled when the payload omits it", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      fileCount: 1_500_000,
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
    });

    test(stateWithRepo, action, {
      ...initialState,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: 1_500_000,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  it("preserves prior ignoredPaths on an incremental (checkDirty) loreLoadRepository.fulfilled and does not replace with the partial payload", () => {
    const priorIgnored = ["node_modules", "dist"];
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: priorIgnored,
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    // A checkDirty read only walks the dirty subset, so its payload carries a
    // partial (here empty) ignoredPaths. The reducer must keep the prior set.
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true, checkDirty: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: priorIgnored,
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  it("unions newly reported ignoredPaths into the prior set on an incremental (checkDirty) loreLoadRepository.fulfilled", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["node_modules"],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    // Adding "dist" to .loreignore makes the dirty walk report it as newly
    // ignored; the prior entries (not re-walked) must survive.
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["dist"],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true, checkDirty: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: ["node_modules", "dist"],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  it("drops prior ignoredPaths disproven by status events on an incremental (checkDirty) loreLoadRepository.fulfilled", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["node_modules", "dist"],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    // Removing "dist" from .loreignore resurfaces its files as dirty; a path
    // with a status event cannot be ignored, so "dist" must be dropped.
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [{ path: "dist/bundle.js" }],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true, checkDirty: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: ["node_modules"],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  // No status event fires for a path that merely changes FILTER_EXCLUDE
  // reason, so the sibling category's own report is what has to disprove it
  // out of its old category - otherwise it ends up in both.
  it("moves a path from ignoredPaths to outOfViewPaths on an incremental read when its FILTER_EXCLUDE reason changes to view", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["weapons", "node_modules"],
      outOfViewPaths: [],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    // "weapons" is now reported with reason: view instead of reason: ignore.
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: ["weapons"],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true, checkDirty: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: ["node_modules"],
          outOfViewPaths: ["weapons"],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  it("moves a path from outOfViewPaths to ignoredPaths on an incremental read when its FILTER_EXCLUDE reason changes to ignore", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: ["weapons", "characters"],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    // "weapons" is now reported with reason: ignore instead of reason: view.
    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["weapons"],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true, checkDirty: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: ["weapons"],
          outOfViewPaths: ["characters"],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  it("preserves prior ignoredPaths on an incremental plain-status refresh (statusArgs without checkDirty)", () => {
    const priorIgnored = ["node_modules", "dist"];
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: priorIgnored,
      outOfViewPaths: ["Engine"],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      statusArgs: { staged: true },
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: priorIgnored,
          outOfViewPaths: ["Engine"],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  it("replaces ignoredPaths from the payload on a full (non-checkDirty) loreLoadRepository.fulfilled", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["stale-ignored"],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: ["node_modules", "dist"],
      outOfViewPaths: [],
    } as SliceRepository;

    // No statusArgs => full authoritative walk => payload wins.
    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
    });

    test(stateWithRepo, action, {
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: ["node_modules", "dist"],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      repositoryLoadError: null,
      currentUserOrgName: null,
      repoLastUpdated: {},
    });
  });

  // A load must never infer ownership: a local-only repo left behind by a
  // different Lore identity is indistinguishable from one this user made, so
  // guessing here would persist a wrong owner the Personal filter can't undo.
  // Ownership is stamped only at creation (loreRepositoryCreateAndLoad).
  it("leaves creatorUsername unresolved for a first-seen local-only repo even when the current user is known", () => {
    const stateWithCurrentUser = {
      ...initialState,
      currentUserOrgName: "alice",
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
      isLocalOnly: true,
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      localOnly: true,
    });

    test(stateWithCurrentUser, action, {
      ...stateWithCurrentUser,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  it("refreshes currentUserOrgName when a load reports a different identity", () => {
    const stateWithCurrentUser = {
      ...initialState,
      currentUserOrgName: "alice",
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
      currentUserOrgName: "bob",
    } as SliceRepository & { currentUserOrgName: string };

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
    });

    test(stateWithCurrentUser, action, {
      ...stateWithCurrentUser,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: undefined,
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
      currentUserOrgName: "bob",
    });
  });

  it("does not overwrite a local-only repo's already-known creatorUsername on reload", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      isLocalOnly: true,
      creatorUsername: "bob",
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      currentUserOrgName: "alice",
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
      isLocalOnly: true,
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
      localOnly: true,
    });

    test(stateWithRepo, action, {
      ...stateWithRepo,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: undefined,
          creatorUsername: "bob",
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  const makeStatusFile = (
    overrides: Record<string, unknown> = {}
  ): SliceRepository["statusFiles"][number] =>
    ({
      path: "src/index.ts",
      size: 10,
      action: 2,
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
      ...overrides,
    }) as unknown as SliceRepository["statusFiles"][number];

  const makeStatusRevision = (
    overrides: Record<string, unknown> = {}
  ): SliceRepository["statusRevision"] =>
    ({
      repository: "repo-1",
      branch: "branch-1",
      branchName: "main",
      revision: "rev-a",
      revisionNumber: 12,
      revisionLocal: "rev-a",
      revisionLocalNumber: 12,
      ...overrides,
    }) as unknown as SliceRepository["statusRevision"];

  // Structurally identical but referentially distinct per call — what a
  // repeat status read produces.
  const makePayload = (
    overrides: Partial<SliceRepository> = {}
  ): SliceRepository =>
    ({
      id: "repo-1",
      repositoryPath: REPO_PATH,
      repositoryName: "repo-1",
      statusRevision: makeStatusRevision(),
      statusFiles: [makeStatusFile()],
      ignoredPaths: ["node_modules"],
      outOfViewPaths: [],
      orgName: null,
      serverUrl: null,
      ...overrides,
    }) as SliceRepository;

  const load = (payload: SliceRepository) =>
    loreLoadRepository.fulfilled(payload, "req-1", { path: REPO_PATH });

  describe("activeViewRules", () => {
    const loadWith = (
      payload: SliceRepository,
      arg: { activate?: boolean } = {}
    ) =>
      loreLoadRepository.fulfilled(payload, "req-1", {
        path: REPO_PATH,
        ...arg,
      });

    it("stores the rules an activating load read", () => {
      const state = reducer(
        initialState,
        loadWith(makePayload({ activeViewRules: ["/Audio"] }))
      );

      expect(state.list[REPO_KEY]?.activeViewRules).toEqual(["/Audio"]);
    });

    it("keeps the stored rules when a load didn't read them", () => {
      const loaded = reducer(
        initialState,
        loadWith(makePayload({ activeViewRules: ["/Audio"] }))
      );
      const refreshed = reducer(
        loaded,
        loadWith(makePayload({ activeViewRules: undefined }), {
          activate: false,
        })
      );

      expect(refreshed.list[REPO_KEY]?.activeViewRules).toBe(
        loaded.list[REPO_KEY]?.activeViewRules
      );
    });

    it("clears the stored rules when a load found no view file", () => {
      const loaded = reducer(
        initialState,
        loadWith(makePayload({ activeViewRules: ["/Audio"] }))
      );
      const refreshed = reducer(
        loaded,
        loadWith(makePayload({ activeViewRules: null }))
      );

      expect(refreshed.list[REPO_KEY]?.activeViewRules).toBeNull();
    });

    it("keeps the entry's identity when a reload reads the same rules", () => {
      const loaded = reducer(
        initialState,
        loadWith(makePayload({ activeViewRules: ["**", "!/Code"] }))
      );
      const refreshed = reducer(
        loaded,
        loadWith(makePayload({ activeViewRules: ["**", "!/Code"] }))
      );

      expect(refreshed.list[REPO_KEY]).toBe(loaded.list[REPO_KEY]);
    });

    it("replaces the rules when only their order changed", () => {
      const loaded = reducer(
        initialState,
        loadWith(makePayload({ activeViewRules: ["/Art", "!/Art/UI"] }))
      );
      const refreshed = reducer(
        loaded,
        loadWith(makePayload({ activeViewRules: ["!/Art/UI", "/Art"] }))
      );

      expect(refreshed.list[REPO_KEY]?.activeViewRules).toEqual([
        "!/Art/UI",
        "/Art",
      ]);
    });
  });

  // Same "undefined means not re-read" rule as activeViewRules.
  describe("isVirtualized", () => {
    const loadWith = (
      payload: SliceRepository,
      arg: { activate?: boolean } = {}
    ) =>
      loreLoadRepository.fulfilled(payload, "req-1", {
        path: REPO_PATH,
        ...arg,
      });

    it("stores what an activating load read", () => {
      const state = reducer(
        initialState,
        loadWith(makePayload({ isVirtualized: true }))
      );

      expect(state.list[REPO_KEY]?.isVirtualized).toBe(true);
    });

    it("keeps the stored value when a load didn't read it", () => {
      const loaded = reducer(
        initialState,
        loadWith(makePayload({ isVirtualized: true }))
      );
      const refreshed = reducer(
        loaded,
        loadWith(makePayload({ isVirtualized: undefined }), {
          activate: false,
        })
      );

      expect(refreshed.list[REPO_KEY]?.isVirtualized).toBe(true);
    });

    it("doesn't carry isVirtualized over when switching to a different (non-virtual) repository", () => {
      const virtualRepoKey = REPO_KEY;
      const otherRepoPath = "/path/to/repo-2";
      const otherRepoKey = hashRepositoryPath(otherRepoPath);

      const virtualLoaded = reducer(
        initialState,
        loadWith(makePayload({ isVirtualized: true }))
      );
      const switched = reducer(
        virtualLoaded,
        loreLoadRepository.fulfilled(
          makePayload({
            id: "repo-2",
            repositoryPath: otherRepoPath,
            isVirtualized: false,
          }),
          "req-2",
          { path: otherRepoPath }
        )
      );

      expect(switched.list[otherRepoKey]?.isVirtualized).toBe(false);
      // The original repo's own entry is untouched by the switch.
      expect(switched.list[virtualRepoKey]?.isVirtualized).toBe(true);
    });
  });

  describe("identity preservation", () => {
    it("leaves the whole state untouched when a status read returns identical data", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(first, load(makePayload()));

      expect(second).toBe(first);
      expect(second.list[REPO_KEY]).toBe(first.list[REPO_KEY]);
      expect(second.list[REPO_KEY]?.statusFiles).toBe(
        first.list[REPO_KEY]?.statusFiles
      );
      expect(second.list[REPO_KEY]?.statusRevision).toBe(
        first.list[REPO_KEY]?.statusRevision
      );
      expect(second.list[REPO_KEY]?.ignoredPaths).toBe(
        first.list[REPO_KEY]?.ignoredPaths
      );
    });

    it("treats an entry carrying scanScopePath: undefined as unchanged", () => {
      // The scan reducers create the key with an undefined value; a freshly
      // built entry omits it. Absent and undefined must compare equal.
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      try {
        const loaded = reducer(initialState, load(makePayload()));
        const scanning = reducer(
          loaded,
          loreRepositoryScan.pending("req-scan", {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
          })
        );
        const scanned = reducer(
          scanning,
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [makeStatusFile()],
              ignoredPaths: ["node_modules"],
              outOfViewPaths: [],
            },
            "req-scan",
            { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
          )
        );
        expect(
          Object.keys(scanned.list[REPO_KEY] ?? {}).includes("scanScopePath")
        ).toBe(true);

        const refreshed = reducer(scanned, load(makePayload()));

        expect(refreshed.list[REPO_KEY]).toBe(scanned.list[REPO_KEY]);
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("replaces the entry when two different lists share a serialized form", () => {
      // Guards the compare against separator forgery: a path may contain any
      // character, so it must not be flattened into a delimited string. The
      // crafted path is derived from a real record so the forged form is exact.
      const serialize = (path: string) =>
        Object.entries(makeStatusFile({ path }))
          .map(([key, value]) => `${key}=${value}`)
          .sort()
          .join(",");
      const [head, tail] = serialize("PLACEHOLDER").split("path=PLACEHOLDER");
      const craft = (first: string, second: string) =>
        `${first}${tail}\n${head}path=${second}`;
      const first = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: craft("a", "b") }),
              makeStatusFile({ path: "c" }),
            ],
          })
        )
      );
      const second = reducer(
        first,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "a" }),
              makeStatusFile({ path: craft("b", "c") }),
            ],
          })
        )
      );

      expect(second.list[REPO_KEY]?.statusFiles).not.toBe(
        first.list[REPO_KEY]?.statusFiles
      );
      expect(second.list[REPO_KEY]?.statusFiles[0]?.path).toBe("a");
    });

    it("keeps an optimistically added ignore path across an incremental read", () => {
      // addIgnoredPaths greys the file immediately without a rescan, so the next
      // read must not drop the path back out from under it.
      const loaded = reducer(initialState, load(makePayload()));
      const optimistic = reducer(
        loaded,
        addIgnoredPaths({ repositoryPath: REPO_PATH, paths: ["docs"] })
      );
      expect(optimistic.list[REPO_KEY]?.ignoredPaths).toContain("docs");

      const refreshed = reducer(
        optimistic,
        loreLoadRepository.fulfilled(makePayload(), "req-2", {
          path: REPO_PATH,
          statusArgs: { staged: true, checkDirty: true },
        })
      );

      expect(refreshed.list[REPO_KEY]?.ignoredPaths).toContain("docs");
    });

    it("leaves the whole state untouched on a repeated incremental (checkDirty) read", () => {
      // The watcher and refresh middlewares all send checkDirty, so this is the
      // read that actually repeats while idle. It routes through
      // mergeIncrementalIgnoredPaths before reaching preserveReference.
      const incremental = (payload: SliceRepository) =>
        loreLoadRepository.fulfilled(payload, "req-1", {
          path: REPO_PATH,
          statusArgs: { staged: true, checkDirty: true },
        });

      const first = reducer(initialState, incremental(makePayload()));
      const second = reducer(first, incremental(makePayload()));

      expect(second).toBe(first);
    });

    it("keeps statusFiles and statusRevision identities even when ignoredPaths legitimately changes", () => {
      // Full and checkDirty reads report different ignore sets by design, so
      // per-field preservation is what keeps the tree from rebuilding.
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(makePayload({ ignoredPaths: ["node_modules", "out", "dist"] }))
      );

      expect(second.list[REPO_KEY]?.statusFiles).toBe(
        first.list[REPO_KEY]?.statusFiles
      );
      expect(second.list[REPO_KEY]?.statusRevision).toBe(
        first.list[REPO_KEY]?.statusRevision
      );
      expect(second.list[REPO_KEY]?.ignoredPaths).toEqual([
        "node_modules",
        "out",
        "dist",
      ]);
    });

    it("keeps the statusFiles identity when only a scalar field changes", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(makePayload({ repositoryName: "renamed" }))
      );

      expect(second.list[REPO_KEY]?.repositoryName).toBe("renamed");
      expect(second.list[REPO_KEY]?.statusFiles).toBe(
        first.list[REPO_KEY]?.statusFiles
      );
    });

    it("treats a reordered status list with identical contents as unchanged", () => {
      const a = makeStatusFile({ path: "src/a.ts" });
      const b = makeStatusFile({ path: "src/b.ts" });
      const first = reducer(
        initialState,
        load(makePayload({ statusFiles: [a, b] }))
      );
      const second = reducer(
        first,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "src/b.ts" }),
              makeStatusFile({ path: "src/a.ts" }),
            ],
          })
        )
      );

      expect(second).toBe(first);
    });

    it("treats reordered ignoredPaths as unchanged", () => {
      const first = reducer(
        initialState,
        load(makePayload({ ignoredPaths: ["node_modules", "dist"] }))
      );
      const second = reducer(
        first,
        load(makePayload({ ignoredPaths: ["dist", "node_modules"] }))
      );

      expect(second).toBe(first);
    });

    it("still replaces when a duplicated path changes only one of its entries", () => {
      // A path can appear twice (conflict entry plus untracked), so occurrences
      // must be counted, not just membership.
      const conflict = makeStatusFile({ path: "src/dup.ts", flagConflict: 1 });
      const untracked = makeStatusFile({ path: "src/dup.ts", flagConflict: 0 });
      const first = reducer(
        initialState,
        load(makePayload({ statusFiles: [conflict, untracked] }))
      );
      const second = reducer(
        first,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "src/dup.ts", flagConflict: 1 }),
              makeStatusFile({ path: "src/dup.ts", flagConflict: 1 }),
            ],
          })
        )
      );

      expect(second.list[REPO_KEY]).not.toBe(first.list[REPO_KEY]);
      expect(
        second.list[REPO_KEY]?.statusFiles.every((f) => f.flagConflict)
      ).toBe(true);
    });

    it("replaces the entry when a status file flag changes", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(makePayload({ statusFiles: [makeStatusFile({ flagStaged: 1 })] }))
      );

      expect(second.list[REPO_KEY]).not.toBe(first.list[REPO_KEY]);
      expect(second.list[REPO_KEY]?.statusFiles[0]?.flagStaged).toBe(1);
    });

    it("replaces the entry when a file is added to the status list", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile(),
              makeStatusFile({ path: "src/added.ts" }),
            ],
          })
        )
      );

      expect(second.list[REPO_KEY]?.statusFiles).toHaveLength(2);
    });

    it("replaces the entry when the revision advances", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(
          makePayload({
            statusRevision: makeStatusRevision({
              revision: "rev-b",
              revisionNumber: 13,
            }),
          })
        )
      );

      expect(second.list[REPO_KEY]?.statusRevision.revision).toBe("rev-b");
    });

    it("replaces the entry when ignoredPaths change on a full walk", () => {
      const first = reducer(initialState, load(makePayload()));
      const second = reducer(
        first,
        load(makePayload({ ignoredPaths: ["node_modules", "dist"] }))
      );

      expect(second.list[REPO_KEY]?.ignoredPaths).toEqual([
        "node_modules",
        "dist",
      ]);
    });

    it("keeps statusFiles and ignoredPaths identities when a full scan reports identical data", () => {
      const loaded = reducer(initialState, load(makePayload()));
      const previous = loaded.list[REPO_KEY];

      const scanning = reducer(
        loaded,
        loreRepositoryScan.pending("req-2", {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
        })
      );
      const scanned = reducer(
        scanning,
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles: [makeStatusFile()],
            ignoredPaths: ["node_modules"],
            outOfViewPaths: [],
          },
          "req-2",
          { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
        )
      );

      // lastScannedAt advances, so the entry is a new object; the arrays
      // feeding the file-tree selector must not be.
      expect(scanned.list[REPO_KEY]?.statusFiles).toBe(previous?.statusFiles);
      expect(scanned.list[REPO_KEY]?.ignoredPaths).toBe(previous?.ignoredPaths);
      expect(scanned.list[REPO_KEY]?.scanState).toBe("scanned");
    });

    it("keeps statusFiles identity when a folder-scoped scan re-reports the same in-scope files", () => {
      const inScope = makeStatusFile({ path: "src/index.ts" });
      const loaded = reducer(
        initialState,
        load(makePayload({ statusFiles: [inScope] }))
      );
      const previous = loaded.list[REPO_KEY];

      const scanning = reducer(
        loaded,
        loreRepositoryScan.pending("req-2", {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderRelativePath: "src",
        })
      );
      const scanned = reducer(
        scanning,
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            folderRelativePath: "src",
            statusFiles: [makeStatusFile({ path: "src/index.ts" })],
            ignoredPaths: [],
            outOfViewPaths: [],
          },
          "req-2",
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            folderRelativePath: "src",
          }
        )
      );

      expect(scanned.list[REPO_KEY]?.statusFiles).toBe(previous?.statusFiles);
    });

    it("still points lastLoadedRepositoryHash at a repository whose entry is unchanged", () => {
      const otherPath = "/path/to/repo-2";
      const otherKey = hashRepositoryPath(otherPath);
      const loadedFirst = reducer(initialState, load(makePayload()));
      const switchedAway = reducer(
        loadedFirst,
        loreLoadRepository.fulfilled(
          makePayload({
            id: "repo-2",
            repositoryPath: otherPath,
            repositoryName: "repo-2",
          }),
          "req-2",
          { path: otherPath }
        )
      );
      expect(switchedAway.lastLoadedRepositoryHash).toBe(otherKey);

      const switchedBack = reducer(switchedAway, load(makePayload()));

      expect(switchedBack.lastLoadedRepositoryHash).toBe(REPO_KEY);
      expect(switchedBack.list[REPO_KEY]).toBe(loadedFirst.list[REPO_KEY]);
    });
  });

  describe("path-scoped reads", () => {
    // The post-write refresh scopes the read to the paths the write touched, so
    // the payload covers those paths only.
    const loadScoped = (payload: SliceRepository, paths: string[]) =>
      loreLoadRepository.fulfilled(payload, "req-scoped", {
        path: REPO_PATH,
        statusArgs: { staged: true, checkDirty: true, paths },
      });

    const seedTwoFiles = () =>
      reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "a.txt" }),
              makeStatusFile({ path: "b.txt" }),
            ],
          })
        )
      );

    it("keeps out-of-scope statusFiles when the read is scoped to one path", () => {
      const seeded = seedTwoFiles();

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [makeStatusFile({ path: "a.txt", flagStaged: 1 })],
          }),
          ["a.txt"]
        )
      );

      const files = scoped.list[REPO_KEY]?.statusFiles ?? [];
      expect(files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
      expect(files.find((f) => f.path === "a.txt")?.flagStaged).toBe(1);
      // b.txt was never re-read, so it must carry its previous entry verbatim.
      expect(files.find((f) => f.path === "b.txt")).toBe(
        seeded.list[REPO_KEY]?.statusFiles.find((f) => f.path === "b.txt")
      );
    });

    it("drops an in-scope file the scoped read no longer reports", () => {
      const seeded = seedTwoFiles();

      // a.txt came clean, so the SDK reports nothing for it. Filtering by the
      // REQUESTED paths is what removes it; filtering by the reported ones
      // would leave it behind forever.
      const scoped = reducer(
        seeded,
        loadScoped(makePayload({ statusFiles: [] }), ["a.txt"])
      );

      expect(scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path)).toEqual([
        "b.txt",
      ]);
    });

    it("replaces the whole subtree when the scope is a folder", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "src/a.txt" }),
              makeStatusFile({ path: "src/nested/b.txt" }),
              makeStatusFile({ path: "src-other/c.txt" }),
              makeStatusFile({ path: "top.txt" }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [makeStatusFile({ path: "src/a.txt", flagStaged: 1 })],
          }),
          ["src"]
        )
      );

      // src/nested/b.txt is under the scope and unreported, so it goes.
      // src-other/c.txt shares the name prefix but is NOT under src/, so it stays.
      expect(
        scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path).sort()
      ).toEqual(["src-other/c.txt", "src/a.txt", "top.txt"]);
    });

    it("scopes correctly for paths with spaces, unicode and deep nesting", () => {
      const AWKWARD =
        "src/mes dossiers/\u00e9t\u00e9 \u2014 v2/caf\u00e9 file.txt";
      const NEIGHBOUR = "src/mes dossiers/autre.txt";
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: AWKWARD }),
              makeStatusFile({ path: NEIGHBOUR }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [makeStatusFile({ path: AWKWARD, flagStaged: 1 })],
          }),
          [AWKWARD]
        )
      );

      const files = scoped.list[REPO_KEY]?.statusFiles ?? [];
      expect(files.map((f) => f.path).sort()).toEqual(
        [AWKWARD, NEIGHBOUR].sort()
      );
      expect(files.find((f) => f.path === AWKWARD)?.flagStaged).toBe(1);
    });

    // A scope path is a prefix match, so a sibling whose name merely starts
    // with it must survive.
    it("does not drop a sibling whose name extends the scope path", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "src/app.ts" }),
              makeStatusFile({ path: "src/app.test.ts" }),
              makeStatusFile({ path: "src/app/deep.ts" }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(makePayload({ statusFiles: [] }), ["src/app.ts"])
      );

      expect(
        scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path).sort()
      ).toEqual(["src/app.test.ts", "src/app/deep.ts"]);
    });

    // A move is one event: `path` is the destination, `fromPath` the source.
    // Scoping to the destination leaves the source out of scope, so only the
    // report itself can retire the source's previous entry.
    it("drops the source entry of a move reported from outside the scope", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "old/name.txt" }),
              makeStatusFile({ path: "untouched.txt" }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [
              makeStatusFile({
                path: "new/name.txt",
                fromPath: "old/name.txt",
                // LoreFileAction.MOVE
                action: 3,
              }),
            ],
          }),
          ["new/name.txt"]
        )
      );

      expect(
        scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path).sort()
      ).toEqual(["new/name.txt", "untouched.txt"]);
    });

    it("does not duplicate a reported path that lies outside the requested scope", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [makeStatusFile({ path: "out/of/scope.txt" })],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "out/of/scope.txt", flagStaged: 1 }),
            ],
          }),
          ["in/scope.txt"]
        )
      );

      const files = scoped.list[REPO_KEY]?.statusFiles ?? [];
      expect(files.map((f) => f.path)).toEqual(["out/of/scope.txt"]);
      expect(files[0]?.flagStaged).toBe(1);
    });

    // COPY carries fromPath too, but the source survives the operation and
    // keeps its own status. Retiring it would erase an out-of-scope entry that
    // nothing is going to re-report.
    it("keeps the source entry of a copy reported from outside the scope", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [makeStatusFile({ path: "src/original.txt" })],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [
              makeStatusFile({
                path: "copies/original.txt",
                fromPath: "src/original.txt",
                // LoreFileAction.COPY
                action: 4,
              }),
            ],
          }),
          ["copies/original.txt"]
        )
      );

      expect(
        scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path).sort()
      ).toEqual(["copies/original.txt", "src/original.txt"]);
    });

    it("keeps an unrelated file whose fromPath is empty", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "a.txt" }),
              makeStatusFile({ path: "b.txt" }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({
            statusFiles: [makeStatusFile({ path: "a.txt", fromPath: "" })],
          }),
          ["a.txt"]
        )
      );

      expect(
        scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path).sort()
      ).toEqual(["a.txt", "b.txt"]);
    });

    it("treats a scope path with a trailing slash the same as without", () => {
      const seeded = reducer(
        initialState,
        load(
          makePayload({
            statusFiles: [
              makeStatusFile({ path: "src/a.txt" }),
              makeStatusFile({ path: "other/b.txt" }),
            ],
          })
        )
      );

      const scoped = reducer(
        seeded,
        loadScoped(makePayload({ statusFiles: [] }), ["src/"])
      );

      expect(scoped.list[REPO_KEY]?.statusFiles.map((f) => f.path)).toEqual([
        "other/b.txt",
      ]);
    });

    it("keeps the statusFiles identity when a scoped read re-reports identical data", () => {
      const seeded = seedTwoFiles();

      const scoped = reducer(
        seeded,
        loadScoped(
          makePayload({ statusFiles: [makeStatusFile({ path: "a.txt" })] }),
          ["a.txt"]
        )
      );

      expect(scoped.list[REPO_KEY]?.statusFiles).toBe(
        seeded.list[REPO_KEY]?.statusFiles
      );
      expect(scoped.list[REPO_KEY]).toBe(seeded.list[REPO_KEY]);
    });
  });

  it("carries scanState 'scanned' across loreLoadRepository.fulfilled when a persisted lastScannedAt exists, even if previous scanState was not 'scanned'", () => {
    const SCANNED_AT = 1_700_000_000_000;
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      fileCount: 1_500_000,
      // App was last closed in a non-"scanned" in-memory state, but a full
      // scan completed in an earlier session (lastScannedAt persisted).
      scanState: undefined,
      lastScannedAt: SCANNED_AT,
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: existingRepo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const payload = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as SliceRepository;

    const action = loreLoadRepository.fulfilled(payload, "req-1", {
      path: "my-repo-path",
    });

    test(stateWithRepo, action, {
      ...initialState,
      list: {
        [REPO_KEY]: {
          ...payload,
          isFavorite: undefined,
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: 1_500_000,
          lastScannedAt: SCANNED_AT,
          scanState: "scanned",
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  it("updates revisionLocal when updateRevisionLocal action is dispatched", () => {
    const existingRepo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main", revisionLocal: "old-hash-123" },
      statusFiles: [],
      ignoredPaths: [],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: {
        [REPO_KEY]: existingRepo,
      },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const action = updateRevisionLocal({
      commandId: "cmd-1",
      revision: "new-hash-456",
      metadata: { repositoryId: "repo-1" },
    });

    test(stateWithRepo, action, {
      ...initialState,
      list: {
        [REPO_KEY]: {
          ...existingRepo,
          statusRevision: {
            ...existingRepo.statusRevision,
            revisionLocal: "new-hash-456",
          },
        },
      },
      lastLoadedRepositoryHash: REPO_KEY,
    });
  });

  it("does nothing when updateRevisionLocal is called with non-existent repository", () => {
    const action = updateRevisionLocal({
      commandId: "cmd-1",
      revision: "new-hash-456",
      metadata: { repositoryId: "non-existent" },
    });

    test(initialState, action, initialState);
  });

  describe("scanState", () => {
    const repo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: repo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    it("sets scanState via setRepositoryScanState", () => {
      test(
        stateWithRepo,
        setRepositoryScanState({
          repositoryPath: REPO_PATH,
          scanState: "unscanned",
        }),
        {
          ...stateWithRepo,
          list: { [REPO_KEY]: { ...repo, scanState: "unscanned" } },
        }
      );
    });

    it("sets vfsType via setRepositoryVfsType", () => {
      test(
        stateWithRepo,
        setRepositoryVfsType({
          repositoryPath: REPO_PATH,
          vfsType: LoreRepositoryInstanceVfs.FUSE,
        }),
        {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: { ...repo, vfsType: LoreRepositoryInstanceVfs.FUSE },
          },
        }
      );
    });

    it("ignores setRepositoryVfsType for a repository not in the list", () => {
      test(
        stateWithRepo,
        setRepositoryVfsType({
          repositoryPath: "/another/repository",
          vfsType: LoreRepositoryInstanceVfs.FUSE,
        }),
        stateWithRepo
      );
    });

    describe("unscanned watcher changes", () => {
      const content = {
        folderPath: `${REPO_PATH}/Content`,
        folderRelativePath: "Content",
      };
      const scannedRepo = {
        ...repo,
        outOfViewPaths: [],
        lastScannedAt: 1_700_000_000_000,
        scanState: "scanned" as const,
      };
      const withChanges = {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...scannedRepo, unscannedChanges: content } },
      };
      const scanFulfilled = (folderRelativePath?: string) =>
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
            folderRelativePath,
          },
          "req-1",
          { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
        );
      const scanningWithChanges = {
        ...withChanges,
        list: {
          [REPO_KEY]: { ...withChanges.list[REPO_KEY], scanCommandId: "req-1" },
        },
      };

      it("keeps them across a status read of a scanned repository", () => {
        const load = loreLoadRepository.fulfilled(
          { ...repo, outOfViewPaths: [] },
          "req-load",
          { path: REPO_PATH, statusArgs: { staged: true, checkDirty: true } }
        );

        test(withChanges, load, withChanges);
      });

      it("widens to the folder holding both bursts", () => {
        test(
          withChanges,
          addUnscannedChanges({
            repositoryPath: REPO_PATH,
            folderPath: `${REPO_PATH}/Docs`,
            folderRelativePath: "Docs",
          }),
          {
            ...withChanges,
            list: {
              [REPO_KEY]: {
                ...scannedRepo,
                unscannedChanges: {
                  folderPath: REPO_PATH,
                  folderRelativePath: "",
                },
              },
            },
          }
        );
      });

      it("clears them once a scan covers the folder", () => {
        const cleared = reducer(scanningWithChanges, scanFulfilled("Content"));
        expect(cleared.list[REPO_KEY]?.unscannedChanges).toBeUndefined();
      });

      it("keeps them after a scan of a folder inside them", () => {
        const kept = reducer(
          scanningWithChanges,
          scanFulfilled("Content/Maps")
        );
        expect(kept.list[REPO_KEY]?.unscannedChanges).toEqual(content);
      });

      it("clears them on a full scan", () => {
        const cleared = reducer(scanningWithChanges, scanFulfilled());
        expect(cleared.list[REPO_KEY]?.unscannedChanges).toBeUndefined();
      });

      it("tracks remaining paths after a partial root-overflow scan and clears when remaining paths complete", () => {
        const rootOverflow = {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...repo,
              outOfViewPaths: [],
              scanState: "unscanned" as const,
              unscannedChanges: {
                folderPath: REPO_PATH,
                folderRelativePath: "",
              },
            },
          },
        };
        const firstArg = {
          reason: "user-folder" as const,
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderPath: `${REPO_PATH}/Content`,
          folderRelativePath: "Content",
          remainingFolderRelativePaths: ["Source", "Tools"],
        };
        const firstPending = reducer(
          rootOverflow,
          loreRepositoryScan.pending("req-partial-1", firstArg)
        );
        const firstSettled = reducer(
          firstPending,
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [],
              ignoredPaths: [],
              outOfViewPaths: [],
              folderRelativePath: "Content",
              remainingFolderRelativePaths: ["Source", "Tools"],
            },
            "req-partial-1",
            firstArg
          )
        );

        expect(firstSettled.list[REPO_KEY]?.scanState).toBe("unscanned");
        expect(firstSettled.list[REPO_KEY]?.lastScannedAt).toBeUndefined();
        expect(firstSettled.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
          remainingPaths: ["Source", "Tools"],
        });

        const secondArg = {
          reason: "user-folder" as const,
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderPath: `${REPO_PATH}/Source`,
          folderRelativePath: "Source",
        };
        const secondPending = reducer(
          firstSettled,
          loreRepositoryScan.pending("req-partial-2", secondArg)
        );
        const secondSettled = reducer(
          secondPending,
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [],
              ignoredPaths: [],
              outOfViewPaths: [],
              folderRelativePath: "Source",
            },
            "req-partial-2",
            secondArg
          )
        );

        expect(secondSettled.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
          remainingPaths: ["Tools"],
        });
        expect(secondSettled.list[REPO_KEY]?.scanState).toBe("unscanned");

        const thirdArg = {
          reason: "user-folder" as const,
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderPath: `${REPO_PATH}/Tools`,
          folderRelativePath: "Tools",
        };
        const thirdPending = reducer(
          secondSettled,
          loreRepositoryScan.pending("req-partial-3", thirdArg)
        );
        const thirdSettled = reducer(
          thirdPending,
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [],
              ignoredPaths: [],
              outOfViewPaths: [],
              folderRelativePath: "Tools",
            },
            "req-partial-3",
            thirdArg
          )
        );

        expect(thirdSettled.list[REPO_KEY]?.unscannedChanges).toBeUndefined();
        expect(thirdSettled.list[REPO_KEY]?.scanState).toBe("scanned");
        expect(thirdSettled.list[REPO_KEY]?.lastScannedAt).toEqual(
          expect.any(Number)
        );
      });
    });

    it("sets scanState to counting via setRepositoryScanState", () => {
      test(
        stateWithRepo,
        setRepositoryScanState({
          repositoryPath: REPO_PATH,
          scanState: "counting",
        }),
        {
          ...stateWithRepo,
          list: { [REPO_KEY]: { ...repo, scanState: "counting" } },
        }
      );
    });

    it("persists fileCount via setRepositoryFileCount", () => {
      test(
        stateWithRepo,
        setRepositoryFileCount({
          repositoryPath: REPO_PATH,
          fileCount: 42,
        }),
        {
          ...stateWithRepo,
          list: { [REPO_KEY]: { ...repo, fileCount: 42 } },
        }
      );
    });

    it("does nothing when setRepositoryFileCount targets a non-existent repository", () => {
      test(
        stateWithRepo,
        setRepositoryFileCount({
          repositoryPath: "/path/to/other-repo",
          fileCount: 99,
        }),
        stateWithRepo
      );
    });

    it("sets scanState to scanning on loreRepositoryScan.pending", () => {
      const NOW = 1_700_000_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
      try {
        const action = loreRepositoryScan.pending("req-1", {
          reason: "user",
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
        });

        test(stateWithRepo, action, {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...repo,
              scanState: "scanning",
              scanCommandId: "req-1",
              scanStartedAt: NOW,
              scanInterruptedBySwitch: undefined,
              scanScopePath: undefined,
            },
          },
        });
      } finally {
        dateSpy.mockRestore();
      }
    });

    // Stop reads this id from the store, so it survives a banner remount and
    // works for scans dispatched from anywhere — a component-local ref can't.
    it("clears scanCommandId when its own scan settles", () => {
      const scanning = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "scanning" as const,
            scanCommandId: "req-1",
          },
        },
      };
      const action = loreRepositoryScan.rejected(
        new Error("Aborted"),
        "req-1",
        { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
      );

      const next = reducer(scanning, action);

      expect(next.list[REPO_KEY]?.scanCommandId).toBeUndefined();
    });

    // Scans aren't deduped, so a slow one settling late must not touch the
    // newer scan's state at all: no clearing its cancel handle and no
    // resetting scanState while it is still running.
    it("ignores an older scan's rejection while a newer scan is running", () => {
      const scanning = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "scanning" as const,
            scanCommandId: "req-2",
          },
        },
      };
      const action = loreRepositoryScan.rejected(
        new Error("Aborted"),
        "req-1",
        { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
      );

      test(scanning, action, scanning);
    });

    // Loads settle freely during long scans (watcher refresh, post-stage/
    // commit refresh). The rebuilt entry must keep the in-flight scan's
    // fields: dropping scanCommandId would break Stop and make the scan's
    // own fulfilled fail the ownership guard, discarding its results.
    it("carries an in-flight scan across loreLoadRepository.fulfilled", () => {
      const scanning = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "scanning" as const,
            scanCommandId: "req-1",
          },
        },
      };
      const loadAction = loreLoadRepository.fulfilled(
        {
          id: "repo-1",
          repositoryPath: REPO_PATH,
          statusRevision: { branch: "main" },
          statusFiles: [],
          ignoredPaths: [],
        } as SliceRepository,
        "req-load",
        { path: REPO_PATH }
      );

      const loaded = reducer(scanning, loadAction);

      expect(loaded.list[REPO_KEY]?.scanCommandId).toBe("req-1");
      expect(loaded.list[REPO_KEY]?.scanState).toBe("scanning");

      // The scan's own fulfilled must still pass the ownership guard and land.
      const statusFiles = [{ path: "a.txt" }] as SliceRepository["statusFiles"];
      const scanned = reducer(
        loaded,
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles,
            ignoredPaths: [],
            outOfViewPaths: [],
          },
          "req-1",
          { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
        )
      );

      expect(scanned.list[REPO_KEY]?.scanState).toBe("scanned");
      expect(scanned.list[REPO_KEY]?.statusFiles).toEqual(statusFiles);
      expect(scanned.list[REPO_KEY]?.scanCommandId).toBeUndefined();
    });

    // Same ownership rule for success: a stale scan's results must not
    // overwrite the newer scan's files or mark the repo scanned early.
    it("ignores an older scan's results while a newer scan is running", () => {
      const scanning = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "scanning" as const,
            scanCommandId: "req-2",
          },
        },
      };
      const action = loreRepositoryScan.fulfilled(
        {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          statusFiles: [
            { path: "stale.txt" },
          ] as SliceRepository["statusFiles"],
          ignoredPaths: ["stale-ignored"],
          outOfViewPaths: [],
        },
        "req-1",
        { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
      );

      test(scanning, action, scanning);
    });

    it("sets scanState to scanned and stores statusFiles and ignoredPaths on loreRepositoryScan.fulfilled", () => {
      const statusFiles = [{ path: "a.txt" }] as SliceRepository["statusFiles"];
      const ignoredPaths = ["node_modules", "dist"];
      const NOW = 1_700_000_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
      try {
        const scanningState = {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...repo,
              scanState: "scanning" as const,
              scanCommandId: "req-1",
            },
          },
        };
        const action = loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles,
            ignoredPaths,
            outOfViewPaths: [],
          },
          "req-1",
          { repositoryPath: REPO_PATH, repositoryId: "repo-1" }
        );

        test(scanningState, action, {
          ...scanningState,
          list: {
            [REPO_KEY]: {
              ...repo,
              statusFiles,
              ignoredPaths,
              outOfViewPaths: [],
              scanState: "scanned",
              scanScopePath: undefined,
              lastScannedAt: NOW,
            },
          },
        });
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("merges scoped statusFiles and ignoredPaths and does not update lastScannedAt on folder-scoped loreRepositoryScan.fulfilled", () => {
      const existingStatusFiles = [
        { path: "src/keep.txt" },
        { path: "src/components/old.txt" },
        { path: "other/untouched.txt" },
      ] as SliceRepository["statusFiles"];
      const existingIgnoredPaths = [
        "src/components/dist",
        "src/keep-ignored",
        "other/node_modules",
      ];
      const PRIOR_SCAN = 1_600_000_000_000;
      const stateWithPriorScan = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            statusFiles: existingStatusFiles,
            ignoredPaths: existingIgnoredPaths,
            scanState: "scanning-folder" as const,
            scanScopePath: "src/components",
            scanCommandId: "req-1",
            lastScannedAt: PRIOR_SCAN,
          },
        },
      };

      const scopedStatusFiles = [
        { path: "src/components/new.txt" },
      ] as SliceRepository["statusFiles"];
      const scopedIgnoredPaths = ["src/components/new-ignored"];
      const action = loreRepositoryScan.fulfilled(
        {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          statusFiles: scopedStatusFiles,
          ignoredPaths: scopedIgnoredPaths,
          outOfViewPaths: [],
          folderRelativePath: "src/components",
        },
        "req-1",
        {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderPath: `${REPO_PATH}/src/components`,
          folderRelativePath: "src/components",
        }
      );

      test(stateWithPriorScan, action, {
        ...stateWithPriorScan,
        list: {
          [REPO_KEY]: {
            ...repo,
            statusFiles: [
              { path: "src/keep.txt" },
              { path: "other/untouched.txt" },
              { path: "src/components/new.txt" },
            ] as SliceRepository["statusFiles"],
            ignoredPaths: [
              "src/keep-ignored",
              "other/node_modules",
              "src/components/new-ignored",
            ],
            outOfViewPaths: [],
            scanState: "scanned",
            scanScopePath: undefined,
            lastScannedAt: PRIOR_SCAN,
          },
        },
      });
    });

    it("merges multi-folder scoped scans, marks user scans covering every top-level folder scanned, and records the duration under the scan scope", () => {
      const START = 1_700_000_000_000;
      const END = START + 25_000;
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(START);
      try {
        const seeded = {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...repo,
              statusFiles: [
                { path: "a/old.txt" },
                { path: "c/keep.txt" },
              ] as SliceRepository["statusFiles"],
              ignoredPaths: ["a/dist", "c/ignored"],
              outOfViewPaths: ["b/excluded", "c/excluded"],
            },
          },
        };
        const pending = reducer(
          seeded,
          loreRepositoryScan.pending("req-multi", {
            reason: "user",
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            folderPaths: [`${REPO_PATH}/a`, `${REPO_PATH}/b`],
            folderRelativePaths: ["a", "b"],
            remainingFolderRelativePaths: [],
          })
        );
        expect(pending.list[REPO_KEY]?.scanState).toBe("scanning-folder");
        expect(pending.list[REPO_KEY]?.scanScopePath).toBeUndefined();
        expect(pending.list[REPO_KEY]?.scanStartedAt).toBe(START);

        dateSpy.mockReturnValue(END);
        const fulfilled = reducer(
          pending,
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [
                { path: "a/new.txt" },
                { path: "b/new.txt" },
              ] as SliceRepository["statusFiles"],
              ignoredPaths: ["b/build"],
              outOfViewPaths: [],
              folderRelativePaths: ["a", "b"],
              remainingFolderRelativePaths: [],
            },
            "req-multi",
            {
              reason: "user",
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              folderPaths: [`${REPO_PATH}/a`, `${REPO_PATH}/b`],
              folderRelativePaths: ["a", "b"],
              remainingFolderRelativePaths: [],
            }
          )
        );

        expect(fulfilled.list[REPO_KEY]?.scanState).toBe("scanned");
        expect(fulfilled.list[REPO_KEY]?.lastScannedAt).toBe(END);
        expect(fulfilled.list[REPO_KEY]?.lastScanDurationMs).toBeUndefined();
        expect(fulfilled.list[REPO_KEY]?.lastFolderScanDuration).toEqual({
          scopeKey: JSON.stringify(["a", "b"]),
          durationMs: 25_000,
        });
        expect(fulfilled.list[REPO_KEY]?.scanStartedAt).toBeUndefined();
        expect(
          fulfilled.list[REPO_KEY]?.statusFiles.map((f) => f.path)
        ).toEqual(["c/keep.txt", "a/new.txt", "b/new.txt"]);
        expect(fulfilled.list[REPO_KEY]?.ignoredPaths).toEqual([
          "c/ignored",
          "b/build",
        ]);
        expect(fulfilled.list[REPO_KEY]?.outOfViewPaths).toEqual([
          "c/excluded",
        ]);
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("keeps a never-scanned repository unscanned after a scoped user scan and tracks the remaining top-level folders", () => {
      const neverScanned = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            outOfViewPaths: [],
            scanState: "unscanned" as const,
          },
        },
      };
      const arg = {
        reason: "user" as const,
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
        folderPath: `${REPO_PATH}/Content`,
        folderRelativePath: "Content",
        remainingFolderRelativePaths: ["Config", "Source"],
      };
      const settled = reducer(
        reducer(neverScanned, loreRepositoryScan.pending("req-user", arg)),
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
            folderRelativePath: "Content",
            remainingFolderRelativePaths: ["Config", "Source"],
          },
          "req-user",
          arg
        )
      );

      expect(settled.list[REPO_KEY]?.scanState).toBe("unscanned");
      expect(settled.list[REPO_KEY]?.lastScannedAt).toBeUndefined();
      expect(settled.list[REPO_KEY]?.unscannedChanges).toEqual({
        folderPath: REPO_PATH,
        folderRelativePath: "",
        remainingPaths: ["Config", "Source"],
      });
    });

    it("keeps a repository unscanned when a top-level folder appeared after the partial scan and no completed scan covered it", () => {
      const partial = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            outOfViewPaths: [],
            scanState: "unscanned" as const,
            unscannedChanges: {
              folderPath: REPO_PATH,
              folderRelativePath: "",
              remainingPaths: ["Source"],
            },
            scanCoveredPaths: ["Content"],
          },
        },
      };
      const scanFolder = (
        state: typeof partial,
        requestId: string,
        folder: string
      ) => {
        const arg = {
          reason: "user-folder" as const,
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          folderPath: `${REPO_PATH}/${folder}`,
          folderRelativePath: folder,
          remainingFolderRelativePaths: [],
        };
        return reducer(
          reducer(state, loreRepositoryScan.pending(requestId, arg)),
          loreRepositoryScan.fulfilled(
            {
              repositoryPath: REPO_PATH,
              repositoryId: "repo-1",
              statusFiles: [],
              ignoredPaths: [],
              outOfViewPaths: [],
              folderRelativePath: folder,
              remainingFolderRelativePaths: [],
              topLevelRelativePaths: ["Content", "Source", "Tools"],
            },
            requestId,
            arg
          )
        );
      };

      const afterSource = scanFolder(partial, "req-source", "Source");
      expect(afterSource.list[REPO_KEY]?.scanState).toBe("unscanned");
      expect(afterSource.list[REPO_KEY]?.lastScannedAt).toBeUndefined();
      expect(afterSource.list[REPO_KEY]?.unscannedChanges).toEqual({
        folderPath: REPO_PATH,
        folderRelativePath: "",
        remainingPaths: ["Tools"],
      });
      expect(afterSource.list[REPO_KEY]?.scanCoveredPaths).toEqual([
        "Content",
        "Source",
      ]);

      const afterTools = scanFolder(afterSource, "req-tools", "Tools");
      expect(afterTools.list[REPO_KEY]?.scanState).toBe("scanned");
      expect(afterTools.list[REPO_KEY]?.lastScannedAt).toEqual(
        expect.any(Number)
      );
      expect(afterTools.list[REPO_KEY]?.unscannedChanges).toBeUndefined();
      expect(afterTools.list[REPO_KEY]?.scanCoveredPaths).toBeUndefined();
    });

    it("uncovers a covered folder when unscanned changes land in it", () => {
      const partial = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            unscannedChanges: {
              folderPath: REPO_PATH,
              folderRelativePath: "",
              remainingPaths: ["Source"],
            },
            scanCoveredPaths: ["Content", "Config"],
          },
        },
      };
      const next = reducer(
        partial,
        addUnscannedChanges({
          repositoryPath: REPO_PATH,
          folderPath: `${REPO_PATH}/Content/Maps`,
          folderRelativePath: "Content/Maps",
        })
      );
      expect(next.list[REPO_KEY]?.scanCoveredPaths).toEqual(["Config"]);
      expect(next.list[REPO_KEY]?.unscannedChanges?.remainingPaths).toEqual([
        "Source",
        "Content/Maps",
      ]);
    });

    it("keeps lastScannedAt on a scanned repository after a scoped user scan that leaves folders unscanned", () => {
      const scannedAt = 1_700_000_000_000;
      const scanned = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            outOfViewPaths: [],
            scanState: "scanned" as const,
            lastScannedAt: scannedAt,
          },
        },
      };
      const arg = {
        reason: "user" as const,
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
        folderPath: `${REPO_PATH}/Content`,
        folderRelativePath: "Content",
        remainingFolderRelativePaths: ["Source"],
      };
      const settled = reducer(
        reducer(scanned, loreRepositoryScan.pending("req-user", arg)),
        loreRepositoryScan.fulfilled(
          {
            repositoryPath: REPO_PATH,
            repositoryId: "repo-1",
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
            folderRelativePath: "Content",
          },
          "req-user",
          arg
        )
      );

      expect(settled.list[REPO_KEY]?.scanState).toBe("scanned");
      expect(settled.list[REPO_KEY]?.lastScannedAt).toBe(scannedAt);
      expect(settled.list[REPO_KEY]?.unscannedChanges).toEqual({
        folderPath: REPO_PATH,
        folderRelativePath: "",
        remainingPaths: ["Source"],
      });
    });

    it("estimates a full scan only from full scans and a scoped scan only from the same scope", () => {
      const START = 1_700_000_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(START);
      const fullArg = {
        reason: "user" as const,
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
      };
      const folderArg = {
        ...fullArg,
        folderPath: `${REPO_PATH}/Content`,
        folderRelativePath: "Content",
        remainingFolderRelativePaths: ["Source"],
      };
      const result = (arg: typeof fullArg | typeof folderArg) => ({
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: [],
        ...("folderRelativePath" in arg
          ? { folderRelativePath: arg.folderRelativePath }
          : {}),
      });
      const runScan = (
        state: typeof stateWithRepo,
        requestId: string,
        arg: typeof fullArg | typeof folderArg,
        durationMs: number
      ) => {
        dateSpy.mockReturnValue(START);
        const pending = reducer(
          state,
          loreRepositoryScan.pending(requestId, arg)
        );
        dateSpy.mockReturnValue(START + durationMs);
        return reducer(
          pending,
          loreRepositoryScan.fulfilled(result(arg), requestId, arg)
        );
      };
      try {
        const afterFull = runScan(stateWithRepo, "req-full", fullArg, 600_000);
        const afterFolder = runScan(afterFull, "req-folder", folderArg, 5_000);

        expect(afterFolder.list[REPO_KEY]?.lastScanDurationMs).toBe(600_000);

        const nextFull = reducer(
          afterFolder,
          loreRepositoryScan.pending("req-full-2", fullArg)
        );
        expect(nextFull.list[REPO_KEY]?.scanEstimatedDurationMs).toBe(600_000);

        const sameFolder = reducer(
          afterFolder,
          loreRepositoryScan.pending("req-folder-2", folderArg)
        );
        expect(sameFolder.list[REPO_KEY]?.scanEstimatedDurationMs).toBe(5_000);

        const otherFolder = reducer(
          afterFolder,
          loreRepositoryScan.pending("req-folder-3", {
            ...fullArg,
            folderPath: `${REPO_PATH}/Source`,
            folderRelativePath: "Source",
          })
        );
        expect(
          otherFolder.list[REPO_KEY]?.scanEstimatedDurationMs
        ).toBeUndefined();

        const neverFull = runScan(
          stateWithRepo,
          "req-folder-4",
          folderArg,
          5_000
        );
        expect(
          reducer(neverFull, loreRepositoryScan.pending("req-full-3", fullArg))
            .list[REPO_KEY]?.scanEstimatedDurationMs
        ).toBeUndefined();
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("optimistically appends a new path via addIgnoredPaths", () => {
      const stateWithIgnores = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: { ...repo, ignoredPaths: ["node_modules"] },
        },
      };

      test(
        stateWithIgnores,
        addIgnoredPaths({ repositoryPath: REPO_PATH, paths: ["src/assets"] }),
        {
          ...stateWithIgnores,
          list: {
            [REPO_KEY]: {
              ...repo,
              ignoredPaths: ["node_modules", "src/assets"],
            },
          },
        }
      );
    });

    it("does not duplicate an already-ignored path via addIgnoredPaths", () => {
      const stateWithIgnores = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: { ...repo, ignoredPaths: ["node_modules"] },
        },
      };

      test(
        stateWithIgnores,
        addIgnoredPaths({
          repositoryPath: REPO_PATH,
          paths: ["node_modules"],
        }),
        stateWithIgnores
      );
    });

    it("does nothing when addIgnoredPaths targets a non-existent repository", () => {
      test(
        stateWithRepo,
        addIgnoredPaths({
          repositoryPath: "/path/to/other-repo",
          paths: ["src/assets"],
        }),
        stateWithRepo
      );
    });

    it("stores a resolved Last Updated timestamp with the revision it belongs to", () => {
      test(
        stateWithRepo,
        setRepoLastUpdated({
          entryKey: REPO_KEY,
          timestamp: 1_700_000_000_000,
          revision: "abc123",
        }),
        {
          ...stateWithRepo,
          repoLastUpdated: {
            [REPO_KEY]: { timestamp: 1_700_000_000_000, revision: "abc123" },
          },
        }
      );
    });

    it("stores a null Last Updated timestamp for a repo with no head", () => {
      test(
        stateWithRepo,
        setRepoLastUpdated({
          entryKey: REPO_KEY,
          timestamp: null,
          revision: "",
        }),
        {
          ...stateWithRepo,
          repoLastUpdated: { [REPO_KEY]: { timestamp: null, revision: "" } },
        }
      );
    });

    describe("scan cancelled by a branch switch", () => {
      const scanning = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            lastScannedAt: 1_700_000_000_000,
            scanState: "scanning" as const,
            scanCommandId: "req-1",
          },
        },
      };
      const switchPending = loreBranchSwitch.pending("req-sw", {
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
        branch: "other",
      });
      const scanRejected = loreRepositoryScan.rejected(
        new Error("Aborted"),
        "req-1",
        {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          reason: "user",
        }
      );

      it("reports unscanned changes when a switch cancels the scan", () => {
        const next = reducer(reducer(scanning, switchPending), scanRejected);

        expect(next.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
        expect(next.list[REPO_KEY]?.scanInterruptedBySwitch).toBeUndefined();
      });

      const folderScanRejected = (folder: string, rel: string) =>
        loreRepositoryScan.rejected(new Error("Aborted"), "req-1", {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          reason: "user",
          folderPath: folder,
          folderRelativePath: rel,
        });
      const scanningWith = (unscanned: {
        folderPath: string;
        folderRelativePath: string;
      }) => ({
        ...scanning,
        list: {
          [REPO_KEY]: {
            ...scanning.list[REPO_KEY],
            unscannedChanges: unscanned,
          },
        },
      });

      it("merges with pending unscanned changes in a disjoint folder", () => {
        const state = scanningWith({
          folderPath: `${REPO_PATH}/a`,
          folderRelativePath: "a",
        });
        const next = reducer(
          reducer(state, switchPending),
          folderScanRejected(`${REPO_PATH}/b`, "b")
        );

        expect(next.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
      });

      it("keeps a pending root scope when a folder scan is interrupted", () => {
        const state = scanningWith({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
        const next = reducer(
          reducer(state, switchPending),
          folderScanRejected(`${REPO_PATH}/b`, "b")
        );

        expect(next.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
      });

      it("falls back to repo-root unscanned changes and restores scanState when a multi-folder scan is interrupted with existing pending work", () => {
        const priorScanAt = 1_700_000_000_000;
        const multiArg = {
          repositoryPath: REPO_PATH,
          repositoryId: "repo-1",
          reason: "user-folder" as const,
          folderPaths: [`${REPO_PATH}/Content`, `${REPO_PATH}/Source`],
          folderRelativePaths: ["Content", "Source"],
        };
        const seeded = {
          ...stateWithRepo,
          list: {
            [REPO_KEY]: {
              ...repo,
              lastScannedAt: priorScanAt,
              scanState: "scanned" as const,
              unscannedChanges: {
                folderPath: `${REPO_PATH}/Docs`,
                folderRelativePath: "Docs",
              },
            },
          },
        };
        const pending = reducer(
          seeded,
          loreRepositoryScan.pending("req-multi-sw", multiArg)
        );
        expect(pending.list[REPO_KEY]?.scanState).toBe("scanning-folder");

        const switched = reducer(pending, switchPending);
        const rejected = reducer(
          switched,
          loreRepositoryScan.rejected(
            new Error("Aborted"),
            "req-multi-sw",
            multiArg
          )
        );

        expect(rejected.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
        expect(rejected.list[REPO_KEY]?.scanState).toBe("scanned");
        expect(rejected.list[REPO_KEY]?.scanCommandId).toBeUndefined();
        expect(
          rejected.list[REPO_KEY]?.scanInterruptedBySwitch
        ).toBeUndefined();
      });

      it("keeps the interruption across a repository reload", () => {
        const reloaded = reducer(
          reducer(scanning, switchPending),
          loreLoadRepository.fulfilled(
            {
              id: "repo-1",
              repositoryPath: REPO_PATH,
              statusRevision: { branch: "main" },
              statusFiles: [],
              ignoredPaths: [],
              outOfViewPaths: [],
            } as SliceRepository,
            "req-2",
            { path: REPO_PATH }
          )
        );
        const next = reducer(reloaded, scanRejected);

        expect(next.list[REPO_KEY]?.unscannedChanges).toEqual({
          folderPath: REPO_PATH,
          folderRelativePath: "",
        });
        expect(next.list[REPO_KEY]?.scanCommandId).toBeUndefined();
        expect(next.list[REPO_KEY]?.scanInterruptedBySwitch).toBeUndefined();
      });

      it("flags a running scan when a switch starts", () => {
        const flagged = reducer(scanning, switchPending);
        expect(flagged.list[REPO_KEY]?.scanInterruptedBySwitch).toBe(true);
      });

      it("reports no unscanned changes when the user stops the scan", () => {
        const next = reducer(scanning, scanRejected);

        expect(next.list[REPO_KEY]?.unscannedChanges).toBeUndefined();
      });

      it("ignores a switch while no scan is running", () => {
        const idle = {
          ...stateWithRepo,
          list: { [REPO_KEY]: { ...repo, scanState: "scanned" as const } },
        };

        test(idle, switchPending, idle);
      });
    });

    it("reverts scanState to unscanned on loreRepositoryScan.rejected", () => {
      const scanningState = {
        ...stateWithRepo,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "scanning" as const,
            scanCommandId: "req-1",
          },
        },
      };

      const action = loreRepositoryScan.rejected(new Error("boom"), "req-1", {
        repositoryPath: REPO_PATH,
        repositoryId: "repo-1",
      });

      test(scanningState, action, {
        ...scanningState,
        list: {
          [REPO_KEY]: {
            ...repo,
            scanState: "unscanned",
            scanScopePath: undefined,
          },
        },
      });
    });
  });

  // Per repository, not global: repositoryFsMiddleware only checks the
  // currently active repository's own count, so applying a view on one
  // repository and switching away doesn't hold back the watcher for
  // whichever repository the user switched to.
  describe("reconcilingCount", () => {
    const repo = {
      id: "repo-1",
      repositoryPath: REPO_PATH,
      statusRevision: { branch: "main" },
      statusFiles: [],
      ignoredPaths: [],
    } as SliceRepository;

    const stateWithRepo = {
      ...initialState,
      list: { [REPO_KEY]: repo },
      lastLoadedRepositoryHash: REPO_KEY,
    };

    const baseReconcileArg = {
      repositoryPath: REPO_PATH,
      repositoryId: "repo-1",
      view: { kind: "whole" as const, name: null, rules: [] },
      previousOutOfViewPaths: [],
    };

    // generation only matters to reconcileAppliedRepositoryView's own
    // shouldBail checks (which generation's data gets published) — the
    // matchers below are unconditional/generation-blind by design, so any
    // claimed-or-not number works here.
    const reconcileArg = (generation = 1) => ({
      ...baseReconcileArg,
      generation,
    });

    it("increments reconcilingCount on reconcileAppliedRepositoryView.pending", () => {
      const action = reconcileAppliedRepositoryView.pending(
        "req-1",
        reconcileArg()
      );

      test(stateWithRepo, action, {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 1 } },
      });
    });

    it("decrements reconcilingCount on reconcileAppliedRepositoryView.fulfilled", () => {
      const reconciling = {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 1 } },
      };
      const action = reconcileAppliedRepositoryView.fulfilled(
        undefined,
        "req-1",
        reconcileArg()
      );

      test(reconciling, action, {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 0 } },
      });
    });

    it("decrements reconcilingCount on reconcileAppliedRepositoryView.rejected", () => {
      const reconciling = {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 1 } },
      };
      const action = reconcileAppliedRepositoryView.rejected(
        new Error("boom"),
        "req-1",
        reconcileArg()
      );

      test(reconciling, action, {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 0 } },
      });
    });

    it("never decrements below zero", () => {
      const action = reconcileAppliedRepositoryView.fulfilled(
        undefined,
        "req-1",
        reconcileArg()
      );

      test(stateWithRepo, action, {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 0 } },
      });
    });

    // The timeout fallback in applyRepositoryView can let a newer apply for
    // the same repository start while an older one's reconciliation is
    // still running — two reconciliations genuinely in flight at once.
    // Counted, not a boolean: whichever settles first (stale or not) must
    // only release its own share, not the other one that's still actually
    // running. A generation-based gate here instead would have its own
    // failure mode — see the test below.
    it("keeps the watcher held back while a second, overlapping reconciliation is still running", () => {
      const firstPending = reconcileAppliedRepositoryView.pending(
        "req-a",
        reconcileArg(1)
      );
      const afterFirstPending = reducer(stateWithRepo, firstPending);
      expect(afterFirstPending.list[REPO_KEY]?.reconcilingCount).toBe(1);

      const secondPending = reconcileAppliedRepositoryView.pending(
        "req-b",
        reconcileArg(2)
      );
      const afterSecondPending = reducer(afterFirstPending, secondPending);
      expect(afterSecondPending.list[REPO_KEY]?.reconcilingCount).toBe(2);

      // The newer one (generation 2) finishes first — the older one is
      // still running, so the watcher must stay held back.
      const secondFulfilled = reconcileAppliedRepositoryView.fulfilled(
        undefined,
        "req-b",
        reconcileArg(2)
      );
      const afterSecondFulfilled = reducer(afterSecondPending, secondFulfilled);
      expect(afterSecondFulfilled.list[REPO_KEY]?.reconcilingCount).toBe(1);

      // The older one (generation 1) finally settles too — now nothing is
      // left running, so the watcher can resume.
      const firstFulfilled = reconcileAppliedRepositoryView.fulfilled(
        undefined,
        "req-a",
        reconcileArg(1)
      );
      const afterFirstFulfilled = reducer(afterSecondFulfilled, firstFulfilled);
      expect(afterFirstFulfilled.list[REPO_KEY]?.reconcilingCount).toBe(0);
    });

    // A generation-based gate here (instead of this unconditional counter)
    // would leave reconcilingCount stuck at 1 forever in this exact
    // scenario: apply B claims a newer generation but fails before ever
    // dispatching its own reconciliation, so nothing with that generation
    // ever settles to clear it, and a generation-gated matcher would refuse
    // A's own (now "stale") settle. The unconditional decrement here has no
    // such gap — A's own pending/fulfilled always net out to zero.
    it("still clears when the only reconciliation to ever start settles, even after a different apply claimed a newer generation and never reconciled at all", () => {
      const pending = reconcileAppliedRepositoryView.pending(
        "req-a",
        reconcileArg(1)
      );
      const afterPending = reducer(stateWithRepo, pending);
      expect(afterPending.list[REPO_KEY]?.reconcilingCount).toBe(1);

      // Apply B, for the same repository, claims generation 2 to reconcile
      // with but is never actually dispatched here — exactly what happens
      // when B's own revisionSync (or its no-local-revision check) throws
      // before applyRepositoryView ever reaches its reconcile dispatch.

      const fulfilled = reconcileAppliedRepositoryView.fulfilled(
        undefined,
        "req-a",
        reconcileArg(1)
      );
      const afterFulfilled = reducer(afterPending, fulfilled);
      expect(afterFulfilled.list[REPO_KEY]?.reconcilingCount).toBe(0);
    });

    it("does nothing when the targeted repository does not exist", () => {
      const action = reconcileAppliedRepositoryView.pending("req-1", {
        ...reconcileArg(),
        repositoryPath: "/path/to/other-repo",
      });

      test(stateWithRepo, action, stateWithRepo);
    });

    // An unrelated reload settling mid-reconciliation (e.g. a manual stage
    // refresh for this repository) must not wipe this out from under the
    // still-running reconcileAppliedRepositoryView, or repositoryFsMiddleware
    // would stop buffering the watcher before reconciliation actually settles.
    it("carries reconcilingCount across an unrelated loreLoadRepository.fulfilled", () => {
      const reconciling = {
        ...stateWithRepo,
        list: { [REPO_KEY]: { ...repo, reconcilingCount: 1 } },
      };
      const loadAction = loreLoadRepository.fulfilled(
        {
          id: "repo-1",
          repositoryPath: REPO_PATH,
          statusRevision: { branch: "main" },
          statusFiles: [],
          ignoredPaths: [],
        } as SliceRepository,
        "req-load",
        { path: REPO_PATH }
      );

      const loaded = reducer(reconciling, loadAction);

      expect(loaded.list[REPO_KEY]?.reconcilingCount).toBe(1);
    });
  });
});

describe("repositoriesSlice currentUser", () => {
  const ALICE = { id: "user-alice", name: "Alice" };
  const BOB = { id: "user-bob", name: "Bob" };

  const load = (
    currentUser?: { id: string; name: string } | null,
    { id = "repo-1", isAuthless = false } = {}
  ) =>
    loreLoadRepository.fulfilled(
      {
        id,
        repositoryPath: REPO_PATH,
        statusRevision: { branch: "main" },
        statusFiles: [],
        ignoredPaths: [],
        outOfViewPaths: [],
        isAuthless,
        currentUser,
      } as unknown as SliceRepository,
      "req-1",
      { path: REPO_PATH }
    );
  const loadAuthless = (id = "repo-1") =>
    load(undefined, { id, isAuthless: true });

  const lookupArg = (repositoryId = "repo-1") => ({
    path: REPO_PATH,
    repositoryId,
  });
  const lookupStarted = (requestId: string, repositoryId?: string) =>
    loreResolveCurrentUser.pending(requestId, lookupArg(repositoryId));
  const lookupDone = (
    user: { id: string; name: string } | null,
    requestId: string,
    repositoryId?: string
  ) =>
    loreResolveCurrentUser.fulfilled(user, requestId, lookupArg(repositoryId));

  // A whole lookup, started and settled with nothing in between.
  const resolved = (
    state: ReturnType<typeof reducer>,
    user: { id: string; name: string } | null,
    requestId = "req-2"
  ) =>
    reducer(
      reducer(state, lookupStarted(requestId)),
      lookupDone(user, requestId)
    );

  it("stores the user a load resolved", () => {
    const state = reducer(initialState, load(ALICE));

    expect(state.list[REPO_KEY]?.currentUser).toEqual(ALICE);
  });

  it("keeps the stored user, by reference, when a load resolved none", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(first, load());

    expect(second.list[REPO_KEY]?.currentUser).toBe(
      first.list[REPO_KEY]?.currentUser
    );
  });

  it("keeps the entry's identity when a reload resolves the same user again", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(first, load({ ...ALICE }));

    expect(second.list[REPO_KEY]).toBe(first.list[REPO_KEY]);
  });

  it("replaces the stored user when a load resolves someone else", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(first, load(BOB));

    expect(second.list[REPO_KEY]?.currentUser).toEqual(BOB);
  });

  it("stores the user an authless server's current-user lookup returned", () => {
    const state = resolved(reducer(initialState, loadAuthless()), ALICE);

    expect(state.list[REPO_KEY]?.currentUser).toEqual(ALICE);
    expect(state.list[REPO_KEY]?.currentUserRequestId).toBeUndefined();
  });

  it("clears the stored user when an authless server's lookup completes with nobody", () => {
    const loaded = resolved(reducer(initialState, loadAuthless()), ALICE);
    const state = resolved(loaded, null, "req-3");

    expect(state.list[REPO_KEY]?.currentUser).toBeNull();
  });

  it("keeps the stored user when an authless server's lookup fails", () => {
    const loaded = resolved(reducer(initialState, loadAuthless()), ALICE);
    const started = reducer(loaded, lookupStarted("req-3"));
    const state = reducer(
      started,
      loreResolveCurrentUser.rejected(
        new Error("offline"),
        "req-3",
        lookupArg()
      )
    );

    expect(state.list[REPO_KEY]?.currentUser).toEqual(ALICE);
    expect(state.list[REPO_KEY]?.currentUserRequestId).toBeUndefined();
  });

  it("ignores a late lookup for the repository that used to be at this path", () => {
    let state = reducer(initialState, loadAuthless("repo-1"));
    state = reducer(state, lookupStarted("req-a", "repo-1"));
    // The path is reloaded as a different repository, on another server.
    state = reducer(state, loadAuthless("repo-2"));
    state = reducer(state, lookupDone(ALICE, "req-a", "repo-1"));

    expect(state.list[REPO_KEY]?.id).toBe("repo-2");
    expect(state.list[REPO_KEY]?.currentUser).toBeUndefined();
  });

  it("ignores a superseded lookup that settles after the latest one", () => {
    let state = reducer(initialState, loadAuthless());
    state = reducer(state, lookupStarted("req-old"));
    state = reducer(state, lookupStarted("req-new"));
    state = reducer(state, lookupDone(BOB, "req-new"));
    state = reducer(state, lookupDone(ALICE, "req-old"));

    expect(state.list[REPO_KEY]?.currentUser).toEqual(BOB);
  });

  it("ignores a late lookup once the repository is no longer authless", () => {
    let state = reducer(initialState, loadAuthless());
    state = reducer(state, lookupStarted("req-a"));
    state = reducer(state, load(BOB, { isAuthless: false }));
    state = reducer(state, lookupDone(ALICE, "req-a"));

    expect(state.list[REPO_KEY]?.currentUser).toEqual(BOB);
  });

  it("keeps the latest lookup across a reload of the same repository", () => {
    let state = reducer(initialState, loadAuthless());
    state = reducer(state, lookupStarted("req-a"));
    state = reducer(state, loadAuthless());
    state = reducer(state, lookupDone(ALICE, "req-a"));

    expect(state.list[REPO_KEY]?.currentUser).toEqual(ALICE);
  });

  it("follows an account switch from one load to the next", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(first, load(BOB));
    const third = reducer(second, load());

    expect(second.list[REPO_KEY]?.currentUser).toEqual(BOB);
    expect(third.list[REPO_KEY]?.currentUser).toEqual(BOB);
  });

  it("clears the stored user when a load looked it up and found nobody", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(first, load(null));

    expect(second.list[REPO_KEY]?.currentUser).toBeNull();
  });

  it("clears the stored user when the repository becomes local-only", () => {
    const first = reducer(initialState, load(ALICE));
    const second = reducer(
      first,
      loreLoadRepository.fulfilled(
        {
          id: "repo-1",
          repositoryPath: REPO_PATH,
          statusRevision: { branch: "main" },
          statusFiles: [],
          ignoredPaths: [],
          outOfViewPaths: [],
          isLocalOnly: true,
          currentUser: null,
        } as unknown as SliceRepository,
        "req-1",
        { path: REPO_PATH, localOnly: true }
      )
    );

    expect(second.list[REPO_KEY]?.currentUser).toBeNull();
  });
});

describe("repositoriesSlice repositoryLoadError", () => {
  const rejectWith = (error: Error) =>
    reducer(
      initialState,
      loreLoadRepository.rejected(error, "req-1", { path: REPO_PATH })
    );

  it("stores the message of a failed load", () => {
    expect(rejectWith(new Error("boom")).repositoryLoadError).toBe("boom");
  });

  it("ignores a read refused while another process has the repository open", () => {
    const refused = Object.assign(new Error("busy"), {
      name: "WouldBlockError",
    });

    expect(rejectWith(refused).repositoryLoadError).toBe(
      initialState.repositoryLoadError
    );
  });
});

describe("loreLoadRepository.fulfilled after the load's open scan", () => {
  const scanned = {
    id: "repo-1",
    repositoryPath: REPO_PATH,
    statusRevision: { branch: "main" },
    statusFiles: [{ path: "added.txt" }],
    ignoredPaths: ["ignored.log"],
    outOfViewPaths: ["Art"],
    fileCount: 10,
    scanState: "scanned",
    lastScannedAt: 1_000,
  } as unknown as SliceRepository;
  const stale = {
    id: "repo-1",
    repositoryPath: REPO_PATH,
    statusRevision: { branch: "main" },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
  } as SliceRepository;
  const stateAfterScan = (openScanLoadRequestId?: string) => ({
    ...initialState,
    list: { [REPO_KEY]: { ...scanned, openScanLoadRequestId } },
  });
  const fulfil = (requestId: string, arg: Record<string, unknown> = {}) =>
    loreLoadRepository.fulfilled(stale, requestId, {
      path: REPO_PATH,
      ...arg,
    });
  const expectScanResults = (entry: SliceRepository) => {
    expect(entry.statusFiles).toEqual(scanned.statusFiles);
    expect(entry.ignoredPaths).toEqual(scanned.ignoredPaths);
    expect(entry.outOfViewPaths).toEqual(scanned.outOfViewPaths);
  };
  const expectLoadResults = (entry: SliceRepository) => {
    expect(entry.statusFiles).toEqual([]);
    expect(entry.ignoredPaths).toEqual([]);
    expect(entry.outOfViewPaths).toEqual([]);
  };

  it("[open-scan] a matching marker keeps the scan's results and clears the marker", () => {
    const entry = reducer(stateAfterScan("req-1"), fulfil("req-1")).list[
      REPO_KEY
    ];

    expectScanResults(entry);
    expect(entry.scanState).toBe("scanned");
    expect(entry.openScanLoadRequestId).toBeUndefined();
  });

  it("[open-scan] a different marker is overwritten by the load", () => {
    const entry = reducer(stateAfterScan("req-0"), fulfil("req-1")).list[
      REPO_KEY
    ];

    expectLoadResults(entry);
    expect(entry.openScanLoadRequestId).toBeUndefined();
  });

  it("[open-scan] a reauth child keeps the results and the marker; its parent keeps the results and clears it", () => {
    const afterChild = reducer(
      stateAfterScan("req-1"),
      fulfil("req-child", { _parentRequestId: "req-1" })
    );
    expectScanResults(afterChild.list[REPO_KEY]);
    expect(afterChild.list[REPO_KEY].openScanLoadRequestId).toBe("req-1");

    const afterParent = reducer(afterChild, fulfil("req-1"));
    expectScanResults(afterParent.list[REPO_KEY]);
    expect(afterParent.list[REPO_KEY].openScanLoadRequestId).toBeUndefined();
  });

  it("[open-scan] an absent marker lets the load's payload win, as before", () => {
    expectLoadResults(
      reducer(stateAfterScan(), fulfil("req-1")).list[REPO_KEY]
    );
  });

  it("[open-scan] a refresh load ignores and keeps the marker", () => {
    const entry = reducer(
      stateAfterScan("req-1"),
      fulfil("req-1", { statusArgs: { staged: true } })
    ).list[REPO_KEY];

    expect(entry.statusFiles).toEqual([]);
    expect(entry.openScanLoadRequestId).toBe("req-1");
  });

  it("[open-scan] a full scan stores its load's request id; a scan without one leaves the marker alone", () => {
    const scanArg = {
      reason: "repository-open" as const,
      repositoryPath: REPO_PATH,
      repositoryId: "repo-1",
    };
    const result = {
      repositoryPath: REPO_PATH,
      repositoryId: "repo-1",
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    };
    const settle = (
      state: ReturnType<typeof reducer>,
      requestId: string,
      arg: typeof scanArg & { loadRequestId?: string }
    ) =>
      reducer(
        reducer(state, loreRepositoryScan.pending(requestId, arg)),
        loreRepositoryScan.fulfilled(result, requestId, arg)
      );

    const opened = settle(stateAfterScan(), "scan-1", {
      ...scanArg,
      loadRequestId: "req-1",
    });
    expect(opened.list[REPO_KEY].openScanLoadRequestId).toBe("req-1");

    const rescanned = settle(opened, "scan-2", scanArg);
    expect(rescanned.list[REPO_KEY].openScanLoadRequestId).toBe("req-1");
  });
});
