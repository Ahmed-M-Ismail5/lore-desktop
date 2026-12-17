// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Toggle, themeVars } from "@epicgames/eds-react";
import { memo, type CSSProperties, type JSX } from "react";

import { useBranchExplorerTranslation } from "../i18n";

const containerStyle: CSSProperties = {
  flexShrink: 0,
  padding: "8px 12px",
  background: themeVars.color.background.default,
};

export interface RemoteBranchesControlProps {
  readonly remoteEnabled: boolean;
  readonly onSetRemoteEnabled: (enabled: boolean) => void;
}

export const RemoteBranchesControl = memo(function RemoteBranchesControl({
  remoteEnabled,
  onSetRemoteEnabled,
}: RemoteBranchesControlProps): JSX.Element {
  const { t } = useBranchExplorerTranslation();
  return (
    <div style={containerStyle}>
      <Toggle
        size="sm"
        label={t("sidebar.remoteBranches")}
        selected={remoteEnabled}
        onChange={onSetRemoteEnabled}
      />
    </div>
  );
});
