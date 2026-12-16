// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ObservabilityConsentChoice } from "./observability";

export type AppSettings = {
  width?: number;
  height?: number;
  isMaximized?: boolean;
  fileBrowserSidebarWidth?: number;
  pluginsScreenSidebarWidth?: number;
  pendingUpdateVersion?: string;
  observabilityConsent?: ObservabilityConsentChoice;
  observabilityDataListVersion?: number;
  performanceSharedStorePath?: string;
  performanceUseBackgroundService?: boolean;
};

export type RuntimeSettings = {
  token?: string;
  pluginDevPath?: string[];
};
