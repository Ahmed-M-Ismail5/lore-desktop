// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The repository-busy banner and the activity rows share one bottom dock, so
// the banner is laid out beside the toast stack instead of over it. jsdom does
// no layout and this project renders without the Emotion transform, so the
// styles that keep them apart are checked as objects and the rest via the DOM.
//
// @vitest-environment jsdom

import { zIndexes } from "@epicgames/eds-react";
import { configureStore } from "@reduxjs/toolkit";
import { AlertBannerConnected } from "@renderer/components/connected/AlertBannerConnected";
import {
  alertBannerContainerStyle,
  bannerStyle,
  fadeStyle,
} from "@renderer/components/connected/AlertBannerConnected/AlertBannerConnected";
import { BackgroundProcessesToastConnected } from "@renderer/components/connected/BackgroundProcessesToastConnected";
import { toastContainerStyle } from "@renderer/components/connected/BackgroundProcessesToastConnected/BackgroundProcessesToastConnected";
import alertBannersReducer, {
  addAlertBanner,
} from "@renderer/state/slices/alertBannersSlice";
import backgroundProcessesReducer from "@renderer/state/slices/backgroundProcessesSlice";
import longRunningOperationsReducer, {
  setInFlightCommands,
} from "@renderer/state/slices/longRunningOperationsSlice";
import { breakpoints } from "@renderer/theme/breakpoints";
import { spacing } from "@renderer/theme/spacing";
import i18n from "@renderer/utils/i18n";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BottomOverlayDock,
  bannerSlotStyle,
  dockStyle,
  toastSlotStyle,
} from "../BottomOverlayDock";

const NOW = 1_700_000_000_000;
const BANNER_TEXT = "The repository is busy with another process.";

const makeStore = () =>
  configureStore({
    reducer: {
      alertBanners: alertBannersReducer,
      backgroundProcesses: backgroundProcessesReducer,
      longRunningOperations: longRunningOperationsReducer,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }),
  });

function renderDock({ withBanner = true } = {}) {
  const store = makeStore();
  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <BottomOverlayDock
          banner={<AlertBannerConnected />}
          toast={<BackgroundProcessesToastConnected />}
        />
      </Provider>
    </I18nextProvider>
  );
  act(() => {
    if (withBanner) {
      store.dispatch(
        addAlertBanner({
          id: "repository-locked",
          status: "warning",
          message: BANNER_TEXT,
        })
      );
    }
    store.dispatch(
      setInFlightCommands([
        {
          commandId: "status",
          command: "repositoryStatus",
          repositoryPath: "/repo",
          phase: "working",
          trigger: "background",
          cancellable: true,
          startedAt: NOW - 4000,
        },
      ])
    );
  });
}

const bannerSlot = () => screen.getByTestId("bottom-overlay-banner-slot");
const toastSlot = () => screen.getByTestId("bottom-overlay-toast-slot");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  (window as unknown as { api: Record<string, unknown> }).api = {
    onSetProcessMonitorExpanded: vi.fn(() => vi.fn()),
    sendProcessesStateToConsole: vi.fn(),
    loreCancel: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("BottomOverlayDock", () => {
  it("renders the banner and the activity row in separate slots", () => {
    renderDock();

    const banner = within(bannerSlot()).getByText(BANNER_TEXT);
    const row = within(toastSlot()).getByTestId("activity-row");
    expect(banner).toBeTruthy();
    expect(row.textContent).toContain("Refreshing in the background");
    expect(within(toastSlot()).queryByText(BANNER_TEXT)).toBeNull();
    expect(within(bannerSlot()).queryByTestId("activity-row")).toBeNull();
    expect(
      within(toastSlot()).getByRole("button", { name: "Cancel" })
    ).toBeTruthy();
  });

  it("is the only positioned layer, on the snackbar z-index", () => {
    expect(dockStyle).toMatchObject({
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: zIndexes.snackbar,
    });
    // Positioning either overlay on its own again brings the overlap back.
    for (const style of [alertBannerContainerStyle, toastContainerStyle]) {
      expect(style).not.toHaveProperty("position");
      expect(style).not.toHaveProperty("transform");
      expect(style).not.toHaveProperty("zIndex");
    }
  });

  it("gives the banner only the space the toast stack leaves", () => {
    renderDock();

    expect(bannerSlot().nextElementSibling).toBe(toastSlot());
    expect(bannerSlotStyle).toMatchObject({
      flex: "1 1 0",
      minWidth: 0,
      justifyContent: "center",
    });
    expect(toastSlotStyle).toMatchObject({ flex: "0 0 auto" });
    expect(alertBannerContainerStyle).toMatchObject({ minWidth: 0 });
  });

  it("keeps the banner off the toast stack and the window edge", () => {
    expect(bannerSlotStyle).toMatchObject({ paddingInline: spacing(2) });
  });

  it("lets long unbroken banner messages wrap inside the slot", () => {
    expect(fadeStyle).toMatchObject({ minWidth: 0, maxWidth: "100%" });
    expect(bannerStyle).toMatchObject({
      overflowWrap: "anywhere",
      "& > *": { minWidth: 0 },
    });
  });

  it("leaves the banner slot empty when there are no alerts", () => {
    renderDock({ withBanner: false });

    expect(bannerSlot().childElementCount).toBe(0);
    expect(within(toastSlot()).getByTestId("activity-row")).toBeTruthy();
  });

  it("stacks narrow and sits side by side from the sm breakpoint", () => {
    expect(dockStyle.flexDirection).toBe("column");
    expect(dockStyle[breakpoints.sm]).toMatchObject({ flexDirection: "row" });
  });

  it("passes clicks through the empty dock but not through its contents", () => {
    expect(dockStyle.pointerEvents).toBe("none");
    for (const style of [bannerSlotStyle, toastSlotStyle]) {
      expect(style["& > *"]).toMatchObject({ pointerEvents: "auto" });
    }
  });
});
