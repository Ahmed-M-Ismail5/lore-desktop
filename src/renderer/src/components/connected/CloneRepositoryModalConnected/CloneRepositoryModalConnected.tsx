// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  ComboBox,
  EDSProvider,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Text,
  TextField,
  highDensityThemeClass,
} from "@epicgames/eds-react";
import { ViewFilterTree } from "@renderer/components/ViewFilterTree";
import { loreRemoteListNamedViews } from "@renderer/state/actions/loreRemoteListNamedViews";
import { loreRemoteReadViewFile } from "@renderer/state/actions/loreRemoteReadViewFile";
import { loreRepositoryClone } from "@renderer/state/actions/loreRepositoryClone";
import { loreRepositoryList } from "@renderer/state/actions/loreRepositoryList";
import { loreResolveRemoteRevision } from "@renderer/state/actions/loreResolveRemoteRevision";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  selectCloningLocalPaths,
  selectCloningRepositoryUrls,
} from "@renderer/state/selectors/inFlightClonesSelector";
import { selectRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import { setLastUsedRepositoryLocation } from "@renderer/state/slices/globalSlice";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { normalizeRevisionSpec } from "@renderer/utils/normalizeRevisionSpec";
import {
  buildLocalClonePath,
  buildRemoteRepositoryUrl,
} from "@renderer/utils/urlHelpers";
import {
  parseViewFilterPathspec,
  serializeViewFilterSelections,
} from "@renderer/utils/viewFilterPathspec";
import {
  EMPTY_SELECTIONS,
  type ViewFilterSelections,
} from "@renderer/utils/viewFilterSelection";
import { localCloneFolderName } from "@shared/pathSegment";
import { splitViewFileContent } from "@shared/viewFileRules";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";

import {
  RepositoryViewField,
  type RepositoryReadStatus,
  type RepositoryViewSelection,
} from "./RepositoryViewField";

import type { RemoteNamedView } from "@renderer/state/actions/loreRemoteListNamedViews";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  // When provided, title becomes "Clone {repoName}" and server/repo fields are hidden
  repo?: {
    repositoryName: string;
    serverUrl: string | null;
    repoPath?: string;
  } | null;
}

type ClonePhase = "form" | "chooseFolders";

interface FormValues {
  serverName: string;
  repoName: string;
  localPath: string;
}

const modalContentStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(),
};

const localPathRowStyle: CssProps = {
  display: "flex",
  gap: spacing(),
  alignItems: "flex-end",
};

const localPathFieldStyle: CssProps = {
  flex: 1,
};

const rowButtonMinWidth = 96;

const browseButtonStyle: CssProps = {
  minWidth: rowButtonMinWidth,
};

const chooseFoldersTreeStyle: CssProps = {
  maxHeight: 320,
  overflowY: "auto",
};

const advancedToggleStyle: CssProps = {
  alignSelf: "flex-start",
  height: 24,
  marginTop: spacing(2),
};

const initialFormValues: FormValues = {
  serverName: "",
  repoName: "",
  localPath: "",
};

const EVERYTHING_SELECTION: RepositoryViewSelection = { kind: "everything" };

interface ResolvedRemoteTarget {
  serverUrl: string;
  pin: { repository: string; revision: string };
}

