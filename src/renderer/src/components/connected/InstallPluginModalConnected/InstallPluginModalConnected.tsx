// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpFromBracketIcon,
  Button,
  EDSProvider,
  FolderCodeIcon,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ProgressIndicator,
  Text,
  themeVars,
  XButton,
} from "@epicgames/eds-react";
import {
  installStagedFiles,
  linkDevPlugin,
  stageAndInspectFiles,
  toBareErrorMessage,
} from "@renderer/state/actions/pluginsManagement";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { selectPluginInstallState } from "@renderer/state/selectors/pluginsScreenSelector";
import {
  closeInstallModal,
  removeStagedInstall,
  setInstallError,
} from "@renderer/state/slices/pluginsScreenSlice";
import { spacing } from "@renderer/theme/spacing";
import { ellipsisStyle } from "@renderer/theme/styles";
import { formatFileSize } from "@renderer/utils/formatFileSize";
import { memo, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { IStagedInstall } from "@renderer/state/slices/pluginsScreenSlice";
import type { CssProps } from "@renderer/theme/styles";
import type { DragEvent } from "react";

const contentStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(4),
};

const dropZoneStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: spacing(2),
  height: spacing(55),
  padding: spacing(4),
  border: `1px dashed ${themeVars.color.border.subtle}`,
  borderRadius: spacing(1),
  textAlign: "center",
};

const dropZoneActiveStyle: CssProps = {
  borderColor: themeVars.color.border.focus.default,
  backgroundColor: themeVars.color.background.elevated.medium,
};

const dropIconStyle: CssProps = {
  width: spacing(6),
  height: spacing(6),
  color: themeVars.color.foreground.secondary,
};

const dropHeadingStyle: CssProps = {
  display: "flex",
  alignItems: "baseline",
  flexWrap: "wrap",
  justifyContent: "center",
  gap: spacing(1),
};

const browseLinkStyle: CssProps = {
  textDecoration: "underline",
  padding: "0 !important",
  height: "auto !important",
  minHeight: "0 !important",
  font: "inherit !important",
};

const hintStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

// The column stretches its children, which would make this read as a primary
// action; the row keeps it label-width and centred under the drop zone.
const devLinkRowStyle: CssProps = {
  display: "flex",
  justifyContent: "center",
};

const stagedListStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(6),
};

const stagedRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
};

const stagedMainStyle: CssProps = {
  flex: 1,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  gap: spacing(1),
};

const stagedMetaStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const errorStyle: CssProps = {
  color: themeVars.color.foreground.critical,
};

const PICKER_FILTER_EXTENSIONS = ["zip"];

const stopDragDefault = (event: Event) => event.preventDefault();

interface StagedInstallRowProps {
  item: IStagedInstall;
  onRemove: (installId: string) => void;
}

const StagedInstallRow = memo(function StagedInstallRow({
  item,
  onRemove,
}: StagedInstallRowProps) {
  const { t } = useTranslation();

  const handleRemove = useCallback(() => {
    onRemove(item.installId);
  }, [onRemove, item.installId]);

  const removeButton = (
    <XButton
      size="sm"
      aria-label={t("plugins.install.remove", { file: item.fileName })}
      onClick={handleRemove}
    />
  );

  switch (item.status) {
    case "validating":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <Text variant="listMD" css={ellipsisStyle}>
              {item.fileName}
            </Text>
            <Text variant="listSM" css={stagedMetaStyle}>
              {t("plugins.install.phase.validating")}
            </Text>
          </div>
          {removeButton}
        </div>
      );
    case "invalid":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <Text variant="listMD" css={ellipsisStyle}>
              {item.fileName}
            </Text>
            <Text variant="listSM" css={errorStyle}>
              {item.error ?? ""}
            </Text>
          </div>
          {removeButton}
        </div>
      );
    case "staged":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <Text variant="listMD" css={ellipsisStyle}>
              {item.fileName}
            </Text>
            {item.pluginId && item.version && (
              <Text variant="listSM" css={stagedMetaStyle}>
                {item.existingVersion
                  ? t("plugins.install.readyReplaces", {
                      id: item.pluginId,
                      version: item.version,
                      existing: item.existingVersion,
                    })
                  : t("plugins.install.ready", {
                      id: item.pluginId,
                      version: item.version,
                    })}
              </Text>
            )}
            {item.size !== null && (
              <Text variant="listSM" css={stagedMetaStyle}>
                {formatFileSize(item.size)}
              </Text>
            )}
          </div>
          {removeButton}
        </div>
      );
    case "refused":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <Text variant="listMD" css={ellipsisStyle}>
              {item.fileName}
            </Text>
            <Text variant="listSM" css={errorStyle}>
              {t(item.error ?? "plugins.install.refused")}
            </Text>
          </div>
          {removeButton}
        </div>
      );
    case "installing":
      // Only extraction reports a real percentage; every other phase is an
      // indeterminate bar so the user is never shown a frozen number.
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <ProgressIndicator
              variant="linear"
              label={t("plugins.install.installingFile", {
                file: item.fileName,
              })}
              value={item.phase === "extracting" ? item.percent : undefined}
            />
            {item.phase && item.phase !== "done" && (
              <Text variant="listSM" css={stagedMetaStyle}>
                {t(`plugins.install.phase.${item.phase}`)}
              </Text>
            )}
          </div>
        </div>
      );
    case "failed":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <ProgressIndicator
              variant="linear"
              label={item.fileName}
              value={item.percent}
              error={t("plugins.install.error", { error: item.error ?? "" })}
            />
          </div>
          {removeButton}
        </div>
      );
    case "installed":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <ProgressIndicator
              variant="linear"
              label={item.fileName}
              value={100}
            />
            <Text variant="listSM" css={stagedMetaStyle}>
              {t("plugins.install.installed")}
            </Text>
          </div>
        </div>
      );
    case "cancelled":
      return (
        <div css={stagedRowStyle} data-testid="staged-install-row">
          <div css={stagedMainStyle}>
            <Text variant="listMD" css={ellipsisStyle}>
              {item.fileName}
            </Text>
            <Text variant="listSM" css={stagedMetaStyle}>
              {t("plugins.install.cancelled")}
            </Text>
          </div>
          {removeButton}
        </div>
      );
  }
});

