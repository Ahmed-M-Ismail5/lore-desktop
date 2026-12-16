// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { disableModelBracketColors } from "./disableModelBracketColors";

const DISABLED = {
  bracketColorizationOptions: {
    enabled: false,
    independentColorPoolPerBracketType: false,
  },
};

function fakeEditor() {
  let model = { updateOptions: vi.fn() };
  let onChange: () => void = () => {};
  const editor = {
    getModel: () => model,
    onDidChangeModel: (listener: () => void) => {
      onChange = listener;
      return { dispose: vi.fn() };
    },
  };
  const swapModel = () => {
    model = { updateOptions: vi.fn() };
    onChange();
    return model;
  };
  return { editor, model, swapModel };
}

describe("disableModelBracketColors", () => {
  it("turns bracket colors off on the editor's model", () => {
    const { editor, model } = fakeEditor();
    disableModelBracketColors(editor as never);
    expect(model.updateOptions).toHaveBeenCalledWith(DISABLED);
  });

  it("turns bracket colors off on a model swapped in later", () => {
    const { editor, swapModel } = fakeEditor();
    disableModelBracketColors(editor as never);
    const next = swapModel();
    expect(next.updateOptions).toHaveBeenCalledWith(DISABLED);
  });
});
