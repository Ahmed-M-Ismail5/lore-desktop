// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// eslint-disable-next-line import/order
import "./utils/i18n";

import { highDensityThemeClass } from "@epicgames/eds-react";
import { createRoot } from "react-dom/client";
import { Provider } from "react-redux";
import { unstable_HistoryRouter as Router } from "react-router-dom";

import { App } from "./App";
import { BottomOverlayDock } from "./components/BottomOverlayDock";
import { AlertBannerConnected } from "./components/connected/AlertBannerConnected";
import { AppShellConnected } from "./components/connected/AppShellConnected";
import { BackgroundProcessesToastConnected } from "./components/connected/BackgroundProcessesToastConnected";
import { ConfirmationDialogConnected } from "./components/connected/ConfirmationDialogConnected";
import { ConsentDialogConnected } from "./components/connected/ConsentDialogConnected";
import { InstallPluginModalConnected } from "./components/connected/InstallPluginModalConnected";
import { LocalChangesBlockedDialogConnected } from "./components/connected/LocalChangesBlockedDialogConnected";
import { PerformanceSettingsModalConnected } from "./components/connected/PerformanceSettingsModalConnected";
import { PluginsScreenConnected } from "./components/connected/PluginsScreenConnected";
import { PrivacySettingsModalConnected } from "./components/connected/PrivacySettingsModalConnected";
import { UefnUnsupportedDialogConnected } from "./components/connected/UefnUnsupportedDialogConnected";
import { UpdatesModalConnected } from "./components/connected/UpdatesModalConnected";
import { WorkspaceViewRequestModalConnected } from "./components/connected/WorkspaceViewRequestModalConnected";
import { ConsoleHeader } from "./components/ConsoleHeader";
import { GlobalStyles } from "./components/GlobalStyles";
import { ErrorBoundary } from "./ErrorBoundary";
import { startLongTaskObserver } from "./observability/longTasks";
import { bootStore } from "./state/bootStore";
import { history, store } from "./state/store";
import "./utils/monacoWorkers";

import type { CssProps } from "./theme/styles";

startLongTaskObserver();
void bootStore();

document.getElementsByTagName("html")[0].className = highDensityThemeClass;

const mainStyle: CssProps = {
  minHeight: "100%",
  width: "100%",
  display: "flex",
  flexDirection: "column",
};

const rootElement = document.getElementById("root")!;

createRoot(rootElement).render(
  <Provider store={store}>
    {/* useTransitions={false}: Redux is read via useSyncExternalStore, which
        React cannot render concurrently, so store writes during a transition
        restart it — a streaming page starves navigation indefinitely. */}
    <Router history={history as never} useTransitions={false}>
      <main css={mainStyle}>
        <GlobalStyles />
        <AppShellConnected>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </AppShellConnected>
        <ConfirmationDialogConnected />
        <LocalChangesBlockedDialogConnected />
        <UefnUnsupportedDialogConnected />
        <BottomOverlayDock
          banner={<AlertBannerConnected />}
          toast={<BackgroundProcessesToastConnected />}
        />
        <UpdatesModalConnected />
        <PluginsScreenConnected />
        <InstallPluginModalConnected />
        <WorkspaceViewRequestModalConnected />
        <ConsentDialogConnected />
        <PrivacySettingsModalConnected />
        <PerformanceSettingsModalConnected />
        <ConsoleHeader />
      </main>
    </Router>
  </Provider>
);

// Resize content if console is resized
window.api.onConsoleSetInset((_e, height) => {
  rootElement.style.bottom = `${height}px`;
});
