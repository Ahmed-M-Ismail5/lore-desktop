// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scopedStateRestored } from "./actions/scopedStateRestored";
import { adoptRepositoryScopedState } from "./adoptRepositoryScopedState";

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));

vi.mock("electron-log/renderer", () => ({
  default: { error: logError, debug: vi.fn() },
}));

const originalApi = window.api;
const adoptReduxStateScope = vi.fn();
const dispatch = vi.fn();

beforeEach(() => {
  logError.mockReset();
  adoptReduxStateScope.mockReset();
  dispatch.mockReset();
  (window as { api: unknown }).api = { adoptReduxStateScope };
});

afterEach(() => {
  (window as { api: unknown }).api = originalApi;
});

describe("adoptRepositoryScopedState", () => {
  it("applies the repository's saved slices", () => {
    const slices = { pendingViewApply: { pending: null } };
    adoptReduxStateScope.mockReturnValue({ ok: true, slices });

    adoptRepositoryScopedState(dispatch);

    expect(dispatch).toHaveBeenCalledWith(scopedStateRestored(slices));
  });

  it("dispatches nothing when the repository has no saved slices", () => {
    adoptReduxStateScope.mockReturnValue({ ok: true, slices: {} });

    adoptRepositoryScopedState(dispatch);

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("logs and carries on when main could not read the saved slices", () => {
    adoptReduxStateScope.mockReturnValue({ ok: false, error: "disk" });

    expect(() => adoptRepositoryScopedState(dispatch)).not.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalled();
  });

  it("does not fail the load when the bridge throws", () => {
    adoptReduxStateScope.mockImplementation(() => {
      throw new Error("bridge");
    });

    expect(() => adoptRepositoryScopedState(dispatch)).not.toThrow();
    expect(logError).toHaveBeenCalled();
  });
});
