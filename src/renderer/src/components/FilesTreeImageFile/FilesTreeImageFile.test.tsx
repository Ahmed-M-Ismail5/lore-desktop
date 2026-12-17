// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { FilesTreeImageFile } from "./FilesTreeImageFile";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe("FilesTreeImageFile", () => {
  it("clears a load error when the repository changes", () => {
    const { rerender } = render(
      <FilesTreeImageFile repositoryPath="/repos/a" filePath="/image.png" />
    );
    fireEvent.error(screen.getByRole("img"));
    expect(screen.queryByRole("img", { name: "/image.png" })).toBeNull();

    rerender(
      <FilesTreeImageFile repositoryPath="/repos/b" filePath="/image.png" />
    );
    expect(screen.getByRole("img", { name: "/image.png" })).toBeTruthy();
  });
});
