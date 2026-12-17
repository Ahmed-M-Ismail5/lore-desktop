// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import i18n from "@renderer/utils/i18n";
import { describe, expect, it } from "vitest";

describe("Repositories translations", () => {
  // Main reveals the folder (shell.showItemInFolder) rather than opening it.
  it("labels the folder action as showing, not opening, the folder", () => {
    expect(i18n.t("repositories.showInFolder.tooltip")).toBe("Show in folder");
    expect(
      i18n.t("repositories.showInFolder.failed", {
        name: "game",
        error: "gone",
      })
    ).toBe("Could not show game: gone");
  });

  it("tells the user an imported folder is not a Lore repository", () => {
    expect(i18n.t("repositories.importError.notRepositoryMessage")).toBe(
      "The selected folder isn't a Lore repository. Select a Lore repository folder and try again."
    );
  });

  // The generic message covers unrelated failures, so it must not point at
  // repository markers.
  it("keeps the generic import error free of repository-marker advice", () => {
    expect(i18n.t("repositories.importError.message")).toBe(
      "The selected folder couldn't be imported. Try again."
    );
  });
});
