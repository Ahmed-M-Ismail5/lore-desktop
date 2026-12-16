// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// authLocalUserInfo/authUserInfo must keep withIdentityToken, because the load
// and create flows read the identity and session off the event it enables. The
// token itself is a bearer credential the UI never needs, and every view
// (plugins included) shares the renderer, so it is blanked before the event
// leaves main.
// "" is the SDK's own "not requested" value, so consumers already handle it.
export function redactLoreEvent(event: LoreEvent): LoreEvent {
  if (event.tag !== LoreEventTag.AUTH_USER_TOKEN || !event.data.token) {
    return event;
  }
  return { ...event, data: { ...event.data, token: "" } };
}
