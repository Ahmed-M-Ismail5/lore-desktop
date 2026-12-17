// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ChevronDownIcon,
  ChevronUpIcon,
  Divider,
  IconButton,
  ProgressIndicator,
  themeVars,
} from "@epicgames/eds-react";
import { useCallback, useEffect, useState } from "react";

import type {
  IBackgroundProcess,
  IInitialStateType,
} from "@renderer/state/slices/backgroundProcessesSlice";
import type { CssProps } from "@renderer/theme/styles";

const containerStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[4],
};

const dividerStyle: CssProps = {
  height: themeVars.size.dimension.px[28],
};

const indicatorStyle: CssProps = {
  marginLeft: themeVars.size.dimension[6],
};

const buttonStyle: CssProps = {
  height: themeVars.size.dimension.px[24],
  width: themeVars.size.dimension.px[24],
};

export const ProcessMonitorConnected = () => {
  const [isExpanded, setIsExpanded] = useState<boolean>(true);
  const [processes, setProcesses] = useState<IBackgroundProcess[]>([]);

  useEffect(() => {
    const unsubscribe = window.api.onProcessesStateUpdate<IInitialStateType>(
      (state) => {
        setIsExpanded(state.isExpanded);
        setProcesses(state.processes);
      }
    );

    return unsubscribe;
  }, []);

  const toggleStack = useCallback(() => {
    window.api.setProcessMonitorExpandedInConsole(!isExpanded);
  }, [isExpanded]);

  return (
    <div css={containerStyle}>
      <Divider vertical css={dividerStyle} />
      {processes.length ? (
        <ProgressIndicator
          aria-label="processes-progress-indicator"
          variant="circular"
          css={indicatorStyle}
        />
      ) : null}
      <IconButton
        aria-label="processes-expand-collapse-button"
        css={buttonStyle}
        icon={
          isExpanded && processes.length ? (
            <ChevronUpIcon />
          ) : (
            <ChevronDownIcon />
          )
        }
        variant="ghost"
        onClick={toggleStack}
        disabled={!processes.length}
      />
    </div>
  );
};
