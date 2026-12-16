// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { confirmInstanceDelete } from "./confirmInstanceDelete";

import type { BrowserWindow } from "electron";

const { showMessageBox } = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ dialog: { showMessageBox } }));

const parent = {} as BrowserWindow;

beforeEach(() => {
  showMessageBox.mockReset();
});

describe("confirmInstanceDelete", () => {
  it.each([
    [0, true],
    [1, false],
  ])("returns %s's answer", async (response, confirmed) => {
    showMessageBox.mockResolvedValue({ response });

    expect(await confirmInstanceDelete(parent, "/repos/game", 0)).toBe(
      confirmed
    );
  });

  it("names the repository, defaults to Cancel, and says it skips the Trash", async () => {
    showMessageBox.mockResolvedValue({ response: 1 });

    await confirmInstanceDelete(parent, "/repos/game", null);

    const options = showMessageBox.mock.calls[0][1];
    expect(options.message).toContain("/repos/game");
    expect(options.buttons[options.defaultId]).toBe("Cancel");
    expect(options.cancelId).toBe(options.defaultId);
    expect(options.detail).toContain("does not go to the Trash");
  });

  it.each([
    [null, "could not check"],
    [0, "no uncommitted changes"],
    [1, "1 uncommitted change,"],
    [5, "5 uncommitted changes"],
  ])(
    "names the uncommitted-change count %s in the detail",
    async (count, text) => {
      showMessageBox.mockResolvedValue({ response: 1 });

      await confirmInstanceDelete(parent, "/repos/game", count);

      expect(showMessageBox.mock.calls[0][1].detail).toContain(text);
    }
  );
});
