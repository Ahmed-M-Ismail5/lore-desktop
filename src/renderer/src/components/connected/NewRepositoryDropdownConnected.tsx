// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  ChevronDownIcon,
  EDSProvider,
  ExclamationTriangleFilledIcon,
  highDensityThemeClass,
  Menu,
  MenuItem,
  MenuSection,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  PlusIcon,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { selectHasRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { runtimeSettings } from "@renderer/utils/runtimeSettings";
import {
  getErrorMessage,
  isMissingRepositoryMetadataError,
  isRepositoryCheckInconclusiveError,
  isUefnUnsupportedError,
} from "@shared/loreErrors";
import { use, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

const splitStyle: CssProps = {
  display: "flex",
};

const buttonStyle: CssProps = {
  borderTopRightRadius: 0,
  borderBottomRightRadius: 0,
};

const dropdownStyle: CssProps = {
  borderTopLeftRadius: 0,
  borderBottomLeftRadius: 0,
  borderLeft: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.foreground.inverse}`,
};

const errorContentStyle: CssProps = {
  display: "flex",
  alignItems: "flex-start",
  gap: spacing(2),
};

interface Props {
  onCreateNew: () => void;
  onClone: () => void;
  onImported?: () => void;
}

// checkFailed: the SDK check timed out or errored rather than confirming the
// folder isn't a repository, so retrying the same path may succeed — the
// folder picker doesn't need to run again.
type ImportFailureReason = "notRepository" | "checkFailed" | "other";

interface ImportFailure {
  path: string;
  reason: ImportFailureReason;
}

function getImportFailureReason(
  message: string | undefined
): ImportFailureReason {
  if (isRepositoryCheckInconclusiveError(message)) return "checkFailed";
  if (isMissingRepositoryMetadataError(message)) return "notRepository";
  return "other";
}

export function NewRepositoryDropdownConnected({
  onCreateNew,
  onClone,
  onImported,
}: Props) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { token } = use(runtimeSettings);
  const [importFailure, setImportFailure] = useState<ImportFailure | null>(
    null
  );
  // Render-time safety net: uefnDialogMiddleware opens the UEFN dialog before
  // this component's .unwrap() catch runs, so gating the generic dialog on it
  // guarantees the two never stack even if the catch guard below races.
  const isUefnDialogOpen = useAppSelector((state) => state.uefnDialog.open);
  const hasRemotes = useAppSelector(selectHasRemoteServers);
  const lastUsedLocation = useAppSelector(
    (state) => state.global.lastUsedRepositoryLocation
  );

  const attemptImport = useCallback(
    async (path: string) => {
      try {
        await dispatch(
          loreLoadRepository({
            path,
            authToken: token,
            forceCheckAuth: true,
            showProgress: true,
            activate: false,
            isImport: true,
            operation: openRepositoryOperation("user", false),
          })
        ).unwrap();
        setImportFailure(null);
        onImported?.();
      } catch (error) {
        // Per-repository ordering can now lose this to a newer load of the
        // same path — the import still succeeded, so skip the generic dialog.
        if (isCancellation(error)) {
          onImported?.();
          return;
        }
        // UEFN gets its own dialog (via middleware); skip the generic one.
        // getErrorMessage is required because .unwrap() rejects with a
        // SerializedError, not an Error instance.
        const message = getErrorMessage(error);
        if (isUefnUnsupportedError(message)) {
          return;
        }
        setImportFailure({
          path,
          reason: getImportFailureReason(message),
        });
      }
    },
    [token, onImported, dispatch]
  );

  const handleImport = useCallback(async () => {
    // Open the picker at the same default as create/clone, not wherever the OS
    // last browsed.
    const defaultPath =
      lastUsedLocation || (await window.api.getDefaultRepositoryLocation());
    const result = await window.api.openDirectory(
      "existing-repository",
      defaultPath
    );
    if (result.canceled || !result.path) return;
    await attemptImport(result.path);
  }, [attemptImport, lastUsedLocation]);

  const handleRetry = useCallback(() => {
    if (importFailure) void attemptImport(importFailure.path);
  }, [attemptImport, importFailure]);

  const handleCloseError = useCallback(() => setImportFailure(null), []);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) handleCloseError();
    },
    [handleCloseError]
  );

  const isRetryable = importFailure?.reason === "checkFailed";
  const importFailureTitle =
    importFailure?.reason === "checkFailed"
      ? t("repositories.importError.checkFailedTitle")
      : importFailure?.reason === "notRepository"
        ? t("repositories.importError.notRepositoryTitle")
        : t("repositories.importError.title");
  const importFailureMessage =
    importFailure?.reason === "checkFailed"
      ? t("repositories.importError.checkFailedMessage")
      : importFailure?.reason === "notRepository"
        ? t("repositories.importError.notRepositoryMessage")
        : t("repositories.importError.message");

  return (
    <>
      <div css={splitStyle}>
        <Button
          variant="cta"
          size="md"
          icon={<PlusIcon />}
          css={buttonStyle}
          onClick={onCreateNew}
        >
          {t("repositories.button.newRepository")}
        </Button>
        <Menu
          trigger={
            <Button
              variant="cta"
              size="md"
              icon={<ChevronDownIcon />}
              css={dropdownStyle}
              aria-label="New repository options"
            />
          }
        >
          <MenuSection>
            <MenuItem id="import-repository" onAction={handleImport}>
              {t("repositories.menu.importRepository")}
            </MenuItem>
            <MenuItem
              id="clone-repository"
              onAction={onClone}
              disabled={!hasRemotes}
            >
              <Tooltip
                label={t("clone.noRemoteHint")}
                disabled={hasRemotes}
                side="top"
              >
                <span>{t("repositories.menu.cloneRepository")}</span>
              </Tooltip>
            </MenuItem>
          </MenuSection>
        </Menu>
      </div>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Modal
          aria-label="import-error-dialog"
          isOpen={importFailure !== null && !isUefnDialogOpen}
          width={640}
          onOpenChange={handleOpenChange}
        >
          <ModalHeader
            eyebrow={importFailureTitle}
            closeLabel="close-import-error-dialog"
            close={handleCloseError}
          />
          <ModalContent>
            <div css={errorContentStyle}>
              <ExclamationTriangleFilledIcon color="warning" size={20} />
              <Text variant="paragraphSM">{importFailureMessage}</Text>
            </div>
          </ModalContent>
          <ModalFooter
            submitButton={
              isRetryable ? (
                <Button variant="cta" onClick={handleRetry}>
                  {t("repositories.importError.retry")}
                </Button>
              ) : (
                <Button variant="cta" onClick={handleCloseError}>
                  {t("ok")}
                </Button>
              )
            }
          />
        </Modal>
      </EDSProvider>
    </>
  );
}
