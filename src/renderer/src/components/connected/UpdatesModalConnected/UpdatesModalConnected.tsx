// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpRightFromSquareIcon,
  Button,
  EDSProvider,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Text,
  ProgressIndicator,
  ExclamationCircleIcon,
  CheckCircleIcon,
  themeVars,
} from "@epicgames/eds-react";
import { LegalDocumentModalConnected } from "@renderer/components/connected/LegalDocumentModalConnected";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  closeUpdatesModal,
  setIsCheckingForUpdates,
} from "@renderer/state/slices/updatesSlice";
import { spacing } from "@renderer/theme/spacing";
import { changelogGroups } from "@renderer/utils/changelogGroups";
import config from "@shared/config";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";

const contentWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: themeVars.size.dimension[16],
  padding: spacing(2),
};

const sectionStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: themeVars.size.dimension[8],
};

const sectionHeaderStyle: CssProps = {
  marginBottom: themeVars.size.dimension[4],
};

const sectionDividerStyle: CssProps = {
  height: "1px",
  backgroundColor: themeVars.color.border.subtle,
  margin: spacing(3, 0),
};

const rowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: themeVars.size.dimension[12],
};

const statusBoxStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[8],
  width: "100%",
};

const statusContainerStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[8],
};

const errorBoxStyle: CssProps = {
  ...statusBoxStyle,
  overflow: "hidden",
};

const errorTextStyle: CssProps = {
  minWidth: 0,
  wordBreak: "break-all",
};

const progressBoxStyle: CssProps = {
  ...statusBoxStyle,
  flexDirection: "column",
  alignItems: "flex-start",
};

const modalContentStyle: CssProps = {
  maxHeight: "60vh",
  overflowY: "auto",
};

const legalButtonsRowStyle: CssProps = {
  display: "flex",
  flexWrap: "wrap",
  gap: themeVars.size.dimension[8],
};

const progressIndicatorStyle: CssProps = {
  width: "100%",
};

const changelogScrollStyle: CssProps = {
  maxHeight: "130px",
  overflowY: "scroll",
  // min-height: 0 prevents flex children from ignoring overflow constraints
  minHeight: 0,
  display: "flex",
  flexDirection: "column",
  gap: themeVars.size.dimension[8],
};

const changelogListStyle: CssProps = {
  margin: 0,
  paddingLeft: themeVars.size.dimension[20],
  display: "flex",
  flexDirection: "column",
  gap: themeVars.size.dimension[8],
};

const changelogGroupStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: themeVars.size.dimension[4],
};

const changelogSubheadingStyle: CssProps = {
  marginTop: themeVars.size.dimension[4],
  marginBottom: themeVars.size.dimension[2],
};

const ChangelogGroup = ({
  heading,
  items,
}: {
  heading?: string;
  items: string[];
}) => {
  if (items.length === 0) return null;
  return (
    <div css={changelogGroupStyle}>
      {heading ? (
        <Text
          variant="uiSMBold"
          color="secondary"
          css={changelogSubheadingStyle}
        >
          {heading}
        </Text>
      ) : null}
      <ul css={changelogListStyle}>
        {items.map((item, index) => (
          <li key={index}>
            <Text variant="uiMD" color="secondary">
              {item}
            </Text>
          </li>
        ))}
      </ul>
    </div>
  );
};

