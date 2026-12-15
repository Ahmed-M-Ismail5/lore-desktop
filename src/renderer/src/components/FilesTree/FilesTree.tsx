// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpLeftArrowDownRightCollideIcon,
  Button,
  CheckIcon,
  Checkbox,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudArrowDownIcon,
  CloudIcon,
  Counter,
  CubeIcon,
  DotSquareIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LinkIcon,
  MinusSquareIcon,
  PlusSquareIcon,
  Tag,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { spacing } from "@renderer/theme/spacing";
import { ellipsisStyle } from "@renderer/theme/styles";
import { splitOutOfViewNodes } from "@renderer/utils/splitOutOfViewNodes";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import { flattenFilesTree, folderOpenStateKey } from "./flattenFilesTree";
import { useOffsetInScrollElement } from "./useOffsetInScrollElement";
import {
  contextMenuAttributeName,
  contextMenuIsNestedRepositoryAttributeName,
  contextMenuNodeTypeAttributeName,
} from "../connected/FilesTreeContextMenuConnected";
import { OverridableSlot } from "../plugins/OverridableSlot";

import type { FilesTreePagination, FilesTreeRow } from "./flattenFilesTree";
import type { CssProps } from "@renderer/theme/styles";
import type { FsNode, FsNodeType } from "@shared/fs";
import type { CSSProperties } from "react";

const fileTreeWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  userSelect: "none",
  flexGrow: 0,
  flexShrink: 0,
  width: "100%",
  paddingLeft: spacing(6),
};

const fileTreeIconWrapperStyle: CssProps = {
  width: "32px",
  textAlign: "right",
  display: "inline-block",
  flexShrink: 0,
};

const fileTreeFolderIconStyle: CssProps = {
  color: themeVars.color.foreground.accent,
};

const fileTreeCounterStyle: CssProps = {
  marginLeft: spacing(),
  display: "inline-block",
};

const statusColors: Record<LoreFileAction, string> = {
  [LoreFileAction.ADD]: themeVars.color.foreground.success,
  [LoreFileAction.COPY]: themeVars.color.foreground.success,
  [LoreFileAction.DELETE]: themeVars.color.foreground.critical,
  [LoreFileAction.KEEP]: themeVars.color.foreground.onWarning.secondary,
  [LoreFileAction.MOVE]: themeVars.color.foreground.success,
};

const statusIcons: Record<LoreFileAction, React.ReactElement> = {
  [LoreFileAction.ADD]: <PlusSquareIcon size={16} />,
  [LoreFileAction.COPY]: <PlusSquareIcon size={16} />,
  [LoreFileAction.DELETE]: <MinusSquareIcon size={16} />,
  [LoreFileAction.KEEP]: <DotSquareIcon size={16} />,
  [LoreFileAction.MOVE]: <PlusSquareIcon size={16} />,
};

const iconDirClosed = (
  <>
    <ChevronRightIcon size={16} />
    <FolderIcon size={16} css={fileTreeFolderIconStyle} />
  </>
);

const iconDirOpenDefault = (
  <>
    <ChevronDownIcon size={16} />
    <FolderOpenIcon size={16} css={fileTreeFolderIconStyle} />
  </>
);

const iconDirOpenSelected = (
  <>
    <ChevronDownIcon size={16} />
    <FolderOpenIcon size={16} />
  </>
);

const iconFile = <FileIcon size={16} />;
const iconSymlink = <LinkIcon size={16} />;

const icons: Record<FsNodeType, React.ReactElement> = {
  directory: iconDirClosed,
  file: iconFile,
  symlink: iconSymlink,
  other: iconFile,
};

const getNodeIcon = (
  type: FsNodeType,
  symlinkTargetType: FsNode["symlinkTargetType"],
  isExpandable: boolean,
  isFetched: boolean | undefined,
  isOpen: boolean,
  isSelected: boolean
): React.ReactElement => {
  if (type === "symlink" && symlinkTargetType === "file") return iconFile;

  if (isExpandable && isFetched && isOpen) {
    return isSelected ? iconDirOpenSelected : iconDirOpenDefault;
  }

  if (isExpandable) return iconDirClosed;

  return icons[type];
};

const fileTreeItemStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
  cursor: "pointer",
  padding: spacing(0.5, 1),
  borderRadius: themeVars.size.borderRadius[5],
};

const fileTreeItemTextStyle: CssProps = {
  margin: 0,
  padding: 0,
  lineHeight: 1.2,
};

const fileTreeItemTextSelectedStyle: CssProps = {
  color: themeVars.color.foreground.inverse,
};

const fileTreeEmptyItemWrapperStyle: CssProps = {
  paddingLeft: spacing(2),
};

const fileTreeEmptyItemStyle: CssProps = {
  display: "flex",
  width: "100%",
  alignItems: "center",
  padding: spacing(1, 2),
};

const fileTreeActionsStyle: CssProps = {
  marginLeft: "auto",
  display: "flex",
  alignItems: "center",
  gap: spacing(),
  flexShrink: 0,
};

const fileTreeStatusIconStyle: CssProps = {
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  gap: spacing(),
};

const fileTreeSymlinkBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
};

const fileTreeNestedRepositoryBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
};

const fileTreeConflictIconStyle: CssProps = {
  color: themeVars.color.foreground.warning,
};

const fileTreeConflictResolvedIconStyle: CssProps = {
  color: themeVars.color.foreground.success,
};

const fileTreeItemSelectedStyle: CssProps = {
  background: themeVars.color.foreground.accent,
  color: themeVars.color.foreground.inverse,
};

const fileTreeItemHoverStyle: CssProps = {
  "&:hover": {
    background: themeVars.color.background.fill.subtle.hover,
  },
};

// Dims ignored, unselected rows (text + icons) via the EDS disabled-opacity
// token. Selected style overrides it via array-composition order.
const fileTreeItemIgnoredStyle: CssProps = {
  opacity: themeVars.opacity.disabled,
};

const fileTreeAddToViewButtonStyle: CssProps = {
  flexShrink: 0,
};

const fileTreeOutOfViewBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
  color: themeVars.color.foreground.secondary,
};

// Plain cloud: undownloaded on a virtual clone; can sit next to the
// out-of-view badge. Inherits row color so it inverts when selected.
const fileTreeUndownloadedBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
};

const fileTreeHiddenChildrenStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const noPaddingStyle: CSSProperties = { paddingLeft: 0 };
const inheritedColorStyle: CSSProperties = { color: "inherit" };

const loadingStyle: CSSProperties = {
  paddingLeft: 0,
  opacity: 0.5,
  pointerEvents: "none",
};

// Rendered outside the dimmed wrapper so the label itself stays legible.
const loadingLabelStyle: CssProps = {
  padding: spacing(1, 2),
};

const noOpCallback = (e: React.MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

const rowWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  userSelect: "none",
  width: "100%",
};

const indentStyle = (level: number): CSSProperties => ({
  paddingLeft: spacing(6 * level),
});

// Placeholder text sits 8px past its folder row.
const placeholderIndentStyle = (level: number): CSSProperties => ({
  paddingLeft: spacing(6 * level + 2),
});

const isSymlinkToDirectory = (node: FsNode) =>
  node.type === "symlink" && node.symlinkTargetType === "directory";

type FilesTreeNodeProps = {
  node: FsNode;
  level: number;
  isExpandable: boolean;
  isOpen: boolean;
  selectedFilePath?: string | null;
  multiSelectedFilePaths?: ReadonlySet<string>;
  selectable?: boolean;
  selectionDisabled?: boolean;
  onToggleFolder: (node: FsNode, willOpen: boolean) => void;
  onFileClick: (node: FsNode) => void;
  onSelectedClick?: (node: FsNode, selected: boolean) => void;
  onFileMultiSelect?: (node: FsNode, event: React.MouseEvent) => void;
  onFileDoubleClick?: (node: FsNode) => void;
  // Out-of-view file card's "Add to view" action. Folders aren't offered
  // this — widening a whole folder goes through the switch dialog.
  onAddToView?: (node: FsNode) => void;
  // True while any Add-to-view request is in flight; only one can run at a
  // time (FilesTreeConnected), so every row's button disables together.
  isAddingToView?: boolean;
  // See FilesTreeProps.
  isVirtualizedRepository?: boolean;
};

