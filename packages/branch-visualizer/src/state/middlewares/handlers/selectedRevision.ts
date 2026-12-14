// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { applyEditorFocus } from "./focusRevision";
import { PlatformEventTag } from "../../../types/platformEvents";

import type { PlatformEventHandler } from "./types";
import type { PlatformEvent } from "../../../types/platformEvents";

export const handleSelectedRevision: PlatformEventHandler = (
  event,
  storeApi
) => {
  const platformEvent = event as PlatformEvent;
  if (platformEvent.tagName !== PlatformEventTag.SELECTED_REVISION) return;

  const { branchId, revisionId } = platformEvent.data;
  if (!branchId.trim()) return;

  applyEditorFocus(branchId, revisionId, storeApi);
};
