// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ElectronBridge } from "./electronBridge";
import type { Api } from "./index";

declare global {
  interface Window {
    electron: ElectronBridge;
    api: Api;
  }
}