export const UpdatesModalConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const open = useAppSelector((state) => state.updates.modal.open);
  const { currentVersion, updateStatus, isCheckingForUpdates, changelog } =
    useAppSelector((state) => state.updates);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [mitLicenseOpen, setMitLicenseOpen] = useState(false);

  const handleClose = useCallback(() => {
    dispatch(closeUpdatesModal());
  }, [dispatch]);

  const handleOpenLicenses = useCallback(() => setLicensesOpen(true), []);
  const handleCloseLicenses = useCallback(() => setLicensesOpen(false), []);
  const handleOpenNotice = useCallback(() => setNoticeOpen(true), []);
  const handleCloseNotice = useCallback(() => setNoticeOpen(false), []);
  const handleOpenMitLicense = useCallback(() => setMitLicenseOpen(true), []);
  const handleCloseMitLicense = useCallback(() => setMitLicenseOpen(false), []);
  const handleOpenPrivacyPolicy = useCallback(() => {
    window.open(config.urls.privacyPolicy, "_blank");
  }, []);

  const handleCheckForUpdates = useCallback(async () => {
    dispatch(setIsCheckingForUpdates(true));
    try {
      await window.api.checkForUpdates();
    } catch (error) {
      console.error("Failed to check for updates:", error);
    }
  }, [dispatch]);

  const handleDownloadUpdate = useCallback(async () => {
    try {
      await window.api.downloadUpdate();
    } catch (error) {
      console.error("Failed to download update:", error);
    }
  }, []);

  const handleInstallUpdate = useCallback(async () => {
    try {
      await window.api.installUpdate();
    } catch (error) {
      console.error("Failed to install update:", error);
    }
  }, []);

  const renderUpdateStatus = () => {
    const { status, version, percent, error } = updateStatus;

    switch (status) {
      case "checking":
        return (
          <div css={statusBoxStyle}>
            <ProgressIndicator
              label={t("updates.checking")}
              valueFormatter={() => null}
            />
          </div>
        );
      case "available":
        return (
          <div css={statusContainerStyle}>
            <Text variant="uiSM" color="secondary">
              {t("updates.available", { version })}
            </Text>
          </div>
        );
      case "downloading":
        return (
          <div css={progressBoxStyle}>
            <Text variant="uiSM" color="secondary">
              {t("updates.downloading")}
            </Text>
            <ProgressIndicator
              value={percent}
              valueFormatter={(val) => `${val}%`}
              css={progressIndicatorStyle}
            />
          </div>
        );
      case "ready":
        return (
          <div css={statusBoxStyle}>
            <CheckCircleIcon size={16} color="success" />
            <Text variant="uiSM" color="success">
              {t("updates.ready", { version })}
            </Text>
          </div>
        );
      case "not-available":
        return (
          <div css={statusContainerStyle}>
            <Text variant="uiSM" color="secondary">
              {t("updates.notAvailable")}
            </Text>
          </div>
        );
      case "error":
        return (
          <div css={errorBoxStyle}>
            <ExclamationCircleIcon size={16} color="critical" />
            <Text variant="uiSM" color="critical" css={errorTextStyle}>
              {t("updates.error", { error })}
            </Text>
          </div>
        );
      default:
        return null;
    }
  };

  const latestEntry = changelog[0];

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label="updates-modal"
        width={640}
        isOpen={open}
        onOpenChange={handleClose}
      >
        <ModalHeader
          eyebrow={t("updates.title")}
          closeLabel="close-updates-modal"
          close={handleClose}
        />
        <ModalContent css={modalContentStyle}>
          <div css={contentWrapperStyle}>
            <div css={sectionStyle}>
              <Text variant="headingSM" css={sectionHeaderStyle}>
                {t("updates.version.title")}
              </Text>
              <div css={rowStyle}>
                <Text variant="uiMD" color="secondary">
                  {t("updates.version.current")}
                </Text>
                <Text variant="uiMD">{currentVersion || t("unknown")}</Text>
              </div>
            </div>
            <div css={sectionDividerStyle} />
            <div css={sectionStyle}>
              <Text variant="headingSM" css={sectionHeaderStyle}>
                {t("updates.title")}
              </Text>
              {updateStatus.status !== "idle" && renderUpdateStatus()}
              {latestEntry ? (
                <div css={changelogScrollStyle}>
                  {changelogGroups(latestEntry, {
                    features: t("updates.changelog.features"),
                    fixes: t("updates.changelog.fixes"),
                    upgradeNotes: t("updates.changelog.upgradeNotes"),
                  }).map((group, index) => (
                    <ChangelogGroup
                      key={group.heading ?? index}
                      heading={group.heading}
                      items={group.items}
                    />
                  ))}
                </div>
              ) : (
                updateStatus.status === "idle" && (
                  <Text variant="uiSM" color="secondary">
                    {t("updates.idle")}
                  </Text>
                )
              )}
            </div>
            <div css={sectionDividerStyle} />
            <div css={sectionStyle}>
              <Text variant="headingSM" css={sectionHeaderStyle}>
                {t("legal.section.title")}
              </Text>
              <div css={legalButtonsRowStyle}>
                <Button variant="outline" onClick={handleOpenNotice}>
                  {t("legal.viewNotice")}
                </Button>
                <Button variant="outline" onClick={handleOpenMitLicense}>
                  {t("legal.viewMitLicense")}
                </Button>
                <Button variant="outline" onClick={handleOpenLicenses}>
                  {t("legal.viewLicenses")}
                </Button>
                <Button
                  variant="outline"
                  onClick={handleOpenPrivacyPolicy}
                  icon={<ArrowUpRightFromSquareIcon size={14} />}
                  iconPosition="end"
                >
                  {t("legal.viewPrivacyPolicy")}
                </Button>
              </div>
            </div>
          </div>
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={handleClose}>
              {t("close")}
            </Button>
          }
          submitButton={
            updateStatus.status === "ready" ? (
              <Button onClick={handleInstallUpdate} size="md" variant="cta">
                {t("updates.installButton")}
              </Button>
            ) : updateStatus.status === "available" ? (
              <Button onClick={handleDownloadUpdate} size="md" variant="cta">
                {t("updates.downloadButton")}
              </Button>
            ) : (
              <Button
                onClick={handleCheckForUpdates}
                disabled={
                  isCheckingForUpdates || updateStatus.status === "downloading"
                }
                size="md"
                variant="cta"
              >
                {t("updates.checkButton")}
              </Button>
            )
          }
        />
      </Modal>
      <LegalDocumentModalConnected
        open={noticeOpen}
        onClose={handleCloseNotice}
        title={t("legal.notice.title")}
        fetchDocument={window.api.getNotice}
        markdown
      />
      <LegalDocumentModalConnected
        open={mitLicenseOpen}
        onClose={handleCloseMitLicense}
        title={t("legal.mitLicense.title")}
        fetchDocument={window.api.getMitLicense}
      />
      <LegalDocumentModalConnected
        open={licensesOpen}
        onClose={handleCloseLicenses}
        title={t("legal.licenses.title")}
        fetchDocument={window.api.getLicenses}
      />
    </EDSProvider>
  );
};
