// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@renderer/state/store", () => ({
  history: { block: () => () => {} },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@renderer/components/connected/SubmitFlowStatusConnected", () => ({
  SubmitFlowStatusConnected: () => <div data-testid="submit-flow-status" />,
}));

vi.mock("@renderer/components/connected/CancelFlowButtonConnected", () => ({
  CancelFlowButtonConnected: () => null,
}));

vi.mock("@renderer/components/connected/BackToFileBrowserConnected", () => ({
  BackToFileBrowserConnected: () => null,
}));

vi.mock("@renderer/components/connected/SubmitFlowFilesTreeConnected", () => ({
  SubmitFlowFilesTreeConnected: () => null,
}));

vi.mock("@renderer/components/connected/SubmitFlowHeaderMenuConnected", () => ({
  SubmitFlowHeaderMenuConnected: () => null,
}));

const { SubmitFlowSidebarConnected } =
  await import("../SubmitFlowSidebarConnected");

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      submitFlow: submitFlowReducer,
      revisions: () => ({ isCommitting: false }),
      router: () => ({ location: { pathname: "/submit/files" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });

describe("SubmitFlowSidebarConnected submit form resize", () => {
  beforeEach(() => {
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
  });

  function renderSidebar() {
    render(
      <Provider store={makeStore()}>
        <SubmitFlowSidebarConnected />
      </Provider>
    );
    const handle = screen.getByRole("separator", {
      name: "submit.resizeAriaLabel",
    });
    const form = handle.parentElement!.parentElement!;
    form.getBoundingClientRect = () =>
      ({ top: 500, bottom: 800, height: 300 }) as DOMRect;
    return { handle, form };
  }

  it("grows the form as the handle is dragged up from its bottom edge", () => {
    const { handle, form } = renderSidebar();
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 400 });
    expect(form.style.height).toBe("400px");
  });

  it("keeps the form between its minimum and maximum height", () => {
    const { handle, form } = renderSidebar();
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 0 });
    expect(form.style.height).toBe("600px");
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 790 });
    expect(form.style.height).toBe("265px");
    fireEvent.pointerUp(window, { pointerId: 1 });
  });
});
