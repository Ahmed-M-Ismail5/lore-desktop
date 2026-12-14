// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { attachGraphLayoutWorkerHost } from "./graphLayoutWorkerHost";

attachGraphLayoutWorkerHost(
  self as unknown as Parameters<typeof attachGraphLayoutWorkerHost>[0]
);
