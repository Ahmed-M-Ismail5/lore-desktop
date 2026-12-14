// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { AlertBanner, themeVars } from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { removeAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import { spacing } from "@renderer/theme/spacing";
import { memo, useCallback, useEffect, useState } from "react";

import type { IAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import type { CssProps } from "@renderer/theme/styles";

const FADE_DURATION_MS = 200;

// Positioned by BottomOverlayDock; minWidth lets long messages wrap in its slot.
export const alertBannerContainerStyle: CssProps = {
  display: "flex",
  flexDirection: "column-reverse",
  minWidth: 0,
};

export const bannerStyle: CssProps = {
  marginBottom: themeVars.size.dimension[8],
  // Balance the left inset against the absolutely-positioned close button.
  paddingLeft: spacing(4),
  // EDS gives the banner's content row no min-width, so an unbroken path or
  // token would hold it wider than the dock slot instead of wrapping.
  overflowWrap: "anywhere",
  "& > *": {
    minWidth: 0,
  },
};

export const fadeStyle: CssProps = {
  minWidth: 0,
  maxWidth: "100%",
  transition: `opacity ${FADE_DURATION_MS}ms ease-in-out`,
};

const fadeOutStyle: CssProps = {
  opacity: 0,
};

const AlertBannerItem = memo(function AlertBannerItem({
  alert,
}: {
  alert: IAlertBanner;
}) {
  const dispatch = useAppDispatch();
  const { id, autoDismissMs } = alert;
  const [isClosing, setIsClosing] = useState(false);

  const handleClose = useCallback(() => setIsClosing(true), []);

  // After autoDismissMs, start the fade-out (does not remove yet).
  useEffect(() => {
    if (!autoDismissMs) return;
    const timer = setTimeout(() => setIsClosing(true), autoDismissMs);
    return () => clearTimeout(timer);
  }, [autoDismissMs]);

  // Once fading, remove from the store after the transition completes.
  useEffect(() => {
    if (!isClosing) return;
    const timer = setTimeout(
      () => dispatch(removeAlertBanner(id)),
      FADE_DURATION_MS
    );
    return () => clearTimeout(timer);
  }, [isClosing, dispatch, id]);

  return (
    <div css={[fadeStyle, isClosing && fadeOutStyle]}>
      <AlertBanner
        css={bannerStyle}
        message={alert.message}
        status={alert.status}
        link={alert.link}
        isDismissable
        closeLabel={`close-alert-${id}`}
        onClose={handleClose}
      />
    </div>
  );
});

export const AlertBannerConnected = () => {
  const alerts = useAppSelector((state) => state.alertBanners.alerts);

  if (alerts.length === 0) return null;

  return (
    <div css={alertBannerContainerStyle}>
      {alerts.map((alert) => (
        <AlertBannerItem key={alert.id} alert={alert} />
      ))}
    </div>
  );
};
