// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore, type UnknownAction } from "@reduxjs/toolkit";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { describe, expect, it } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import repositoriesReducer, {
  initialState,
  type SliceRepository,
} from "../../slices/repositoriesSlice";
import { createSessionLoadedRepository } from "../sessionLoadedRepository";

import type { RootState } from "../../store";

const repository = (repositoryPath: string): SliceRepository =>
  ({
    id: `id-${repositoryPath}`,
    repositoryPath,
    statusRevision: { branch: "main" },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
  }) as unknown as SliceRepository;

const REPO_A = repository("/repo-a");
const REPO_B = repository("/repo-b");

// The real reducer, so the gate sees lastLoadedRepositoryHash move exactly as
// the app's store moves it.
function setup(restored?: SliceRepository) {
  const key = restored && hashRepositoryPath(restored.repositoryPath);
  const store = configureStore({
    reducer: { repositories: repositoriesReducer },
    preloadedState: {
      repositories: key
        ? {
            ...initialState,
            list: { [key]: restored },
            lastLoadedRepositoryHash: key,
          }
        : initialState,
    },
  });
  const getState = () => store.getState() as unknown as RootState;
  const gate = createSessionLoadedRepository(getState);
  const dispatch = (action: UnknownAction) => {
    store.dispatch(action);
    gate.observe(action);
  };
  return { gate, dispatch };
}

const fulfilled = (repo: SliceRepository, activate?: boolean) =>
  loreLoadRepository.fulfilled(repo as never, "req", {
    path: repo.repositoryPath,
    ...(activate === undefined ? {} : { activate }),
  });

describe("createSessionLoadedRepository", () => {
  it("ignores the repository restored from saved state", () => {
    const { gate } = setup(REPO_A);

    expect(gate.current()).toBeUndefined();
  });

  it("stays closed when the first load is rejected", () => {
    const { gate, dispatch } = setup(REPO_A);

    dispatch(
      loreLoadRepository.rejected(new Error("path mismatch"), "req", {
        path: "/repo-a",
      })
    );

    expect(gate.current()).toBeUndefined();
  });

  it("stays closed when a completed load does not activate", () => {
    const { gate, dispatch } = setup(REPO_A);

    dispatch(fulfilled(REPO_B, false));

    expect(gate.current()).toBeUndefined();
  });

  it("keeps the active repository across a later non-activating load", () => {
    const { gate, dispatch } = setup();
    dispatch(fulfilled(REPO_A));

    dispatch(fulfilled(REPO_B, false));

    expect(gate.current()?.repositoryPath).toBe("/repo-a");
  });

  it("follows a switch from A to B", () => {
    const { gate, dispatch } = setup(REPO_A);

    dispatch(fulfilled(REPO_A));
    expect(gate.current()?.repositoryPath).toBe("/repo-a");

    dispatch(fulfilled(REPO_B));
    expect(gate.current()?.repositoryPath).toBe("/repo-b");
  });

  it("keeps the loaded repository when a later load of another is rejected", () => {
    const { gate, dispatch } = setup();
    dispatch(fulfilled(REPO_A));

    dispatch(
      loreLoadRepository.rejected(new Error("failed"), "req", {
        path: "/repo-b",
      })
    );

    expect(gate.current()?.repositoryPath).toBe("/repo-a");
  });

  it("reports unloaded and hides the repository after the route exits", () => {
    const { gate, dispatch } = setup();
    dispatch(fulfilled(REPO_A));
    expect(gate.isUnloaded()).toBe(false);

    dispatch(repositoryRouteExited());

    expect(gate.isUnloaded()).toBe(true);
    expect(gate.current()).toBeUndefined();
  });

  it("is loaded again once an activating load lands after an exit", () => {
    const { gate, dispatch } = setup();
    dispatch(fulfilled(REPO_A));
    dispatch(repositoryRouteExited());

    dispatch(fulfilled(REPO_B, false));
    expect(gate.isUnloaded()).toBe(true);

    dispatch(fulfilled(REPO_B));
    expect(gate.isUnloaded()).toBe(false);
    expect(gate.current()?.repositoryPath).toBe("/repo-b");
  });
});
