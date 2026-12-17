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
  Text,
  TextField,
  themeVars,
  Toggle,
} from "@epicgames/eds-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useBranchExplorerTranslation } from "../i18n";

import type { PluginCommandsNamespace } from "@lore-vcs/desktop-plugins-sdk";
import type { CSSProperties, JSX, KeyboardEvent } from "react";

const BRANCH_NAME_LIMIT = 255;

const remoteToggleStyle: CSSProperties = { marginTop: 8 };

const contentRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 8,
  width: "100%",
};

const fieldStyle: CSSProperties = { flex: 1, minWidth: 0 };

// A virtualized list fills its menu instead of sizing it, so the menu needs an
// explicit height: one row per match, up to 200px.
const menuRowHeight = `calc(2 * ${themeVars.selection.paddingTopBottom.child.xlNext} + ${themeVars.selection.adornmentNext})`;
const menuBorderAndPadding = "4px";
const menuMaxHeight = "200px";

const virtualizationConfig = { mode: "dynamic" as const };

const matchesSearch = (label: string, search: string) =>
  label.toLowerCase().includes(search.toLowerCase());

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

const arrowsStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  marginTop: 24,
};

const errorTextStyle: CSSProperties = {
  color: themeVars.color.foreground.critical,
  paddingTop: 8,
};

// createBranch rejects through Redux Toolkit's .unwrap(), which re-throws a
// SerializedError plain object ({ name, message, stack }), not an Error
// instance. `instanceof Error` misses it and falls back to String(obj) →
// "[object Object]", so duck-type `.message` off whatever is caught to
// surface the real Lore error text.
function extractErrorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  if (
    e !== null &&
    typeof e === "object" &&
    "message" in e &&
    typeof (e as { message: unknown }).message === "string"
  ) {
    return (e as { message: string }).message;
  }
  return String(e);
}

export interface NewBranchModalBranch {
  readonly id: string;
  readonly name: string;
  readonly isCurrent: boolean;
  // Ancestor branch ids, nearest-first (index 0 is the immediate parent).
  // Used by the sidebar's buildBranchTree to build the tree and re-parent
  // orphans onto the nearest surviving ancestor; ignored by this modal.
  readonly ancestors?: readonly string[];
  // Personal-branch display-name resolution: `category === "personal"`
  // makes the sidebar look up the creator and render as
  // `<authorName>+<last4OfBranchName>`. This modal ignores both.
  readonly category?: string;
  readonly creator?: string;
  readonly latest?: string;
}

export interface NewBranchModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly commands: Pick<PluginCommandsNamespace, "call">;
  readonly branches: readonly NewBranchModalBranch[];
  // Called after branchCreate completes. The host has already switched the
  // working tree onto the new branch (branchCreate auto-switches); the
  // caller re-issues branchList so the sidebar picks up the new entry.
  readonly onCreated: () => void;
  // Omitted for repositories with no server, which hides the Remote toggle.
  readonly remoteEnabled?: boolean;
  readonly onSetRemoteEnabled?: (enabled: boolean) => void;
}

