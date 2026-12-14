// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  EDSProvider,
  ExclamationTriangleFilledIcon,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalHeader,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import { loreFileReset } from "@renderer/state/actions/loreFileReset";
import { loreRevisionSync } from "@renderer/state/actions/loreRevisionSync";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryRepositoryPathSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { closeLocalChangesDialog } from "@renderer/state/slices/localChangesDialogSlice";
import { spacing } from "@renderer/theme/spacing";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { toRepositoryFullPath } from "@renderer/utils/toRepositoryRelativePaths";
import { getErrorMessage } from "@shared/loreErrors";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";

const bodyStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(2),
};

const headerRowStyle: CssProps = {
  display: "flex",
  alignItems: "flex-start",
  gap: spacing(1.5),
};

const iconStyle: CssProps = {
  flexShrink: 0,
  marginTop: "2px",
};

const listStyle: CssProps = {
  margin: 0,
  padding: spacing(1.5, 2),
  listStyle: "none",
  maxHeight: "240px",
  overflowY: "auto",
  borderRadius: themeVars.size.dimension[4],
  backgroundColor: themeVars.color.background.fill.subtle.default,
  border: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.border.subdued}`,
  display: "flex",
  flexDirection: "column",
  gap: spacing(0.5),
};

const pathItemStyle: CssProps = {
  fontFamily: "monospace",
  wordBreak: "break-all",
};

const footerStyle: CssProps = {
  display: "flex",
  justifyContent: "flex-end",
  gap: spacing(1),
  padding: spacing(2, 3),
  borderTop: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.border.subdued}`,
};

export const LocalChangesBlockedDialogConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const pending = useAppSelector((state) => state.localChangesDialog.pending);
  const currentRepositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const [isResetting, setIsResetting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isStale =
    pending !== null &&
    Boolean(currentRepositoryPath) &&
    pending.repositoryPath !== currentRepositoryPath;

  useEffect(() => {
    if (isStale) {
      dispatch(closeLocalChangesDialog());
    }
  }, [isStale, dispatch]);

  useEffect(() => {
    setActionError(null);
    setIsResetting(false);
  }, [pending]);

  const handleClose = useCallback(() => {
    if (isResetting) return;
    setActionError(null);
    dispatch(closeLocalChangesDialog());
  }, [dispatch, isResetting]);

  const handleOpenChange = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) handleClose();
    },
    [handleClose]
  );

  const handleResetAndRetry = useCallback(async () => {
    if (!pending || isResetting) return;
    setIsResetting(true);
    setActionError(null);

    const { repositoryId, repositoryPath, blockingPaths, retry } = pending;
    const fullPaths = blockingPaths.map((relativePath) =>
      toRepositoryFullPath(repositoryPath, relativePath)
    );

    try {
      await dispatch(
        loreFileReset({
          repositoryId,
          repositoryPath,
          paths: fullPaths,
          showProgress: true,
        })
      ).unwrap();
    } catch (error) {
      setIsResetting(false);
      setActionError(getErrorMessage(error) ?? String(error));
      return;
    }

    dispatch(closeLocalChangesDialog());
    setIsResetting(false);

    if (retry.kind === "branchSwitch") {
      const operation = openOperation("switchBranch", "user");
      try {
        await dispatch(
          loreBranchSwitch({
            repositoryId: retry.repositoryId,
            repositoryPath: retry.repositoryPath,
            branch: retry.branch,
            force: retry.force,
            showProgress: true,
            operation: toOperationRef(operation),
          })
        ).unwrap();
        operation.settle("ok");
      } catch (error) {
        operation.settle(isCancellation(error) ? "cancelled" : "error");
        console.error(getErrorMessage(error) ?? String(error));
      }
      return;
    }

    const operation = openOperation("sync", "user");
    try {
      await dispatch(
        loreRevisionSync({
          repositoryId: retry.repositoryId,
          repositoryPath: retry.repositoryPath,
          revision: retry.revision,
          branchId: retry.branchId,
          force: retry.force,
          reset: retry.reset,
          viewRules: retry.viewRules,
          showProgress: true,
          operation: toOperationRef(operation),
        })
      ).unwrap();
      operation.settle("ok");
    } catch (error) {
      operation.settle(isCancellation(error) ? "cancelled" : "error");
      console.error(getErrorMessage(error) ?? String(error));
    }
  }, [dispatch, isResetting, pending]);

  if (!pending || isStale) return null;

  const { retry, blockingPaths, hasMoreBlockingPaths } = pending;
  const dialogTitle =
    retry.kind === "branchSwitch"
      ? t("localChangesBlocked.dialog.title.branchSwitch")
      : t("localChangesBlocked.dialog.title.sync");
  const dialogMessage =
    retry.kind === "branchSwitch"
      ? hasMoreBlockingPaths
        ? t("localChangesBlocked.dialog.message.branchSwitchOverflow", {
            branch: retry.branch,
            count: blockingPaths.length,
          })
        : t("localChangesBlocked.dialog.message.branchSwitch", {
            branch: retry.branch,
            count: blockingPaths.length,
          })
      : hasMoreBlockingPaths
        ? t("localChangesBlocked.dialog.message.syncOverflow", {
            count: blockingPaths.length,
          })
        : t("localChangesBlocked.dialog.message.sync", {
            count: blockingPaths.length,
          });

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label={dialogTitle}
        isOpen
        width={640}
        onOpenChange={handleOpenChange}
      >
        <ModalHeader
          eyebrow={dialogTitle}
          closeLabel={t("close")}
          close={handleClose}
        />
        <ModalContent>
          <div css={bodyStyle}>
            <div css={headerRowStyle}>
              <ExclamationTriangleFilledIcon
                color="warning"
                size={20}
                css={iconStyle}
              />
              <Text variant="paragraphSM">{dialogMessage}</Text>
            </div>
            <ul
              css={listStyle}
              aria-label={t("localChangesBlocked.dialog.filesLabel")}
            >
              {blockingPaths.map((filePath) => (
                <li key={filePath} css={pathItemStyle}>
                  <Text variant="paragraphXS">{filePath}</Text>
                </li>
              ))}
            </ul>
            {hasMoreBlockingPaths && (
              <Text variant="paragraphXS" color="secondary">
                {t("localChangesBlocked.dialog.moreFiles")}
              </Text>
            )}
            <Text variant="paragraphXS" color="critical">
              {t("localChangesBlocked.dialog.resetWarning")}
            </Text>
            {actionError && (
              <Text variant="paragraphSM" color="critical" role="alert">
                {actionError}
              </Text>
            )}
          </div>
        </ModalContent>
        <div css={footerStyle}>
          <Button variant="solid" onClick={handleClose} disabled={isResetting}>
            {t("cancel")}
          </Button>
          <Button
            variant="critical"
            onClick={() => void handleResetAndRetry()}
            disabled={isResetting}
          >
            {isResetting
              ? t("localChangesBlocked.dialog.resetting")
              : t("localChangesBlocked.dialog.resetButton")}
          </Button>
        </div>
      </Modal>
    </EDSProvider>
  );
};