export const InstallPluginModalConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { open, items, running, error } = useAppSelector(
    selectPluginInstallState
  );
  const [dragOver, setDragOver] = useState(false);

  const canInstall = !running && items.some((item) => item.status === "staged");

  // Also the handler for backdrop click, Escape and the X: none of them may
  // abandon a queue that is still running in the main process.
  const handleClose = useCallback(() => {
    if (!running) dispatch(closeInstallModal());
  }, [dispatch, running]);

  // A drop that misses the zone would otherwise make Chromium navigate the
  // window to the file.
  useEffect(() => {
    if (!open) return;
    document.addEventListener("dragover", stopDragDefault);
    document.addEventListener("drop", stopDragDefault);
    return () => {
      document.removeEventListener("dragover", stopDragDefault);
      document.removeEventListener("drop", stopDragDefault);
    };
  }, [open]);

  const handleBrowse = useCallback(async () => {
    let result;
    try {
      result = await window.api.openFile({
        filters: [
          {
            name: t("plugins.install.filter"),
            extensions: PICKER_FILTER_EXTENSIONS,
          },
        ],
      });
    } catch (error) {
      dispatch(setInstallError(toBareErrorMessage(error)));
      return;
    }

    if (result.canceled || !result.path) return;

    dispatch(
      stageAndInspectFiles([
        {
          installId: crypto.randomUUID(),
          path: result.path,
          fileName: result.path.split(/[\\/]/).pop() ?? result.path,
          size: null,
          origin: "picker",
        },
      ])
    );
  }, [dispatch, t]);

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (!running) setDragOver(true);
    },
    [running]
  );

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragOver(false);
      if (running) return;

      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      dispatch(
        stageAndInspectFiles(
          files.map((file) => ({
            installId: crypto.randomUUID(),
            path: window.electron.webUtils.getPathForFile(file),
            fileName: file.name,
            size: file.size,
            origin: "drop",
          }))
        )
      );
    },
    [dispatch, running]
  );

  const handleInstall = useCallback(() => {
    dispatch(installStagedFiles());
  }, [dispatch]);

  // No argument: main owns the folder dialog. A rejection lands in
  // install.error and shows through the inline error below.
  const handleLinkDev = useCallback(() => {
    dispatch(linkDevPlugin());
  }, [dispatch]);

  const handleRemove = useCallback(
    (installId: string) => {
      dispatch(removeStagedInstall(installId));
    },
    [dispatch]
  );

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label={t("plugins.aria.installModal")}
        isOpen={open}
        width={640}
        onOpenChange={handleClose}
      >
        <ModalHeader
          eyebrow={t("plugins.install.title")}
          closeLabel={t("plugins.aria.installModalClose")}
          close={handleClose}
        />
        <ModalContent css={contentStyle}>
          <div
            role="region"
            aria-label={t("plugins.aria.dropZone")}
            data-testid="install-plugin-drop-zone"
            data-drag-over={dragOver || undefined}
            css={[dropZoneStyle, dragOver && dropZoneActiveStyle]}
            onDragEnter={handleDragOver}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <ArrowUpFromBracketIcon css={dropIconStyle} />
            <Text variant="headingMD" css={dropHeadingStyle}>
              {t("plugins.install.dropHeading")}
              <Button
                variant="ghost"
                size="sm"
                css={browseLinkStyle}
                disabled={running}
                onClick={handleBrowse}
                data-testid="install-plugin-browse"
              >
                {t("plugins.install.dropBrowse")}
              </Button>
            </Text>
            <Text variant="paragraphMD" css={hintStyle}>
              {t("plugins.install.dropHint")}
            </Text>
          </div>
          <div css={devLinkRowStyle}>
            <Button
              variant="outline"
              icon={<FolderCodeIcon />}
              disabled={running}
              onClick={handleLinkDev}
              data-testid="install-plugin-link-dev"
            >
              {t("plugins.linkDev")}
            </Button>
          </div>
          {items.length > 0 && (
            <div css={stagedListStyle} data-testid="staged-install-list">
              {items.map((item) => (
                <StagedInstallRow
                  key={item.installId}
                  item={item}
                  onRemove={handleRemove}
                />
              ))}
            </div>
          )}
          {error && (
            <Text
              variant="paragraphSM"
              css={errorStyle}
              data-testid="install-plugin-error"
            >
              {t("plugins.install.error", { error })}
            </Text>
          )}
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={handleClose} disabled={running}>
              {t("cancel")}
            </Button>
          }
          submitButton={
            <Button
              variant="cta"
              onClick={handleInstall}
              disabled={!canInstall}
              data-testid="install-plugin-install"
            >
              {t("plugins.install.install")}
            </Button>
          }
        />
      </Modal>
    </EDSProvider>
  );
};