export function NewBranchModal({
  isOpen,
  onClose,
  commands,
  branches,
  onCreated,
  remoteEnabled,
  onSetRemoteEnabled,
}: NewBranchModalProps): JSX.Element {
  const { t } = useBranchExplorerTranslation();
  const currentBranch = useMemo(
    () => branches.find((b) => b.isCurrent) ?? null,
    [branches]
  );

  const [name, setName] = useState("");
  const [baseBranchId, setBaseBranchId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentBranchId = currentBranch?.id ?? null;

  // Not on current-branch changes: creating from another parent switches to it
  // optimistically, so a reverted switch would wipe the input and the error.
  useEffect(() => {
    if (!isOpen) return;
    setName("");
    setBaseBranchId(null);
    setError(null);
    setCreating(false);
  }, [isOpen]);

  // Default base = current branch, also once the list arrives post-open.
  useEffect(() => {
    if (isOpen && baseBranchId === null && currentBranchId) {
      setBaseBranchId(currentBranchId);
    }
  }, [isOpen, baseBranchId, currentBranchId]);

  const options = useMemo(
    () =>
      branches.map((b) => ({
        value: b.id,
        label: b.name,
      })),
    [branches]
  );

  const selectedOption = useMemo(
    () => options.find((o) => o.value === baseBranchId) ?? null,
    [options, baseBranchId]
  );

  const [baseInputValue, setBaseInputValue] = useState("");
  // The input shows the selected label until the user types; that is not a search.
  const baseSearch =
    baseInputValue === selectedOption?.label ? "" : baseInputValue;
  const visibleOptionCount = useMemo(
    () =>
      baseSearch
        ? options.filter((o) => matchesSearch(o.label, baseSearch)).length
        : options.length,
    [options, baseSearch]
  );
  const comboBoxRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // EDS resets its input silently when the selected branch is picked again.
  const syncInputValue = useCallback((menu: HTMLDivElement | null) => {
    menuRef.current = menu;
    const input = comboBoxRef.current?.querySelector("input");
    if (menu && input) {
      setBaseInputValue(input.value);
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

  const menuProps = useMemo(
    () => ({
      ref: syncInputValue,
      style: {
        overflowX: "hidden" as const,
        height: `min(calc(${visibleOptionCount} * ${menuRowHeight} + ${menuBorderAndPadding}), ${menuMaxHeight})`,
      },
    }),
    [syncInputValue, visibleOptionCount]
  );

  const trimmedName = name.trim();
  const canSubmit = trimmedName.length > 0 && !creating;

  const handleCreate = useCallback(async () => {
    if (!canSubmit) return;
    setError(null);
    setCreating(true);
    try {
      const base = branches.find((b) => b.id === baseBranchId);
      const baseBranch = base && !base.isCurrent ? base.name : undefined;
      await commands.call("repository.create", {
        branch: trimmedName,
        baseBranch,
      });
      onCreated();
      onClose();
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setCreating(false);
    }
  }, [
    canSubmit,
    branches,
    baseBranchId,
    commands,
    trimmedName,
    onCreated,
    onClose,
  ]);

  const handleNameKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      // EDS TextField is not wrapped in a <form>, so Enter has no native
      // submit behavior here. Trigger creation manually, ignoring Enter while
      // an IME composition is in flight.
      if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
      e.preventDefault();
      void handleCreate();
    },
    [handleCreate]
  );

  return (
    // Modals portal outside the plugin's React tree, so they need their own
    // EDS theme context to match the host's high-density dialogs.
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label={t("newBranch.dialogAriaLabel")}
        isOpen={isOpen}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        width={640}
      >
        <ModalHeader
          eyebrow={t("newBranch.eyebrow")}
          closeLabel={t("newBranch.close")}
          close={onClose}
        />
        <ModalContent>
          <div style={contentRowStyle}>
            <ComboBox
              ref={comboBoxRef}
              label={t("newBranch.parentBranch")}
              placeholder={t("newBranch.parentPlaceholder")}
              startAdornment={<BranchIcon />}
              options={options}
              value={selectedOption}
              onChange={(opt) => {
                const next = opt as { value: string } | null;
                setBaseBranchId(next?.value ?? null);
                setError(null);
              }}
              disabled={creating || options.length === 0}
              menuPlacement="bottom"
              menuProps={menuProps}
              onInputChange={setBaseInputValue}
              onKeyDownCapture={stopWrapToLastRow}
              virtualized
              virtualizationConfig={virtualizationConfig}
              renderListItem={renderBranchName}
              required
              style={fieldStyle}
            />
            <div style={arrowsStyle}>
              <ArrowRightArrowLeftHorizontalIcon size={24} />
            </div>
            <TextField
              label={t("newBranch.branchName")}
              startAdornment={<BranchIcon />}
              value={name}
              onChange={(next) => {
                setName(next);
                setError(null);
              }}
              placeholder={t("newBranch.branchNamePlaceholder")}
              characterLimit={BRANCH_NAME_LIMIT}
              charactersLeftLabel={t("newBranch.charactersLeft")}
              charactersExceededLabel={t("newBranch.charactersExceeded")}
              inputProps={{
                maxLength: BRANCH_NAME_LIMIT,
                onKeyDown: handleNameKeyDown,
              }}
              disabled={creating}
              required
              style={fieldStyle}
            />
          </div>
          {remoteEnabled !== undefined && onSetRemoteEnabled ? (
            <Toggle
              size="sm"
              style={remoteToggleStyle}
              label={t("sidebar.remoteBranches")}
              selected={remoteEnabled}
              onChange={onSetRemoteEnabled}
              disabled={creating}
            />
          ) : null}
          {error ? (
            <Text variant="paragraphMD" style={errorTextStyle}>
              {error}
            </Text>
          ) : null}
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={onClose} disabled={creating}>
              {t("newBranch.cancel")}
            </Button>
          }
          submitButton={
            <Button
              onClick={handleCreate}
              disabled={!canSubmit}
              loading={creating}
            >
              {t("newBranch.create")}
            </Button>
          }
        />
      </Modal>
    </EDSProvider>
  );
}
