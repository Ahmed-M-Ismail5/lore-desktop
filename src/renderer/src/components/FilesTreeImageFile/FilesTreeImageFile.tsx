// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  AlertBanner,
  EDSProvider,
  ImageSlashFilledIcon,
  Text,
  TrashIcon,
  highDensityThemeClass,
  themeVars,
} from "@epicgames/eds-react";
import { spacing } from "@renderer/theme/spacing";
import { buildImageProtocolUrl } from "@renderer/utils/buildImageProtocolUrl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";

const containerStyle: CssProps = {
  display: "flex",
  justifyContent: "center",
  alignItems: "center",
  flexGrow: 1,
  overflow: "hidden",
  marginBottom: spacing(2),
  backgroundColor: themeVars.color.background.default,
};

const imageStyle: CssProps = {
  maxWidth: "100%",
  maxHeight: "100%",
  width: "auto",
  height: "auto",
  objectFit: "contain",
};

const errorContainerStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  backgroundColor: themeVars.color.background.default,
};

const errorIconWrapperStyle: CssProps = {
  display: "flex",
  flex: 1,
  minHeight: 0,
  justifyContent: "center",
  alignItems: "center",
};

const errorIconStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const removedContainerStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
  gap: spacing(),
  flex: 1,
  backgroundColor: themeVars.color.background.default,
};

const removedIconStyle: CssProps = {
  color: themeVars.color.foreground.primary,
};

export interface IFilesTreeImageFileProps {
  repositoryPath: string;
  filePath: string;
  variant?: "theirs" | "mine" | "base";
  byteLength?: number;
  // When true, a failed image load is interpreted as the file being deleted
  // for this side of a conflict (the only realistic cause inside the
  // conflict viewer, where images are served via local protocol). Renders a
  // trash icon + "Image has been removed" message instead of the generic
  // load-error banner.
  showRemovedOnError?: boolean;
  onLoad?: () => void;
}

export const FilesTreeImageFile = ({
  repositoryPath,
  filePath,
  variant,
  byteLength,
  showRemovedOnError = false,
  onLoad,
}: IFilesTreeImageFileProps) => {
  const { t } = useTranslation();
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [repositoryPath, filePath, variant, byteLength]);

  const protocolUrl = useMemo(
    () => buildImageProtocolUrl(repositoryPath, filePath, variant, byteLength),
    [repositoryPath, filePath, variant, byteLength]
  );

  const handleError = useCallback(() => setHasError(true), []);

  if (hasError) {
    if (showRemovedOnError) {
      return (
        <div css={removedContainerStyle}>
          <TrashIcon size={16} css={removedIconStyle} />
          <Text variant="uiLG" color="primary">
            {t("filesTree.files.imageFile.removed")}
          </Text>
        </div>
      );
    }
    return (
      <div css={errorContainerStyle}>
        <EDSProvider themeClass={highDensityThemeClass}>
          <AlertBanner
            status="informational"
            message={t("filesTree.files.imageFile.loadError")}
          />
        </EDSProvider>
        <div css={errorIconWrapperStyle}>
          <ImageSlashFilledIcon size={32} css={errorIconStyle} />
        </div>
      </div>
    );
  }

  return (
    <div css={containerStyle}>
      <img
        css={imageStyle}
        alt={filePath}
        src={protocolUrl}
        onError={handleError}
        onLoad={onLoad}
      />
    </div>
  );
};