export function CloneRepositoryModalConnected({
  isOpen,
  onClose,
  repo = null,
}: Props) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const servers = useAppSelector(selectRemoteServers);
  const cloningUrls = useAppSelector(selectCloningRepositoryUrls);
  const cloningPaths = useAppSelector(selectCloningLocalPaths);
  const serverOptions = useMemo(
    () => servers.map((s) => ({ value: s.name, label: s.name })),
    [servers]
  );
  const [repoOptions, setRepoOptions] = useState<
    { value: string; label: string }[]
  >([]);
  const [isLoadingRepos, setIsLoadingRepos] = useState(false);
  const [phase, setPhase] = useState<ClonePhase>("form");

  // Reads the repository before cloning: resolves {repository, revision} and
  // the named-view list before any real clone exists, so Repository view can
  // offer named views and Choose folders....
  const [readStatus, setReadStatus] = useState<RepositoryReadStatus>("idle");
  const [readError, setReadError] = useState<string>();
  const [resolvedTarget, setResolvedTarget] = useState<ResolvedRemoteTarget>();
  const [lastServerUrl, setLastServerUrl] = useState<string>();
  const [namedViews, setNamedViews] = useState<readonly RemoteNamedView[]>([]);
  const [repositoryView, setRepositoryView] =
    useState<RepositoryViewSelection>(EVERYTHING_SELECTION);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [startFromRevision, setStartFromRevision] = useState("");
  const [treeSelections, setTreeSelections] =
    useState<ViewFilterSelections>(EMPTY_SELECTIONS);
  const [chooseFoldersError, setChooseFoldersError] = useState<string>();
  // Bumped on every read attempt so a superseded one's late response can't
  // overwrite a newer attempt's state (same pattern as ViewFilterTree's
  // pinGenerationRef).
  const readGenerationRef = useRef(0);
  // The remote-revision bare clone shows no dock row, so the dialog cancels it
  // itself when a newer read replaces it or the dialog closes.
  const inFlightResolveRef = useRef<{ abort: () => void } | null>(null);
  const cancelResolve = useCallback(() => {
    inFlightResolveRef.current?.abort();
    inFlightResolveRef.current = null;
  }, []);
  // Raw "Start from" text behind the last read, so an unchanged blur can
  // skip a needless re-read.
  const lastReadRevisionRef = useRef("");
  // Repository behind the last read: only a different one resets Repository
  // view outright, a revision-only re-read carries it over.
  const lastReadRepositoryUrlRef = useRef("");
  // Bumped on every user change to Repository view, so a read only rewrites
  // the view (or explains a rewrite) if the user left it alone meanwhile.
  const viewChangeGenerationRef = useRef(0);
  const [viewNotice, setViewNotice] = useState<string>();

  const {
    control,
    handleSubmit,
    reset,
    setValue,
    getValues,
    getFieldState,
    setError,
    clearErrors,
    formState: { isValid, errors },
  } = useForm<FormValues>({
    defaultValues: initialFormValues,
    mode: "onChange",
  });

  const lastUsedLocation = useAppSelector(
    (state) => state.global.lastUsedRepositoryLocation
  );

  // Resolve the default once so each open applies it synchronously, with no
  // async race against resetState clearing the field.
  const [defaultLocation, setDefaultLocation] = useState("");
  useEffect(() => {
    window.api.getDefaultRepositoryLocation().then(setDefaultLocation);
  }, []);

  // Mirror the create form's prefill, but never clobber a path the user typed.
  useEffect(() => {
    if (!isOpen) return;
    const location = lastUsedLocation || defaultLocation;
    if (location && !getFieldState("localPath").isDirty) {
      setValue("localPath", location, { shouldValidate: true });
    }
  }, [isOpen, lastUsedLocation, defaultLocation, getFieldState, setValue]);

  const resetState = useCallback(() => {
    setPhase("form");
    reset(initialFormValues);
    setRepoOptions([]);
    setIsLoadingRepos(false);
    readGenerationRef.current += 1;
    cancelResolve();
    lastReadRevisionRef.current = "";
    lastReadRepositoryUrlRef.current = "";
    setReadStatus("idle");
    setReadError(undefined);
    setResolvedTarget(undefined);
    setLastServerUrl(undefined);
    setNamedViews([]);
    setRepositoryView(EVERYTHING_SELECTION);
    setViewNotice(undefined);
    setAdvancedOpen(false);
    setStartFromRevision("");
    setTreeSelections(EMPTY_SELECTIONS);
    setChooseFoldersError(undefined);
  }, [reset, cancelResolve]);

  useEffect(() => {
    if (isOpen) return;
    readGenerationRef.current += 1;
    cancelResolve();
  }, [isOpen, cancelResolve]);

  useEffect(() => cancelResolve, [cancelResolve]);

  // Resolves {repository, revision} and lists named views before any real
  // clone exists — the data behind the Repository view dropdown's named
  // views and Choose folders... options.
  const startReading = useCallback(
    async (repositoryUrl: string, serverUrl: string, revision: string) => {
      const generation = ++readGenerationRef.current;
      // Custom rules are plain paths and hold at any revision; a named view's
      // node id and rules belong to the old one and are re-resolved below.
      const keptView =
        repositoryUrl === lastReadRepositoryUrlRef.current
          ? repositoryView
          : EVERYTHING_SELECTION;
      lastReadRepositoryUrlRef.current = repositoryUrl;
      lastReadRevisionRef.current = revision;
      setLastServerUrl(serverUrl);
      setReadStatus("reading");
      setReadError(undefined);
      setResolvedTarget(undefined);
      setNamedViews([]);
      setRepositoryView(keptView);
      setViewNotice(undefined);
      // Load file... stays usable mid-read; never overwrite what it picked.
      const viewChangeGeneration = viewChangeGenerationRef.current;
      const replaceKeptView = (next: RepositoryViewSelection) => {
        if (viewChangeGenerationRef.current !== viewChangeGeneration) {
          return false;
        }
        setRepositoryView(next);
        return true;
      };

      const normalizedRevision = normalizeRevisionSpec(revision);
      try {
        cancelResolve();
        const resolve = dispatch(
          loreResolveRemoteRevision({
            repositoryUrl,
            serverUrl,
            revision: normalizedRevision || undefined,
          })
        );
        inFlightResolveRef.current = resolve;
        const pin = await resolve.unwrap().finally(() => {
          if (inFlightResolveRef.current === resolve) {
            inFlightResolveRef.current = null;
          }
        });
        if (readGenerationRef.current !== generation) return;

        const views = await dispatch(
          loreRemoteListNamedViews({
            remoteUrl: serverUrl,
            repository: pin.repository,
            revision: pin.revision,
          })
        ).unwrap();
        if (readGenerationRef.current !== generation) return;

        if (keptView.kind === "namedView") {
          const namedView = views.find((v) => v.fileName === keptView.fileName);
          if (!namedView) {
            if (replaceKeptView(EVERYTHING_SELECTION)) {
              setViewNotice(
                t("clone.modal.repositoryView.namedViewUnavailable", {
                  name: keptView.fileName,
                  revision: revision || pin.revision,
                })
              );
            }
          } else {
            try {
              const viewRules = await dispatch(
                loreRemoteReadViewFile({
                  remoteUrl: serverUrl,
                  repository: pin.repository,
                  revision: pin.revision,
                  nodeId: namedView.nodeId,
                })
              ).unwrap();
              if (readGenerationRef.current !== generation) return;
              replaceKeptView({
                kind: "namedView",
                fileName: namedView.fileName,
                nodeId: namedView.nodeId,
                viewRules,
              });
            } catch (err) {
              if (readGenerationRef.current !== generation) return;
              console.error(
                `Failed to read named view "${namedView.fileName}":`,
                err
              );
              if (replaceKeptView(EVERYTHING_SELECTION)) {
                setViewNotice(
                  t("clone.modal.repositoryView.namedViewError", {
                    fileName: namedView.fileName,
                  })
                );
              }
            }
          }
        }

        setResolvedTarget({ serverUrl, pin });
        setNamedViews(views);
        setReadStatus("ready");
      } catch (err) {
        if (readGenerationRef.current !== generation) return;
        const message =
          (err instanceof Error && err.message) ||
          t("clone.modal.error.generic");
        // The failed state offers no named views, so one can't stay picked.
        if (keptView.kind === "namedView") {
          replaceKeptView(EVERYTHING_SELECTION);
        }
        setReadError(message);
        setReadStatus("failed");
      }
    },
    [dispatch, repositoryView, t, cancelResolve]
  );

  const handleClose = useCallback(() => {
    resetState();
    onClose();
  }, [resetState, onClose]);

  const handleServerChange = useCallback(
    async (serverUrl: string) => {
      setValue("repoName", "", { shouldValidate: true });
      setRepoOptions([]);
      setIsLoadingRepos(true);
      // A new server invalidates any read for the old server/repository pair.
      readGenerationRef.current += 1;
      cancelResolve();
      setReadStatus("idle");
      setResolvedTarget(undefined);
      setNamedViews([]);
      setRepositoryView(EVERYTHING_SELECTION);
      setViewNotice(undefined);
      try {
        const result = await dispatch(
          loreRepositoryList({ serverUrl })
        ).unwrap();
        setRepoOptions(
          result.map((r) => ({ value: r.repoPath, label: r.repoPath }))
        );
      } catch {
        setRepoOptions([]);
      } finally {
        setIsLoadingRepos(false);
      }
    },
    [dispatch, setValue, cancelResolve]
  );

  // repo-prop case: server and repository are already fixed, so reading can
  // start as soon as the dialog opens, with no picker selection to wait for.
  useEffect(() => {
    if (!isOpen || !repo?.serverUrl) return;
    const repoUrlPath = repo.repoPath ?? repo.repositoryName;
    void startReading(
      buildRemoteRepositoryUrl(repo.serverUrl, repoUrlPath),
      repo.serverUrl,
      ""
    );
    // startReading's own identity changes with every render it's used in;
    // scoped to what actually identifies this pin, matching the view-filter
    // tree's own pin-change effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, repo?.serverUrl, repo?.repoPath, repo?.repositoryName]);

  const handleRetryRead = useCallback(() => {
    const values = getValues();
    const serverUrl =
      repo?.serverUrl ?? servers.find((s) => s.name === values.serverName)?.url;
    // Mirrors the repo-prop mount effect's fallback: repoPath is optional on
    // SliceRepository, so the repo-fixed case must fall back to
    // repositoryName the same way, or a blur/retry here silently no-ops.
    const repoUrlPath =
      repo?.repoPath ?? repo?.repositoryName ?? values.repoName;
    if (!serverUrl || !repoUrlPath) return;
    void startReading(
      buildRemoteRepositoryUrl(serverUrl, repoUrlPath),
      serverUrl,
      startFromRevision
    );
  }, [repo, servers, getValues, startReading, startFromRevision]);

  const handleStartFromBlur = useCallback(() => {
    if (startFromRevision === lastReadRevisionRef.current) return;
    handleRetryRead();
  }, [startFromRevision, handleRetryRead]);

  const handleRepoChange = useCallback(
    (repoName: string) => {
      const serverUrl = servers.find(
        (s) => s.name === getValues("serverName")
      )?.url;
      if (!serverUrl || !repoName) return;
      void startReading(
        buildRemoteRepositoryUrl(serverUrl, repoName),
        serverUrl,
        startFromRevision
      );
    },
    [servers, getValues, startReading, startFromRevision]
  );

  const handleRepositoryViewChange = useCallback(
    (value: RepositoryViewSelection) => {
      viewChangeGenerationRef.current += 1;
      setViewNotice(undefined);
      setRepositoryView(value);
    },
    []
  );

  const handleChooseFolders = useCallback(() => {
    // Rules the tree can't represent (e.g. a loaded file) start from Everything.
    setTreeSelections(
      (repositoryView.kind === "custom" &&
        parseViewFilterPathspec(repositoryView.viewRules.join("\n"))
          .selections) ||
        EMPTY_SELECTIONS
    );
    setChooseFoldersError(undefined);
    setPhase("chooseFolders");
  }, [repositoryView]);

  const handleCancelChooseFolders = useCallback(() => {
    setPhase("form");
    setChooseFoldersError(undefined);
  }, []);

  const hasTreeSelection = Object.keys(treeSelections).length > 0;

  const handleUseTheseFolders = useCallback(() => {
    try {
      const content = serializeViewFilterSelections(treeSelections);
      handleRepositoryViewChange({
        kind: "custom",
        viewRules: splitViewFileContent(content),
      });
      setPhase("form");
      setChooseFoldersError(undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setChooseFoldersError(
        t("clone.modal.chooseFolders.selectionError", { message })
      );
    }
  }, [treeSelections, handleRepositoryViewChange, t]);

  const handleBrowse = useCallback(async () => {
    const result = await window.api.openDirectory(
      "new-repository-location",
      getValues("localPath")
    );
    if (!result.canceled && result.path) {
      setValue("localPath", result.path ?? "", { shouldValidate: true });
      dispatch(setLastUsedRepositoryLocation(result.path));
    }
  }, [dispatch, getValues, setValue]);

  const resolveRemote = useCallback(
    (serverName: string, repoName: string) => {
      const serverUrl =
        repo?.serverUrl ?? servers.find((s) => s.name === serverName)?.url;
      const repoUrlPath = repo?.repoPath ?? repoName;
      if (!serverUrl || !repoUrlPath) return null;
      return {
        serverUrl,
        repoUrlPath,
        repositoryName: repo?.repositoryName ?? repoUrlPath,
        repositoryUrl: buildRemoteRepositoryUrl(serverUrl, repoUrlPath),
      };
    },
    [repo, servers]
  );

  const [watchedServerName, watchedRepoName] = useWatch({
    control,
    name: ["serverName", "repoName"],
  });
  const alreadyCloningName = useMemo(() => {
    const remote = resolveRemote(watchedServerName, watchedRepoName);
    return remote && cloningUrls[remote.repositoryUrl]
      ? remote.repositoryName
      : null;
  }, [resolveRemote, watchedServerName, watchedRepoName, cloningUrls]);

  const runClone = useCallback(
    async (values: FormValues) => {
      const remote = resolveRemote(values.serverName, values.repoName);
      if (!remote || cloningUrls[remote.repositoryUrl]) return;

      // A slash-containing name ("org/repo") clones into a flat "repo" folder;
      // the full name still shows in the UI. The name comes from the server, so
      // one that would not land directly inside the picked folder is refused.
      const localRepoName = localCloneFolderName(remote.repoUrlPath);
      if (!localRepoName) {
        setError("localPath", {
          message: t("clone.modal.error.unsafeName", {
            name: remote.repoUrlPath,
          }),
        });
        return;
      }
      const clonePath = buildLocalClonePath(values.localPath, localRepoName);

      // An in-flight clone may not have created its folder yet (it's still
      // authenticating), so the disk check alone can't catch it.
      const pathExists =
        cloningPaths[clonePath] ||
        (await window.api.checkRepositoryExists(clonePath));
      if (pathExists) {
        setError("localPath", {
          message: t("clone.modal.error.pathExists", { path: clonePath }),
        });
        return;
      }

      const viewRules =
        repositoryView.kind === "everything"
          ? undefined
          : repositoryView.viewRules;

      const normalizedRevision = normalizeRevisionSpec(startFromRevision);
      dispatch(
        loreRepositoryClone({
          repositoryName: remote.repositoryName,
          repositoryUrl: remote.repositoryUrl,
          serverUrl: remote.serverUrl,
          localPath: clonePath,
          viewRules,
          revision: normalizedRevision || undefined,
          showProgress: true,
        })
      );
      handleClose();
    },
    [
      resolveRemote,
      cloningUrls,
      cloningPaths,
      repositoryView,
      startFromRevision,
      dispatch,
      handleClose,
      setError,
      t,
    ]
  );

  const handleClone = handleSubmit(runClone);

  // Only a kept view can be a named view mid-read (the dropdown is disabled
  // while reading), and its rules are still the old revision's until the
  // read re-resolves it.
  const isNamedViewAwaitingReread =
    readStatus === "reading" && repositoryView.kind === "namedView";

  const title = repo
    ? t("clone.modal.titleRepo", { repoName: repo.repositoryName })
    : t("clone.modal.title");

  const repoPlaceholder = useMemo(
    () =>
      isLoadingRepos
        ? t("clone.modal.repositoryLoading")
        : t("clone.modal.repositoryPlaceholder"),
    [isLoadingRepos, t]
  );

  const formContent = useMemo(
    () =>
      phase === "form" ? (
        <>
          {!repo && (
            <Controller
              name="serverName"
              control={control}
              rules={{ required: true }}
              render={({ field }) => (
                <ComboBox
                  label={t("clone.modal.server")}
                  options={serverOptions}
                  value={
                    serverOptions.find((o) => o.value === field.value) ?? null
                  }
                  onChange={async (opt) => {
                    const serverName = String(opt.value);
                    field.onChange(serverName);
                    const serverUrl = servers.find(
                      (s) => s.name === serverName
                    )?.url;
                    if (serverUrl) await handleServerChange(serverUrl);
                  }}
                  placeholder={t("clone.modal.serverPlaceholder")}
                  required
                />
              )}
            />
          )}
          {!repo && (
            <Controller
              name="repoName"
              control={control}
              rules={{ required: true }}
              render={({ field }) => (
                <ComboBox
                  label={t("clone.modal.repository")}
                  options={repoOptions}
                  value={
                    repoOptions.find((o) => o.value === field.value) ?? null
                  }
                  onChange={(opt) => {
                    const repoName = String(opt.value);
                    field.onChange(repoName);
                    handleRepoChange(repoName);
                  }}
                  placeholder={repoPlaceholder}
                  disabled={!getValues("serverName") || isLoadingRepos}
                  required
                />
              )}
            />
          )}
          <Controller
            name="localPath"
            control={control}
            rules={{ required: true }}
            render={({ field }) => (
              <div css={localPathRowStyle}>
                <TextField
                  css={localPathFieldStyle}
                  label={t("clone.modal.whereTo")}
                  value={field.value}
                  onChange={(value) => {
                    field.onChange(value);
                    clearErrors("localPath");
                  }}
                  size="sm"
                  error={errors.localPath?.message}
                />
                <Button
                  variant="solid"
                  onClick={handleBrowse}
                  css={browseButtonStyle}
                >
                  {t("clone.modal.browse")}
                </Button>
              </div>
            )}
          />
          {alreadyCloningName && (
            <Text variant="uiSM" color="critical">
              {t("clone.modal.error.alreadyCloning", {
                repoName: alreadyCloningName,
              })}
            </Text>
          )}
          {readStatus !== "idle" && (
            <RepositoryViewField
              remoteUrl={resolvedTarget?.serverUrl ?? lastServerUrl ?? ""}
              pin={resolvedTarget?.pin}
              readStatus={readStatus}
              readError={readError}
              namedViews={namedViews}
              onRetryRead={handleRetryRead}
              value={repositoryView}
              notice={viewNotice}
              onChange={handleRepositoryViewChange}
              onChooseFolders={handleChooseFolders}
            />
          )}
          <Button
            variant="ghost"
            size="sm"
            css={advancedToggleStyle}
            icon={
              advancedOpen ? (
                <ChevronDownIcon size={16} />
              ) : (
                <ChevronRightIcon size={16} />
              )
            }
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            {t("clone.modal.advanced.label")}
          </Button>
          {advancedOpen && (
            <TextField
              label={t("clone.modal.advanced.startFrom")}
              placeholder={t("clone.modal.advanced.startFromPlaceholder")}
              value={startFromRevision}
              onChange={setStartFromRevision}
              // A top-level onBlur lands on TextField's wrapper div
              // (TextFieldProps extends div props), not the input — EDS only
              // wires inputProps.onBlur into the actual field's blur.
              inputProps={{ onBlur: handleStartFromBlur }}
              size="sm"
            />
          )}
        </>
      ) : null,
    [
      phase,
      repo,
      control,
      servers,
      serverOptions,
      repoOptions,
      repoPlaceholder,
      isLoadingRepos,
      handleServerChange,
      handleRepoChange,
      handleBrowse,
      errors.localPath,
      clearErrors,
      getValues,
      alreadyCloningName,
      readStatus,
      resolvedTarget,
      lastServerUrl,
      readError,
      namedViews,
      handleRetryRead,
      repositoryView,
      viewNotice,
      handleRepositoryViewChange,
      handleChooseFolders,
      advancedOpen,
      startFromRevision,
      handleStartFromBlur,
      t,
    ]
  );

  const chooseFoldersContent = useMemo(
    () =>
      phase === "chooseFolders" && resolvedTarget ? (
        <div css={chooseFoldersTreeStyle}>
          <ViewFilterTree
            source={{ kind: "remote", remoteUrl: resolvedTarget.serverUrl }}
            repository={resolvedTarget.pin.repository}
            revision={resolvedTarget.pin.revision}
            initialSelections={treeSelections}
            onSelectionChange={setTreeSelections}
          />
          {chooseFoldersError && (
            <Text variant="uiSM" color="critical">
              {chooseFoldersError}
            </Text>
          )}
        </div>
      ) : null,
    [phase, resolvedTarget, treeSelections, chooseFoldersError]
  );

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label="clone-repository-modal"
        isOpen={isOpen}
        width={640}
        onOpenChange={handleClose}
      >
        <ModalHeader
          eyebrow={title}
          closeLabel="close-clone-modal"
          close={handleClose}
        />
        <ModalContent css={modalContentStyle}>
          {formContent}
          {chooseFoldersContent}
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button
              variant="solid"
              onClick={
                phase === "chooseFolders"
                  ? handleCancelChooseFolders
                  : handleClose
              }
            >
              {t("cancel")}
            </Button>
          }
          submitButton={
            phase === "chooseFolders" ? (
              <Button
                variant="cta"
                size="md"
                onClick={handleUseTheseFolders}
                disabled={!hasTreeSelection}
              >
                {t("clone.modal.chooseFolders.useTheseFolders")}
              </Button>
            ) : (
              <Button
                variant="cta"
                size="md"
                onClick={handleClone}
                disabled={
                  !isValid || !!alreadyCloningName || isNamedViewAwaitingReread
                }
              >
                {t("clone.modal.submit")}
              </Button>
            )
          }
        />
      </Modal>
    </EDSProvider>
  );
}
