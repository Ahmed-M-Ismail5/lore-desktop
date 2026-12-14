// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { vi } from "vitest";

import { handleLanguageChanged } from "./languageChanged";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import { setLanguage } from "../../slices/languageSlice";

import type { PlatformEvent } from "../../../types/platformEvents";

const { mockChangeLanguage } = vi.hoisted(() => ({
  mockChangeLanguage: vi.fn(),
}));

vi.mock("../../../config/i18n", () => ({
  default: { changeLanguage: mockChangeLanguage },
}));

const createLanguageChangedEvent = (
  language: string,
  locale: string
): PlatformEvent => ({
  tagName: PlatformEventTag.LANGUAGE_CHANGED,
  data: { language, locale },
});

describe("handleLanguageChanged", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("Should return early when event tagName does not match LANGUAGE_CHANGED", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_ARCHIVED,
      data: { branchId: "branch-1" },
    };

    handleLanguageChanged(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should dispatch setLanguage and call i18n.changeLanguage", () => {
    const storeApi = createMockStoreApi();
    const event = createLanguageChangedEvent("ja", "ja-JP");

    handleLanguageChanged(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      setLanguage({ language: "ja", locale: "ja-JP" })
    );
    expect(mockChangeLanguage).toHaveBeenCalledWith("ja");
  });
});