const FilesTreeNode = memo(
  ({
    node,
    level,
    isExpandable,
    isOpen,
    selectedFilePath = null,
    multiSelectedFilePaths,
    selectable = false,
    selectionDisabled = false,
    onToggleFolder,
    onFileClick,
    onSelectedClick,
    onFileMultiSelect,
    onFileDoubleClick,
    onAddToView,
    isAddingToView = false,
    isVirtualizedRepository = false,
  }: FilesTreeNodeProps) => {
    const { t } = useTranslation();
    const isFetched = node.isFetched;

    const isSelected = selectedFilePath === `/${node.relativePath}`;
    const isMultiSelected =
      multiSelectedFilePaths?.has(`/${node.relativePath}`) ?? false;

    const symlinkTooltip = useMemo(
      () =>
        node.type === "symlink" && node.symlinkTarget
          ? `${t("filesTree.symlink.tooltip")} → ${node.symlinkTarget}`
          : undefined,
      [node.type, node.symlinkTarget, t]
    );

    const icon = useMemo(
      () =>
        getNodeIcon(
          node.type,
          node.symlinkTargetType,
          isExpandable,
          isFetched,
          isOpen,
          isSelected || isMultiSelected
        ),
      [
        node.type,
        node.symlinkTargetType,
        isExpandable,
        isFetched,
        isOpen,
        isSelected,
        isMultiSelected,
      ]
    );

    const indent = useMemo(() => indentStyle(level), [level]);

    const hasConflict = !isExpandable && node.status?.flagConflict;
    const statusAction = !hasConflict ? node.status?.action : null;
    const statusColor =
      statusAction != null ? statusColors[statusAction] : undefined;

    const handleClick = (event: React.MouseEvent) => {
      if (isExpandable) {
        onToggleFolder(node, !isOpen);
      } else if (
        onFileMultiSelect &&
        (event.ctrlKey || event.metaKey || event.shiftKey)
      ) {
        onFileMultiSelect(node, event);
      } else {
        onFileClick(node);
      }
    };

    // A nested repository is a directory, so it is not a file to open.
    const handleDoubleClick =
      onFileDoubleClick && !isExpandable && !node.isNestedRepository
        ? () => onFileDoubleClick(node)
        : undefined;

    // Folders go through the switch dialog, not here; ignored paths
    // (.loreignore) are separate and adding one wouldn't reveal it anyway.
    // isNestedRepository is excluded separately: it's also !isExpandable
    // (never has children to expand into), but it's a directory, not a file.
    const isAddableToView =
      !isExpandable &&
      !node.isNestedRepository &&
      !node.isIgnored &&
      node.isOutOfView &&
      !!onAddToView;

    // A local status (added/modified/conflicted) means the content is
    // already on disk, so it isn't "undownloaded" even on a virtual clone.
    const isUndownloaded =
      isVirtualizedRepository &&
      !isExpandable &&
      !node.isNestedRepository &&
      !hasConflict &&
      statusAction == null;

    const handleAddToView = (event: React.MouseEvent) => {
      noOpCallback(event);
      onAddToView?.(node);
    };

    const contextMenuProps = node.isInsideSymlink
      ? undefined
      : {
          [contextMenuAttributeName]: node.fullPath,
          [contextMenuNodeTypeAttributeName]: node.type,
          [contextMenuIsNestedRepositoryAttributeName]: node.isNestedRepository
            ? "true"
            : "false",
        };

    return (
      <div css={rowWrapperStyle} style={indent} {...contextMenuProps}>
        <div
          css={[
            fileTreeItemStyle,
            (isSelected || isMultiSelected) && fileTreeItemSelectedStyle,
            fileTreeItemHoverStyle,
            // Dimmed the same way an ignored row is; the cloud badge below
            // is what tells the two apart.
            (node.isIgnored || node.isOutOfView) &&
              !isSelected &&
              !isMultiSelected &&
              fileTreeItemIgnoredStyle,
          ]}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
        >
          {selectable ? (
            <Checkbox
              aria-label={`Select ${node.name}`}
              onClick={noOpCallback}
              onChange={(checked) => onSelectedClick?.(node, checked)}
              checked={node.isStaged}
              disabled={
                selectionDisabled ||
                (node.status?.flagConflict && !node.isConflictUnresolved)
              }
            />
          ) : null}
          <span
            css={fileTreeIconWrapperStyle}
            style={isSelected ? inheritedColorStyle : undefined}
          >
            {icon}
          </span>
          <Text
            css={[
              fileTreeItemTextStyle,
              (isSelected || isMultiSelected) && fileTreeItemTextSelectedStyle,
              ellipsisStyle,
            ]}
            variant="paragraphMD"
          >
            {node.name}
          </Text>
          {node.hasStatusChanges && node.type === "directory" ? (
            <Counter
              css={fileTreeCounterStyle}
              dot
              dotLabel={t("filesTree.files.contains-changes")}
              value={0}
            />
          ) : null}
          <div css={fileTreeActionsStyle}>
            <OverridableSlot
              tag="file-row.actions"
              filePath={node.relativePath}
              nodeType={node.type}
            >
              {node.type === "symlink" ||
              node.isNestedRepository ||
              hasConflict ||
              statusAction != null ? (
                <div css={fileTreeStatusIconStyle}>
                  {node.type === "symlink" ? (
                    <span
                      title={symlinkTooltip}
                      css={fileTreeSymlinkBadgeStyle}
                    >
                      <LinkIcon size={16} />
                    </span>
                  ) : null}
                  {node.isNestedRepository ? (
                    <Tooltip label={t("filesTree.nestedRepository.tooltip")}>
                      <span css={fileTreeNestedRepositoryBadgeStyle}>
                        {/* as="span": AttributeContextMenu's right-click
                        row marker repaints every descendant div grey while
                        open — a div here would lose this badge's color. */}
                        <Tag
                          as="span"
                          size="sm"
                          color="neutral"
                          emphasis="high"
                          icon={<CubeIcon size={12} />}
                          label={t("filesTree.nestedRepository.badge")}
                        />
                      </span>
                    </Tooltip>
                  ) : null}
                  {hasConflict ? (
                    !node.isConflictUnresolved ? (
                      <CheckIcon
                        size={16}
                        css={
                          !isSelected
                            ? fileTreeConflictResolvedIconStyle
                            : STABLE_EMPTY_OBJECT
                        }
                        style={
                          isSelected ? inheritedColorStyle : STABLE_EMPTY_OBJECT
                        }
                      />
                    ) : (
                      <ArrowUpLeftArrowDownRightCollideIcon
                        size={16}
                        css={
                          !isSelected
                            ? fileTreeConflictIconStyle
                            : STABLE_EMPTY_OBJECT
                        }
                        style={
                          isSelected ? inheritedColorStyle : STABLE_EMPTY_OBJECT
                        }
                      />
                    )
                  ) : statusAction != null ? (
                    <span
                      style={{ color: isSelected ? "inherit" : statusColor }}
                    >
                      {statusIcons[statusAction]}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </OverridableSlot>
            {isAddableToView ? (
              <Button
                css={fileTreeAddToViewButtonStyle}
                size="sm"
                variant="ghost"
                disabled={isAddingToView}
                aria-label={t("filesTree.outOfView.addToViewAriaLabel", {
                  name: node.name,
                })}
                onClick={handleAddToView}
              >
                {t("filesTree.outOfView.addToView")}
              </Button>
            ) : null}
            {node.isDirectlyOutOfView ? (
              <Tooltip label={t("filesTree.outOfView.notInViewTooltip")}>
                <span
                  css={fileTreeOutOfViewBadgeStyle}
                  data-testid="out-of-view-badge"
                >
                  <CloudArrowDownIcon size={16} />
                </span>
              </Tooltip>
            ) : null}
            {isUndownloaded ? (
              <Tooltip label={t("filesTree.files.notDownloaded")}>
                <span
                  css={fileTreeUndownloadedBadgeStyle}
                  data-testid="undownloaded-badge"
                  aria-label={t("filesTree.files.notDownloaded")}
                >
                  <CloudIcon size={16} />
                </span>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>
    );
  },
  (prev, next) => {
    // Producers depend on primitives, so these identities are stable; comparing
    // them stops a row keeping a stale closure after a branch switch.
    if (prev.onToggleFolder !== next.onToggleFolder) return false;
    if (prev.onFileClick !== next.onFileClick) return false;
    if (prev.onSelectedClick !== next.onSelectedClick) return false;
    if (prev.onFileMultiSelect !== next.onFileMultiSelect) return false;
    if (prev.onFileDoubleClick !== next.onFileDoubleClick) return false;
    if (prev.onAddToView !== next.onAddToView) return false;
    if (prev.selectionDisabled !== next.selectionDisabled) return false;
    if (prev.selectable !== next.selectable) return false;
    if (prev.level !== next.level) return false;
    if (prev.isExpandable !== next.isExpandable) return false;
    if (prev.isOpen !== next.isOpen) return false;
    if (prev.node.fullPath !== next.node.fullPath) return false;
    if (prev.node.type !== next.node.type) return false;
    if (prev.node.isFetched !== next.node.isFetched) return false;
    if (prev.node.status?.action !== next.node.status?.action) return false;
    if (prev.node.status?.flagConflict !== next.node.status?.flagConflict)
      return false;
    if (prev.node.isConflictUnresolved !== next.node.isConflictUnresolved)
      return false;
    if (prev.node.hasStatusChanges !== next.node.hasStatusChanges) return false;
    if (prev.node.isStaged !== next.node.isStaged) return false;
    if (prev.node.isIgnored !== next.node.isIgnored) return false;
    if (prev.node.isOutOfView !== next.node.isOutOfView) return false;
    if (prev.node.isDirectlyOutOfView !== next.node.isDirectlyOutOfView)
      return false;
    if (prev.node.symlinkTargetType !== next.node.symlinkTargetType)
      return false;
    if (prev.node.symlinkTarget !== next.node.symlinkTarget) return false;
    if (prev.node.isNestedRepository !== next.node.isNestedRepository)
      return false;
    if (prev.node.isInsideSymlink !== next.node.isInsideSymlink) return false;

    const nodePath = `/${next.node.relativePath}`;
    if (
      (prev.selectedFilePath === nodePath) !==
      (next.selectedFilePath === nodePath)
    ) {
      return false;
    }
    const wasMultiSelected =
      prev.multiSelectedFilePaths?.has(nodePath) ?? false;
    const isMultiSelected = next.multiSelectedFilePaths?.has(nodePath) ?? false;
    if (wasMultiSelected !== isMultiSelected) return false;

    if ((prev.isAddingToView ?? false) !== (next.isAddingToView ?? false))
      return false;
    if (
      (prev.isVirtualizedRepository ?? false) !==
      (next.isVirtualizedRepository ?? false)
    )
      return false;

    return true;
  }
);

const FilesTreePlaceholderRow = memo(
  ({
    level,
    text,
    dimmed,
  }: {
    level: number;
    text: string;
    dimmed: boolean;
  }) => (
    <div
      css={fileTreeEmptyItemWrapperStyle}
      style={placeholderIndentStyle(level)}
    >
      <div css={fileTreeEmptyItemStyle}>
        <span css={fileTreeIconWrapperStyle} />
        <Text
          css={[fileTreeItemTextStyle, dimmed && fileTreeHiddenChildrenStyle]}
          variant="paragraphMD"
        >
          {text}
        </Text>
      </div>
    </div>
  )
);

const FilesTreeShowMoreRow = memo(
  ({
    level,
    relativePath,
    remaining,
    isLoading,
    onShowMore,
  }: {
    level: number;
    relativePath: string;
    remaining: number;
    isLoading: boolean;
    onShowMore?: (relativePath: string) => void;
  }) => {
    const { t } = useTranslation();
    const handleClick = useCallback(
      () => onShowMore?.(relativePath),
      [onShowMore, relativePath]
    );
    return (
      <div css={fileTreeEmptyItemWrapperStyle} style={indentStyle(level)}>
        <div css={fileTreeEmptyItemStyle}>
          <span css={fileTreeIconWrapperStyle} />
          <Button
            size="sm"
            variant="ghost"
            disabled={isLoading || !onShowMore}
            onClick={handleClick}
          >
            {t("filesTree.showMore", { count: remaining })}
          </Button>
        </div>
      </div>
    );
  }
);

export interface FilesTreeProps {
  tree: FsNode[];
  // Directories whose listing was cut to a page; each gets a "Show more" row.
  pagination?: FilesTreePagination;
  onShowMore?: (relativePath: string) => void;
  selectedFilePath?: string | null;
  multiSelectedFilePaths?: ReadonlySet<string>;
  selectable?: boolean;
  // Locks only the staging checkboxes; rows stay clickable for preview.
  selectionDisabled?: boolean;
  expandedByDefault?: boolean;
  isLoading?: boolean;
  // Shown above the dimmed tree while isLoading.
  loadingLabel?: string;
  // Out-of-view rows are hidden by default (ref 25652); this shows them
  // dimmed instead, same as an ignored row.
  showOutOfView?: boolean;
  // Scroll element rows are virtualised against. null (ref not attached yet)
  // renders nothing so a large tree never mounts in full; omit to render all.
  scrollElement?: HTMLElement | null;
  onFileClick: (node: FsNode) => void;
  onDirectoryClick?: (node: FsNode, willOpen: boolean) => void;
  onSelectedClick?: (node: FsNode, selected: boolean) => void;
  onFileMultiSelect?: (node: FsNode, event: React.MouseEvent) => void;
  onFileDoubleClick?: (node: FsNode) => void;
  // Out-of-view file card's "Add to view" action.
  onAddToView?: (node: FsNode) => void;
  // True while any Add-to-view request is in flight (only one runs at a time).
  isAddingToView?: boolean;
  // Every file is undownloaded until Lore reports what the store holds
  // (VFS interactive design §3) — Desktop can't tell otherwise, so every
  // file on a virtual clone gets a cloud badge.
  isVirtualizedRepository?: boolean;
}

export const FilesTree = ({
  tree,
  pagination,
  onShowMore,
  selectedFilePath,
  multiSelectedFilePaths,
  selectable = false,
  selectionDisabled = false,
  expandedByDefault = false,
  isLoading = false,
  loadingLabel,
  showOutOfView = false,
  scrollElement,
  onFileClick,
  onDirectoryClick,
  onSelectedClick,
  onFileMultiSelect,
  onFileDoubleClick,
  onAddToView,
  isAddingToView = false,
  isVirtualizedRepository = false,
}: FilesTreeProps) => {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  scrollRef.current = scrollElement ?? null;
  const startMargin = useOffsetInScrollElement(rootRef, scrollElement);
  // Read only when a folder is first flattened, so a selection change doesn't
  // re-flatten every row.
  const selectedFilePathRef = useRef(selectedFilePath);
  selectedFilePathRef.current = selectedFilePath;

  // Only folders the user has toggled, keyed by fullPath so a toggle in one
  // repository doesn't apply to a same-named folder in the next.
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>(
    () => Object.create(null)
  );

  const isOpen = useCallback(
    (node: FsNode) => {
      const override = openOverrides[node.fullPath];
      if (override !== undefined) return override;
      return (
        !!selectedFilePathRef.current?.startsWith(folderOpenStateKey(node)) ||
        (!!node.children && expandedByDefault)
      );
    },
    [openOverrides, expandedByDefault]
  );

  const onToggleFolder = useCallback(
    (node: FsNode, willOpen: boolean) => {
      setOpenOverrides((prev) => {
        const next: Record<string, boolean> = Object.assign(
          Object.create(null),
          prev
        );
        next[node.fullPath] = willOpen;
        return next;
      });
      if (willOpen && !node.isFetched) {
        onDirectoryClick?.(node, true);
      } else if (!willOpen && !isSymlinkToDirectory(node)) {
        onDirectoryClick?.(node, false);
      }
    },
    [onDirectoryClick]
  );

  const rows = useMemo(
    () => flattenFilesTree(tree, { showOutOfView, isOpen, pagination }),
    [tree, showOutOfView, isOpen, pagination]
  );

  const rootHiddenCount = useMemo(
    () =>
      rows.length === 0 && tree.length > 0
        ? splitOutOfViewNodes(tree, showOutOfView).hiddenCount
        : 0,
    [rows.length, tree, showOutOfView]
  );

  const renderRow = (row: FilesTreeRow) => {
    if (row.kind === "node") {
      return (
        <FilesTreeNode
          key={row.key}
          node={row.node}
          level={row.level}
          isExpandable={row.isExpandable}
          isOpen={row.isOpen}
          selectedFilePath={selectedFilePath}
          multiSelectedFilePaths={multiSelectedFilePaths}
          selectable={selectable}
          selectionDisabled={selectionDisabled}
          onToggleFolder={onToggleFolder}
          onFileClick={onFileClick}
          onSelectedClick={onSelectedClick}
          onFileMultiSelect={onFileMultiSelect}
          onFileDoubleClick={onFileDoubleClick}
          onAddToView={onAddToView}
          isAddingToView={isAddingToView}
          isVirtualizedRepository={isVirtualizedRepository}
        />
      );
    }
    if (row.kind === "more") {
      return (
        <FilesTreeShowMoreRow
          key={row.key}
          level={row.level}
          relativePath={row.relativePath}
          remaining={row.remaining}
          isLoading={row.isLoading}
          onShowMore={onShowMore}
        />
      );
    }
    return (
      <FilesTreePlaceholderRow
        key={row.key}
        level={row.level}
        dimmed={row.kind === "hidden"}
        text={
          row.kind === "hidden"
            ? // Every child is out of view and the toggle is off — not
              // genuinely empty, just fully hidden (ref 25652).
              t("filesTree.outOfView.hiddenChildren", {
                count: row.hiddenCount,
              })
            : t("filesTree.folder.empty")
        }
      />
    );
  };

  return (
    <>
      {isLoading && loadingLabel && (
        <div role="status" css={loadingLabelStyle}>
          <Text variant="paragraphMD" color="secondary">
            {loadingLabel}
          </Text>
        </div>
      )}
      <div
        ref={rootRef}
        css={fileTreeWrapperStyle}
        style={isLoading ? loadingStyle : noPaddingStyle}
      >
        {rootHiddenCount > 0 ? (
          // Every root-level entry is out of view and the toggle is off — the
          // empty-view case (ref 25652), not a genuinely empty repository.
          <FilesTreePlaceholderRow
            level={0}
            dimmed
            text={t("filesTree.outOfView.hiddenChildren", {
              count: rootHiddenCount,
            })}
          />
        ) : scrollElement === undefined ? (
          rows.map(renderRow)
        ) : scrollElement ? (
          // Virtualizer reads scrollRef once on mount, so mount it only after the
          // scroll element exists. data + render function builds only rows in view.
          <Virtualizer
            data={rows}
            scrollRef={scrollRef}
            startMargin={startMargin}
          >
            {renderRow}
          </Virtualizer>
        ) : null}
      </div>
    </>
  );
};
