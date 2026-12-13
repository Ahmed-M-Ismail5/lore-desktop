// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { isLoadOfOpenRepository } from "../isLoadOfOpenRepository";

import type { RootState } from "../../store";

const REPO_A = { id: "repo-a", repositoryPath: "/repos/a" };
const REPO_B = { id: "repo-b", repositoryPath: "/repos/b" };

const stateWith = (pathname: string, lastLoaded = REPO_A) =>
  ({
    router: { location: { pathname } },
    repositories: {
      list: { [lastLoaded.id]: lastLoaded },
      lastLoadedRepositoryHash: lastLoaded.id,
    },
  }) as unknown as RootState;

const load = (
  payloadPath: string | undefined,
  arg: { path?: string; activate?: boolean }
) =>
  loreLoadRepository.fulfilled(
    { repositoryPath: payloadPath } as never,
    "req-1",
    arg as never
  );

const onRepositoryA = `/repository/${REPO_A.id}/files-browser`;

describe("isLoadOfOpenRepository", () => {
  it("f13: a non-activating load of A on A's route is of the open repository", () => {
    expect(
      isLoadOfOpenRepository(
        stateWith(onRepositoryA),
        load(REPO_A.repositoryPath, { activate: false })
      )
    ).toBe(true);
  });

  it("f13: a non-activating load of A off its route is not, though A is still last-loaded", () => {
    expect(
      isLoadOfOpenRepository(
        stateWith("/repositories/local"),
        load(REPO_A.repositoryPath, { activate: false })
      )
    ).toBe(false);
  });

  it("f13: an activating load of A needs no route", () => {
    expect(
      isLoadOfOpenRepository(
        stateWith("/repositories/local"),
        load(REPO_A.repositoryPath, { path: REPO_A.repositoryPath })
      )
    ).toBe(true);
  });

  it("f13: the canonical payload path wins over the raw requested path", () => {
    expect(
      isLoadOfOpenRepository(
        stateWith(onRepositoryA),
        load(REPO_A.repositoryPath, { path: "/link/to/a", activate: false })
      )
    ).toBe(true);
    expect(
      isLoadOfOpenRepository(
        stateWith(onRepositoryA),
        load(REPO_B.repositoryPath, {
          path: REPO_A.repositoryPath,
          activate: false,
        })
      )
    ).toBe(false);
  });

  it("f13: a trailing separator still matches", () => {
    for (const suffix of ["/", "\\"]) {
      expect(
        isLoadOfOpenRepository(
          stateWith(onRepositoryA),
          load(undefined, {
            path: `${REPO_A.repositoryPath}${suffix}`,
            activate: false,
          })
        )
      ).toBe(true);
    }
  });

  it("f13: a non-activating load of B while A is open is not", () => {
    expect(
      isLoadOfOpenRepository(
        stateWith(onRepositoryA),
        load(REPO_B.repositoryPath, { activate: false })
      )
    ).toBe(false);
  });
});
