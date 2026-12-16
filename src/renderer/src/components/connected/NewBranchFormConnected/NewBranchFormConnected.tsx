// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowRightArrowLeftHorizontalIcon,
  BranchIcon,
  Button,
  ComboBox,
  EDSProvider,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  type Option,
  Text,
  TextField,
  themeVars,
  Toggle,
} from "@epicgames/eds-react";
import { loreBranchCreate } from "@renderer/state/actions/loreBranchCreate";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { branchFilterSelector } from "@renderer/state/selectors/branchFilterSelector";
import { lastLoadedRepositoryBranchNamesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCombinedBranches";
import { lastLoadedRepositoryCurrentBranchHasStagedFilesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCurrentBranchHasStagedFilesSelector";
import { lastLoadedRepositorySelectedBranchNameSelector } from "@renderer/state/selectors/lastLoadedRepositorySelectedBranchSelector";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { setCreateBranchError } from "@renderer/state/slices/branchesSlice";
import { setBranchFilter } from "@renderer/state/slices/globalSlice";
import { spacing } from "@renderer/theme/spacing";
import { branchCreateErrorMessage } from "@renderer/utils/branchCreateErrorMessage";
import { validateBranchName } from "@renderer/utils/branchNameValidation";
import { FIELD_LIMITS } from "@renderer/utils/fieldLimits";
import {
  newBranchResolver,
  type NewBranchFormSchema,
} from "@renderer/utils/formResolvers";
import { buildBranchesUrl, safeDecode } from "@renderer/utils/urlHelpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Control, Controller, useForm, useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { push } from "redux-first-history";

import type { CssProps } from "@renderer/theme/styles";
import type { CSSProperties, KeyboardEvent } from "react";

const contentContainerStyle: CssProps = {
  display: "flex",
  alignItems: "flex-start",
  gap: spacing(),
  width: "100%",
};

const branchInputStyle: CssProps = {
  flex: 1,
};

const arrowsStyle: CssProps = {
  marginTop: spacing(6),
};

const remoteToggleStyle: CssProps = { marginTop: spacing(2) };

const errorMessageStyle: CssProps = {
  color: themeVars.color.foreground.critical,
  paddingTop: spacing(3),
};

// A virtualized list fills its menu instead of sizing it, so the menu needs an
// explicit height: one row per match, up to the old 200px cap.
const menuRowHeight = `calc(2 * ${themeVars.selection.paddingTopBottom.child.xlNext} + ${themeVars.selection.adornmentNext})`;
const menuBorderAndPadding = "4px";
const menuMaxHeight = "200px";

const virtualizationConfig = { mode: "dynamic" as const };

const matchesSearch = (name: string, search: string) =>
  name.toLowerCase().includes(search.toLowerCase());

// EDS pads the label of the selected row, which would make that row taller.
const branchNameStyle: CSSProperties = {
  display: "block",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  paddingBlockStart: 0,
};

const renderBranchName = ({ label }: { label: string }) => (
  <Text variant="uiMD" style={branchNameStyle} title={label}>
    {label}
  </Text>
);

const branchIcon = <BranchIcon />;

const branchNameInputProps = { maxLength: FIELD_LIMITS.BRANCH_NAME };

type NewBranchSubmitButtonProps = {
  control: Control<NewBranchFormSchema>;
  errorMessage: string | null;
  currentBranchHasStagedFiles: boolean | null;
  formDisabled: boolean;
  onErrorCleared: () => void;
};

// Subscribes to the name below the form root, so typing never re-renders
// the root and its base-branch ComboBox.
const NewBranchSubmitButton = ({
  control,
  errorMessage,
  currentBranchHasStagedFiles,
  formDisabled,
  onErrorCleared,
}: NewBranchSubmitButtonProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const branchNewValue = useWatch({ control, name: "branchNewValue" });
  const branchBaseName = useWatch({ control, name: "branchBaseValue" })?.value;
  const branchNameError = useMemo(
    () => validateBranchName(branchNewValue ?? ""),
    [branchNewValue]
  );

  // The error names the attempted branch and parent, so editing either makes
  // it stale; clearing also re-enables Create.
  useEffect(() => {
    if (errorMessage) {
      dispatch(setCreateBranchError(null));
      onErrorCleared();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchNewValue, branchBaseName, dispatch]);

  return (
    <Button
      type="submit"
      form="new-branch-form"
      disabled={
        !!currentBranchHasStagedFiles ||
        !!errorMessage ||
        !branchNewValue ||
        !!branchNameError ||
        formDisabled
      }
    >
      {t("branches.dialog.button.create")}
    </Button>
  );
};

export const NewBranchFormConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const branchBaseNameFromURL = safeDecode(useParams()["*"]);

  const currentBranchName = useAppSelector(
    lastLoadedRepositorySelectedBranchNameSelector
  );
  const currentBranchHasStagedFiles = useAppSelector(
    lastLoadedRepositoryCurrentBranchHasStagedFilesSelector
  );

  const { control, handleSubmit, reset } = useForm<NewBranchFormSchema>({
    defaultValues: {
      branchBaseValue: {
        value: branchBaseNameFromURL || currentBranchName || "",
        label: branchBaseNameFromURL || currentBranchName || "",
      },
    },
    resolver: newBranchResolver,
  });

  const branchNames = useAppSelector(lastLoadedRepositoryBranchNamesSelector);
  const isRemoteOn = useAppSelector(
    (state) => branchFilterSelector(state).remote
  );
  const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);
  const onToggleRemote = useCallback(
    (remote: boolean) => {
      dispatch(setBranchFilter({ remote }));
    },
    [dispatch]
  );
  const branchNameLookup = useMemo(() => {
    const lookup: Record<string, true> = Object.create(null);
    for (const name of branchNames) lookup[name] = true;
    return lookup;
  }, [branchNames]);
  const errorMessage = useAppSelector(
    (state) => state.branches.createBranchError
  );

  const [formDisabled, setFormDisabled] = useState<boolean>(false);

  // Base name behind the current unloaded-base error, or null when the create
  // error is something else. Identifies that one error without comparing
  // translated strings; must be cleared everywhere the error is replaced.
  const unloadedBaseNameRef = useRef<string | null>(null);

  // NewBranchSubmitButton clears the create error when the name changes.
  const handleErrorCleared = useCallback(() => {
    unloadedBaseNameRef.current = null;
    setFormDisabled(false);
  }, []);

  // The list can finish loading after the user has already submitted; drop the
  // error once the base it named is there, or the message tells the user to
  // retry while the disabled Create button never lets them.
  useEffect(() => {
    const unloadedBaseName = unloadedBaseNameRef.current;
    if (unloadedBaseName && branchNameLookup[unloadedBaseName]) {
      unloadedBaseNameRef.current = null;
      dispatch(setCreateBranchError(null));
    }
  }, [branchNameLookup, dispatch]);

  const handleCloseDialog = useCallback(() => {
    reset();
    setFormDisabled(false);
    unloadedBaseNameRef.current = null;
    dispatch(setCreateBranchError(null));
    if (repositoryId) {
      dispatch(push(buildBranchesUrl(repositoryId)));
    }
  }, [dispatch, repositoryId, reset]);

  const onOpenChange = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) {
        handleCloseDialog();
      }
    },
    [handleCloseDialog]
  );

  const handleClose = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  const onSubmit = useCallback(
    async ({ branchBaseValue, branchNewValue }: NewBranchFormSchema) => {
      // The default base is read once at mount and can name a branch the list
      // hasn't loaded yet; surface that instead of leaving the dialog inert.
      if (!branchNameLookup[branchBaseValue.value]) {
        const message = t("branches.dialog.error.baseBranchNotLoaded", {
          name: branchBaseValue.value,
        });
        unloadedBaseNameRef.current = branchBaseValue.value;
        dispatch(setCreateBranchError(message));
        return;
      }
      if (
        repositoryId &&
        repositoryPath &&
        branchNewValue &&
        !validateBranchName(branchNewValue)
      ) {
        setFormDisabled(true);
        try {
          await dispatch(
            loreBranchCreate({
              repositoryId,
              repositoryPath,
              branch: branchNewValue,
              baseBranch:
                branchBaseValue.value !== currentBranchName
                  ? branchBaseValue.value
                  : undefined,
            })
          ).unwrap();
          handleCloseDialog();
        } catch (error) {
          setFormDisabled(false);
          unloadedBaseNameRef.current = null;
          dispatch(setCreateBranchError(branchCreateErrorMessage(error, t)));
          console.error((error as Error).message ?? String(error));
        }
      }
    },
    [
      branchNameLookup,
      currentBranchName,
      dispatch,
      handleCloseDialog,
      repositoryId,
      repositoryPath,
      t,
    ]
  );

  const branchOptions: Option<string>[] = useMemo(
    () => branchNames.map((name) => ({ label: name, value: name })),
    [branchNames]
  );

  const selectedBranchBase = useWatch({ control, name: "branchBaseValue" });
  const [branchInputValue, setBranchInputValue] = useState("");
  // The input shows the selected label until the user types; that is not a search.
  const branchSearch =
    branchInputValue === selectedBranchBase?.label ? "" : branchInputValue;
  const visibleBranchCount = useMemo(
    () =>
      branchSearch
        ? branchNames.filter((name) => matchesSearch(name, branchSearch)).length
        : branchNames.length,
    [branchNames, branchSearch]
  );
  const comboBoxRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // EDS resets its input silently when the selected branch is picked again.
  const syncInputValue = useCallback((menu: HTMLDivElement | null) => {
    menuRef.current = menu;
    const input = comboBoxRef.current?.querySelector("input");
    if (menu && input) {
      setBranchInputValue(input.value);
    }
  }, []);

  // EDS's wrap from the first row to the last breaks the next Up arrow.
  const stopWrapToLastRow = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const focused =
        menuRef.current?.querySelector<HTMLElement>("[data-focus]");
      if (event.key === "ArrowUp" && focused?.dataset.index === "0") {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    []
  );

  const comboBoxMenuProps = useMemo(
    () => ({
      ref: syncInputValue,
      style: {
        overflowX: "hidden" as const,
        height: `min(calc(${visibleBranchCount} * ${menuRowHeight} + ${menuBorderAndPadding}), ${menuMaxHeight})`,
      },
    }),
    [syncInputValue, visibleBranchCount]
  );

  if (!repositoryId) return null;

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label="new-branch-dialog"
        isOpen
        width={640}
        onOpenChange={onOpenChange}
      >
        <ModalHeader
          eyebrow={t("branches.dialog.create.title")}
          closeLabel="close-new-branch-dialog"
          close={handleClose}
        />
        <ModalContent>
          <form id="new-branch-form" onSubmit={handleSubmit(onSubmit)}>
            <div css={contentContainerStyle}>
              <Controller
                name="branchBaseValue"
                control={control}
                render={({ field: { onChange, value } }) => (
                  <ComboBox
                    ref={comboBoxRef}
                    disabled={!branchNames.length}
                    required
                    options={branchOptions}
                    label={t("branches.dialog.selector.parentBranch.label")}
                    startAdornment={branchIcon}
                    value={value}
                    css={branchInputStyle}
                    onChange={onChange}
                    menuProps={comboBoxMenuProps}
                    menuPlacement="bottom"
                    onInputChange={setBranchInputValue}
                    onKeyDownCapture={stopWrapToLastRow}
                    virtualized
                    virtualizationConfig={virtualizationConfig}
                    renderListItem={renderBranchName}
                    error={
                      currentBranchHasStagedFiles
                        ? t("branches.dialog.selector.parentBranch.error")
                        : undefined
                    }
                  />
                )}
              />
              <ArrowRightArrowLeftHorizontalIcon size={24} css={arrowsStyle} />
              <Controller
                defaultValue=""
                name="branchNewValue"
                control={control}
                render={({ field: { onChange, value } }) => {
                  const branchNameError = validateBranchName(value ?? "");
                  return (
                    <TextField
                      css={branchInputStyle}
                      required
                      label={t("branches.dialog.selector.branchName")}
                      startAdornment={branchIcon}
                      characterLimit={FIELD_LIMITS.BRANCH_NAME}
                      charactersLeftLabel={t("textField.charactersLeft")}
                      charactersExceededLabel={t(
                        "textField.charactersExceeded"
                      )}
                      inputProps={branchNameInputProps}
                      onChange={onChange}
                      value={value}
                      error={branchNameError ? t(branchNameError) : undefined}
                    />
                  );
                }}
              />
            </div>
            {!isLocalOnly && (
              <Toggle
                size="sm"
                css={remoteToggleStyle}
                label={t("branches.remote")}
                selected={isRemoteOn}
                onChange={onToggleRemote}
              />
            )}
            {errorMessage ? (
              <Text variant="paragraphMD" css={errorMessageStyle}>
                {errorMessage}
              </Text>
            ) : null}
          </form>
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={handleCloseDialog}>
              {t("confirmationDialog.cancel")}
            </Button>
          }
          submitButton={
            <NewBranchSubmitButton
              control={control}
              errorMessage={errorMessage}
              currentBranchHasStagedFiles={currentBranchHasStagedFiles}
              formDisabled={formDisabled}
              onErrorCleared={handleErrorCleared}
            />
          }
        />
      </Modal>
    </EDSProvider>
  );
};
