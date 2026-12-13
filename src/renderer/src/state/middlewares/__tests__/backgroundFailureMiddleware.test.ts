// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for backgroundFailureMiddleware — the single stale-data warning for
// refreshes the user never asked for and therefore never sees fail.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_AUTHENTICATED_ERROR_NAME } from "../../actions/authResult";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  addAlertBanner,
  removeAlertBanner,
} from "../../slices/alertBannersSlice";
import {
  BACKGROUND_FAILURE_ALERT_ID,
  backgroundFailureMiddleware,
} from "../backgroundFailureMiddleware";
import { REPOSITORY_METADATA_MISSING_ALERT_ID } from "../repositoryMetadataMissingAlertMiddleware";
import { SIGNED_OUT_ALERT_ID } from "../signedOutAlertMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

const remoteRepo = {
  id: "repo-1",
  repositoryPath: "/repo",
  isLocalOnly: false,
} as unknown as SliceRepository;

const rejected = (type: string, background: boolean, path = "/repo") => ({
  type: `${type}/rejected`,
  meta: { requestId: "r", arg: { background, path } },
});

const fulfilled = (type: string, background: boolean, path = "/repo") => ({
  type: `${type}/fulfilled`,
  meta: { requestId: "r", arg: { background, path } },
});

// RTK surfaces a cancelled read as a rejection carrying an AbortError.
const aborted = (type: string, background: boolean, path = "/repo") => ({
  ...rejected(type, background, path),
  error: { name: "AbortError" },
});

// loreLoadRepository's per-repository cursor rejects a superseded background
// load with rejectWithValue("superseded") instead of throwing — no error.name.
const superseded = (type: string, background: boolean, path = "/repo") => ({
  ...rejected(type, background, path),
  payload: "superseded",
});

const refusedWhileBusy = (type: string, background: boolean) => ({
  ...rejected(type, background),
  error: { name: "WouldBlockError", message: "busy" },
});

const setup = (alerts: { id: string }[] = []) => {
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => ({ alertBanners: { alerts } }) as unknown as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const invoke = backgroundFailureMiddleware(storeApi)(vi.fn());
  return { dispatch, invoke };
};

const addedAlertIds = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type?.includes("addAlertBanner"))
    .map((action) => action.payload.id);

beforeEach(() => {
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue(remoteRepo);
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

describe("backgroundFailureMiddleware", () => {
  it("warns once after two separate rounds of background failures", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("ignores failures the user asked for and can already see", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", false));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", false));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // Its remote-touching refreshes fail every time by design.
  it("stays quiet for a local-only repository", () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      ...remoteRepo,
      isLocalOnly: true,
    } as unknown as SliceRepository);
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // A refresh can outlive a repository switch; its verdict is about the old
  // repo, not the one now active.
  it("ignores completions not targeting the active repository", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true, "/other-repo"));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true, "/other-repo"));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("does not let a stale success clear the active repository's warning", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(fulfilled("lore/loadRepository", true, "/other-repo"));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not count failed rounds across a repository switch", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));

    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      ...remoteRepo,
      id: "repo-2",
      repositoryPath: "/repo-b",
    } as unknown as SliceRepository);
    vi.setSystemTime(60_000);
    // First failed round for /repo-b — repo A's round must not make it warn.
    invoke(rejected("lore/branchList", true, "/repo-b"));

    expect(addedAlertIds(dispatch)).toEqual([]);

    vi.setSystemTime(120_000);
    invoke(rejected("lore/loadRepository", true, "/repo-b"));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  // Successes are constant, and a removal dispatch would re-render the banner
  // list every time — see backgroundFailureMiddleware.
  it("dispatches nothing on success when no warning is showing", () => {
    const { dispatch, invoke } = setup();

    invoke(fulfilled("lore/loadRepository", true));

    expect(dispatch).not.toHaveBeenCalled();
  });

  // Branch-switch cancellations share the repo's path, so the bystander-path
  // guard cannot filter them — only the AbortError exemption keeps them quiet.
  it("never warns about reads cancelled by a branch switch", () => {
    const { dispatch, invoke } = setup();

    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(60_000);
    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(aborted("lore/revisionHistory", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // A background load of the same repository can now win the per-repository
  // cursor and reject the older one as superseded — not a real failure.
  it("never warns about a load superseded by a newer load of the same repository", () => {
    const { dispatch, invoke } = setup();

    invoke(superseded("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(superseded("lore/loadRepository", true));
    vi.setSystemTime(120_000);
    invoke(superseded("lore/loadRepository", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("never warns about reads refused while another process has the repository open", () => {
    const { dispatch, invoke } = setup();

    invoke(refusedWhileBusy("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(refusedWhileBusy("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(refusedWhileBusy("lore/loadRepository", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // Silence, not good news: must not clear rounds a failing repo earned.
  it("does not let a cancelled read reset counted failure rounds", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  // signedOutAlertMiddleware owns that case.
  it("does not count signed-out failures as stale data", () => {
    const { dispatch, invoke } = setup();
    const signedOut = (type: string) => ({
      ...rejected(type, true),
      error: { name: NOT_AUTHENTICATED_ERROR_NAME },
    });

    invoke(signedOut("lore/loadRepository"));
    vi.setSystemTime(60_000);
    invoke(signedOut("lore/loadRepository"));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("does not add the stale warning while the signed-out banner shows", () => {
    const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

    invoke(rejected("lore/branchList", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/revisionHistory", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("drops a showing warning when the metadata-missing banner appears", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(
      addAlertBanner({
        id: REPOSITORY_METADATA_MISSING_ALERT_ID,
        status: "critical",
        message: "missing",
      })
    );

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(BACKGROUND_FAILURE_ALERT_ID)
    );
  });

  it("clears the warning once a background refresh succeeds", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true));
    invoke(fulfilled("lore/loadRepository", true));

    expect(
      dispatch.mock.calls
        .map((call) => call[0])
        .some(
          (action) =>
            action?.type?.includes("removeAlertBanner") &&
            action.payload === BACKGROUND_FAILURE_ALERT_ID
        )
    ).toBe(true);
  });
});
