// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  ComboBox,
  EDSProvider,
  FolderIcon,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  TextField,
} from "@epicgames/eds-react";
import { loreRepositoryCreateAndLoad } from "@renderer/state/actions/loreRepositoryCreateAndLoad";
import { loreRepositoryList } from "@renderer/state/actions/loreRepositoryList";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { selectOrgNamesForServer } from "@renderer/state/selectors/orgNamesForServerSelector";
import { selectRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import { setLastUsedRepositoryLocation } from "@renderer/state/slices/globalSlice";
import { cacheRepositories } from "@renderer/state/slices/serversSlice";
import { spacing } from "@renderer/theme/spacing";
import { FIELD_LIMITS } from "@renderer/utils/fieldLimits";
import {
  createRepositoryResolver,
  type CreateRepositoryFormSchema,
} from "@renderer/utils/formResolvers";
import { runtimeSettings } from "@renderer/utils/runtimeSettings";
import config from "@shared/config";
import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { push } from "redux-first-history";

import type { CssProps } from "@renderer/theme/styles";

const contentStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(),
};

const locationRowStyle: CssProps = {
  display: "flex",
  alignItems: "flex-end",
  gap: spacing(2),
};

const locationInputStyle: CssProps = {
  flex: 1,
};

// Repo name is a single segment: letters, digits, dot, dash, underscore. The org
// comes from the dropdown, not the name, so slashes are not allowed here.
const VALID_REPO_NAME_REGEX = /^[A-Za-z0-9._-]+$/;

interface Props {
  onClose: () => void;
  // Called after successful creation — use to trigger a list refresh in the parent.
  onCreated?: () => void;
  // When provided (remote tab), skips the server dropdown and uses this URL directly.
  serverUrl?: string;
}

