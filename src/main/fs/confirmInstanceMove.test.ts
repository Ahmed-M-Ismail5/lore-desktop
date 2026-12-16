// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { confirmInstanceMove } from "./confirmInstanceMove";

import type { BrowserWindow } from "electron";

const { showMessageBox } = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ dialog: { showMessageBox } }));

const parent = {} as BrowserWindow;

beforeEach(() => {
  showMessageBox.mockReset();
});

describe("confirmInstanceMove", () => {
  it.each([
    [0, true],
    [1, false],
  ])("returns %s's answer", async (response, confirmed) => {
    showMessageBox.mockResolvedValue({ response });

    expect(
      await confirmInstanceMove(parent, "/repos/game", "/repos/game-2")
    ).toBe(confirmed);
  });

  it("names both the source and the target, and defaults to Cancel", async () => {
    showMessageBox.mockResolvedValue({ response: 1 });

    await confirmInstanceMove(parent, "/repos/src", "/elsewhere/dst");

    const options = showMessageBox.mock.calls[0][1];
    expect(options.message).toContain("/repos/src");
    expect(options.message).toContain("/elsewhere/dst");
    expect(options.buttons[options.defaultId]).toBe("Cancel");
    expect(options.cancelId).toBe(options.defaultId);
  });
});
