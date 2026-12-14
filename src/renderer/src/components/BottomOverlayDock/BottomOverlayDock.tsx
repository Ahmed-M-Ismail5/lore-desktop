// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { zIndexes } from "@epicgames/eds-react";
import { breakpoints } from "@renderer/theme/breakpoints";
import { spacing } from "@renderer/theme/spacing";

import type { CssProps } from "@renderer/theme/styles";
import type { ReactNode } from "react";

// One positioned layer for the bottom overlays, so the banner is laid out in
// the space the toast stack leaves instead of on top of it. Narrow windows
// stack the banner above the toasts; from `sm` up they sit side by side.
export const dockStyle: CssProps = {
  position: "absolute",
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: zIndexes.snackbar,
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  // The dock spans the window width; only its contents should take clicks.
  pointerEvents: "none",
  [breakpoints.sm]: {
    flexDirection: "row",
    alignItems: "flex-end",
  },
};

const slotContentStyle: CssProps = {
  "& > *": {
    pointerEvents: "auto",
  },
};

export const bannerSlotStyle: CssProps = {
  ...slotContentStyle,
  flex: "1 1 0",
  minWidth: 0,
  display: "flex",
  justifyContent: "center",
  // Symmetric so the banner stays centred when no toast is shown, while still
  // keeping it off the toast stack and the window edge.
  paddingInline: spacing(2),
  // Keeps the banner's former width cap (half the window) on wide windows.
  [breakpoints.sm]: {
    "& > *": {
      maxWidth: "50vw",
    },
  },
};

export const toastSlotStyle: CssProps = {
  ...slotContentStyle,
  flex: "0 0 auto",
  display: "flex",
  justifyContent: "flex-end",
};

export function BottomOverlayDock({
  banner,
  toast,
}: {
  banner: ReactNode;
  toast: ReactNode;
}) {
  return (
    <div css={dockStyle} data-testid="bottom-overlay-dock">
      <div css={bannerSlotStyle} data-testid="bottom-overlay-banner-slot">
        {banner}
      </div>
      <div css={toastSlotStyle} data-testid="bottom-overlay-toast-slot">
        {toast}
      </div>
    </div>
  );
}
