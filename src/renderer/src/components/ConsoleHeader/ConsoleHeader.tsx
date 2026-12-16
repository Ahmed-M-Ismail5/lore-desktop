// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { TerminalIcon, themeVars } from "@epicgames/eds-react";
import { useResizable } from "@renderer/hooks/useResizable";
import { spacing } from "@renderer/theme/spacing";
import config from "@shared/config";
import { useCallback, useEffect, useRef, useState } from "react";

import { ProcessMonitorConnected } from "../connected/ProcessMonitorConnected";

import type { CssProps } from "@renderer/theme/styles";

const containerStyle: CssProps = {
  position: "fixed",
  left: 0,
  right: 0,
  zIndex: 2147483647,
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  padding: spacing(0, 1.5),
  height: config.consoleHeightMinimized,
  background: themeVars.color.neutral[100],
  borderTop: `1px solid ${themeVars.color.neutral[400]}`,
  "&:hover": {
    background: themeVars.color.neutral[300],
  },
};

const consoleHeaderStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flex: 1,
  cursor: "grab",
  "&[data-resizing]": {
    cursor: "grabbing",
  },
};

const terminalIconStyle: CssProps = {
  margin: themeVars.size.dimension[6],
};

export const ConsoleHeader = () => {
  const [inset, setInset] = useState<number>(config.consoleHeightMinimized);

  useEffect(() => {
    let received = false;
    let active = true;
    const unsubscribe = window.api.onConsoleSetInset((_e, height) => {
      received = true;
      setInset(height);
    });
    window.api
      .getConsoleInset()
      .then((height) => {
        if (active && !received) setInset(height);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const frameRef = useRef<number | null>(null);
  const pendingHeightRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
      }
    },
    []
  );

  // Main clamps the height and lays out the console view; send at most one
  // height per frame.
  const onResize = useCallback((height: number) => {
    pendingHeightRef.current = Math.round(height);
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      if (pendingHeightRef.current === null) return;
      window.api.setConsoleHeight(pendingHeightRef.current);
      pendingHeightRef.current = null;
    });
  }, []);

  const { handleRef: consoleRef, onPointerDown } = useResizable({
    axis: "vertical",
    edge: "start",
    measureFrom: "window",
    onResize,
  });

  const onDoubleClick = useCallback(() => {
    const isExpanded = inset > config.consoleHeightMinimized + 1;
    window.api.setConsoleHeight(
      isExpanded ? config.consoleHeightMinimized : config.consoleHeightMaximized
    );
  }, [inset]);

  return (
    <div
      css={containerStyle}
      style={{ bottom: inset - config.consoleHeightMinimized }}
    >
      <div
        ref={consoleRef}
        css={consoleHeaderStyle}
        onDoubleClick={onDoubleClick}
        onPointerDown={onPointerDown}
      >
        <TerminalIcon size={16} css={terminalIconStyle} />
      </div>
      <ProcessMonitorConnected />
    </div>
  );
};