export const CreateRepositoryFormConnected = ({
  onClose,
  onCreated,
  serverUrl,
}: Props) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { token } = use(runtimeSettings);
  const [selectedServerUrl, setSelectedServerUrl] = useState("");
  const [selectedOrg, setSelectedOrg] = useState("");
  const [isLoadingOrgs, setIsLoadingOrgs] = useState(false);

  const servers = useAppSelector(selectRemoteServers);
  // First option (empty value) creates a local-only repo with no remote; it is
  // the default selection. Configured servers follow.
  const serverOptions = useMemo(
    () => [
      { value: "", label: t("createRepository.field.server.localOnly") },
      ...servers.map((s) => ({ value: s.url, label: s.name })),
    ],
    [servers, t]
  );

  // The effective server URL: prop takes precedence over dropdown selection.
  const effectiveServerUrl = serverUrl ?? selectedServerUrl;

  // Authoritative when present — unlike the cache-derived list below, it
  // isn't limited to orgs with an existing cached repo. Null = not yet
  // reported (orgsSlice.ts); treat null, not emptiness, as "no plugin data".
  const pluginOrganizations = useAppSelector(
    (state) => state.orgs.organizations
  );

  const orgNames = useAppSelector((state) =>
    effectiveServerUrl
      ? selectOrgNamesForServer(state, effectiveServerUrl)
      : null
  );
  const effectiveOrgNames = pluginOrganizations ?? orgNames;

  // Ref so the effect can read the latest cache-derived orgNames without it
  // as a dep.
  const orgNamesRef = useRef(orgNames);
  orgNamesRef.current = orgNames;

  // Only a server change invalidates a prior selection — a plugin
  // re-asserting its list must not silently reset it to Personal.
  useEffect(() => {
    setSelectedOrg("");
  }, [effectiveServerUrl]);

  // A later list may drop the selected org — clear it so submission matches
  // what's visibly selected.
  useEffect(() => {
    if (
      selectedOrg &&
      effectiveOrgNames &&
      !effectiveOrgNames.includes(selectedOrg)
    ) {
      setSelectedOrg("");
    }
  }, [effectiveOrgNames, selectedOrg]);

  useEffect(() => {
    if (!effectiveServerUrl) {
      setIsLoadingOrgs(false);
      return;
    }
    if (pluginOrganizations !== null) {
      // Plugin-supplied list is authoritative; no repo-list fetch needed.
      setIsLoadingOrgs(false);
      return;
    }
    if (orgNamesRef.current !== null) {
      setIsLoadingOrgs(false);
      return;
    }
    setIsLoadingOrgs(true);

    const url = effectiveServerUrl;

    dispatch(loreRepositoryList({ serverUrl: url }))
      .unwrap()
      .then((repos) => {
        dispatch(cacheRepositories({ serverUrl: url, repos }));
      })
      .catch(() => {})
      .finally(() => setIsLoadingOrgs(false));
  }, [effectiveServerUrl, dispatch, pluginOrganizations]);

  const orgOptions = useMemo(() => {
    const opts = [
      { value: "", label: t("createRepository.field.org.personal") },
    ];
    if (effectiveOrgNames) {
      opts.push(...effectiveOrgNames.map((o) => ({ value: o, label: o })));
    }
    return opts;
  }, [effectiveOrgNames, t]);

  // Org is a remote concept: with no server (local-only) the field stays
  // visible for layout stability but shows "Not applicable" with no selection.
  const orgPlaceholder = !effectiveServerUrl
    ? t("createRepository.field.org.notApplicable")
    : isLoadingOrgs
      ? t("createRepository.field.org.loading")
      : t("createRepository.field.org.placeholder");

  const selectedOrgOption = useMemo(
    () => orgOptions.find((o) => o.value === selectedOrg) ?? null,
    [orgOptions, selectedOrg]
  );

  const handleOrgChange = useCallback(
    (opt: { value: string }) => setSelectedOrg(String(opt.value)),
    []
  );

  const { control, handleSubmit, reset, watch, setValue, getValues } =
    useForm<CreateRepositoryFormSchema>({
      defaultValues: { repoName: "", locationOnDisk: "" },
      resolver: createRepositoryResolver,
    });

  const watchRepoName = watch("repoName");
  const repoNameHasInvalidChars =
    !!watchRepoName && !VALID_REPO_NAME_REGEX.test(watchRepoName);

  const lastUsedLocation = useAppSelector(
    (state) => state.global.lastUsedRepositoryLocation
  );

  useEffect(() => {
    if (lastUsedLocation) {
      setValue("locationOnDisk", lastUsedLocation);
      return;
    }
    window.api.getDefaultRepositoryLocation().then((defaultPath) => {
      setValue("locationOnDisk", defaultPath);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClose = useCallback(() => {
    reset();
    setSelectedServerUrl("");
    setSelectedOrg("");
    setIsLoadingOrgs(false);
    onClose();
  }, [onClose, reset]);

  const handleBrowse = useCallback(async () => {
    const result = await window.api.openDirectory(
      "new-repository-location",
      getValues("locationOnDisk")
    );
    if (!result.canceled && result.path) {
      setValue("locationOnDisk", result.path, { shouldValidate: true });
      dispatch(setLastUsedRepositoryLocation(result.path));
    }
  }, [dispatch, getValues, setValue]);

  const onOpenChange = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) handleClose();
    },
    [handleClose]
  );

  const showOrgAndPersonalSections = useAppSelector(
    (state) => state.global.showOrgAndPersonalSections
  );

  const onSubmit = useCallback(
    async ({ repoName, locationOnDisk }: CreateRepositoryFormSchema) => {
      // Close immediately — background process toast shows progress,
      // alert banners handle errors via backgroundProcessesMiddleware.
      handleClose();

      try {
        await dispatch(
          loreRepositoryCreateAndLoad({
            repoName,
            locationOnDisk,
            serverUrl: effectiveServerUrl || undefined,
            org: selectedOrg || undefined,
            authToken: token,
            showProgress: true,
          })
        ).unwrap();
        onCreated?.();

        // With Org/Personal hidden, land on the flat All list. Otherwise land on
        // the new repo's group: its org, else Personal.
        const targetUrl = !showOrgAndPersonalSections
          ? config.paths.frontend.repositoriesLocal
          : effectiveServerUrl && selectedOrg
            ? `${config.paths.frontend.repositoriesLocal}/${encodeURIComponent(selectedOrg)}`
            : `${config.paths.frontend.repositoriesLocal}?filter=personal`;
        dispatch(push(targetUrl));
      } catch {
        // Errors surfaced via backgroundProcessesMiddleware as alert banners.
      }
    },
    [
      dispatch,
      effectiveServerUrl,
      selectedOrg,
      handleClose,
      onCreated,
      token,
      showOrgAndPersonalSections,
    ]
  );

  // Server is optional: with no server the repo is created local-only (offline).
  const submitDisabled =
    !watchRepoName || isLoadingOrgs || repoNameHasInvalidChars;

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label="create-repository-dialog"
        isOpen
        width={640}
        onOpenChange={onOpenChange}
      >
        <ModalHeader
          eyebrow={t("createRepository.dialog.title")}
          closeLabel="close-create-repository-dialog"
          close={handleClose}
        />
        <ModalContent>
          <form id="create-repository-form" onSubmit={handleSubmit(onSubmit)}>
            <div css={contentStyle}>
              {!serverUrl && (
                <ComboBox
                  size="sm"
                  label={t("clone.modal.server")}
                  placeholder={t("clone.modal.serverPlaceholder")}
                  options={serverOptions}
                  value={
                    serverOptions.find((o) => o.value === selectedServerUrl) ??
                    serverOptions[0]
                  }
                  onChange={(opt) => setSelectedServerUrl(opt.value)}
                />
              )}
              <ComboBox
                size="sm"
                label={t("createRepository.field.org")}
                options={orgOptions}
                value={effectiveServerUrl ? selectedOrgOption : null}
                onChange={handleOrgChange}
                disabled={!effectiveServerUrl || isLoadingOrgs}
                placeholder={orgPlaceholder}
              />
              <Controller
                name="repoName"
                control={control}
                render={({ field: { onChange, value } }) => (
                  <TextField
                    size="sm"
                    required
                    label={t("createRepository.field.repoName")}
                    characterLimit={FIELD_LIMITS.REPOSITORY_NAME}
                    charactersLeftLabel={t("textField.charactersLeft")}
                    charactersExceededLabel={t("textField.charactersExceeded")}
                    inputProps={{ maxLength: FIELD_LIMITS.REPOSITORY_NAME }}
                    placeholder={t(
                      "createRepository.field.repoName.placeholder"
                    )}
                    onChange={onChange}
                    value={value}
                    error={
                      repoNameHasInvalidChars
                        ? t(
                            "createRepository.field.repoName.error.invalidChars"
                          )
                        : undefined
                    }
                  />
                )}
              />
              <div css={locationRowStyle}>
                <Controller
                  name="locationOnDisk"
                  control={control}
                  render={({ field: { onChange, value } }) => (
                    <TextField
                      css={locationInputStyle}
                      label={t("createRepository.field.locationOnDisk")}
                      onChange={onChange}
                      value={value}
                      size="sm"
                    />
                  )}
                />
                <Button
                  variant="solid"
                  icon={<FolderIcon />}
                  onClick={handleBrowse}
                >
                  {t("createRepository.button.browse")}
                </Button>
              </div>
            </div>
          </form>
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={handleClose}>
              {t("confirmationDialog.cancel")}
            </Button>
          }
          submitButton={
            <Button
              type="submit"
              form="create-repository-form"
              disabled={submitDisabled}
            >
              {t("createRepository.button.create")}
            </Button>
          }
        />
      </Modal>
    </EDSProvider>
  );
};
