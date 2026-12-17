// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowDownRightArrowUpLeftIcon,
  ArrowUpLeftArrowDownRightIcon,
  Button,
  CheckDoubleIcon,
  InfoCircleFilledIcon,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import { buildRowsFromParsedDiff } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";
import { breakpoints } from "@renderer/theme/breakpoints";
import { spacing } from "@renderer/theme/spacing";
import { diffBaseToTarget } from "@renderer/utils/patchUtils";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ConflictingTextFileSummaryConnected } from "../ConflictingTextFileSummaryConnected";
import { ConflictResultMonacoEditor } from "../ConflictResultMonacoEditor";
import { DynamicConflictsLayout } from "../DynamicConflictsLayout";
import { FilesTreeTextFile } from "../FilesTreeTextFile";

import type { PanelId } from "../DynamicConflictsLayout";
import type { ConflictMergedResult } from "@renderer/state/selectors/selectedFileConflictMergedResultSelector";
import type { ConflictResolvedRows } from "@renderer/state/selectors/selectedFileConflictResolvedRowsSelector";
import type { CssProps } from "@renderer/theme/styles";
import type { ResultBlockRange } from "@renderer/utils/buildMergedResult";
import type { Change } from "@renderer/utils/highlight/gitDiffParse";
import type {
  BlockResolutionChoice,
  BlockResolutions,
  ConflictBlock,
} from "@shared/conflicts";

const containerStyle: CssProps = {
  flex: 1,
  display: "flex",
  minHeight: 0,
  overflow: "hidden",
};

const textFileWrapperStyle: CssProps = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  border: `1px solid ${themeVars.color.border.subtle}`,
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  borderRadius: "5px 5px 0 0",
};

const textFileWrapperLeftStyle: CssProps = { borderRight: 0 };

const textFileWrapperRightStyle: CssProps = {
  borderLeft: `1px solid ${themeVars.color.neutral[100]}`,
};

const textFileHeaderStyle: CssProps = {
  display: "flex",
  minHeight: "33px",
  alignItems: "center",
  gap: spacing(2),
  background: themeVars.color.neutral[200],
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
  padding: spacing(1, 2),
  flexShrink: 0,
  flexWrap: "wrap",
};

const textFileHeaderLabelStyle: CssProps = {
  flex: 1,
  minWidth: 0,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const acceptAllButtonStyle: CssProps = {
  minHeight: "24px",
  flexShrink: 0,
};

// Labelled button at >= lg, icon-only (with tooltip) below lg. Two triggers
// because the tooltip popup is portaled out of a container query's reach.
const acceptButtonWideStyle: CssProps = {
  display: "none",
  [breakpoints.lg]: {
    display: "inline-flex",
  },
};

const acceptButtonNarrowStyle: CssProps = {
  display: "inline-flex",
  [breakpoints.lg]: {
    display: "none",
  },
};

const fullscreenToggleStyle: CssProps = {
  marginLeft: "auto",
  flexShrink: 0,
};

const textFileContentStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  contain: "strict",
  willChange: "scroll-position",
};

// Monaco manages its own scrolling — don't use contain:strict or overflow:auto.
// Must be a flex container so the child can size via flex:1.
const monacoContentStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
};

const deletedFileBannerStyle: CssProps = {
  padding: spacing(1, 2),
  background: themeVars.color.background.fill.warning.secondary,
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
  flexShrink: 0,
};

const deletedFileBannerRowStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  textAlign: "center",
  gap: spacing(0.5),
  [breakpoints.lg]: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    textAlign: "left",
  },
};

const deletedFileBannerLabelStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(1),
  whiteSpace: "nowrap",
  color: themeVars.color.foreground.inverse,
  "& svg": {
    color: `${themeVars.color.foreground.inverse} !important`,
  },
};

const deletedFileBannerTextStyle: CssProps = {
  color: `${themeVars.color.foreground.inverse} !important`,
};

const deletedFileBannerActionStyle: CssProps = {
  flexShrink: 0,
  color: `${themeVars.color.foreground.inverse} !important`,
  textDecoration: "underline !important",
  textUnderlineOffset: themeVars.size.dimension[3],
  "&:hover, &:active, &:focus": {
    color: `${themeVars.color.foreground.inverse} !important`,
  },
};

const deletedFileHeaderActionsStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(0.5),
  flexShrink: 0,
};

// Full-width banner above the panels once the deletion is accepted.
const markedForDeleteBannerStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: spacing(1),
  marginTop: spacing(2),
  padding: spacing(1.5, 2),
  background: themeVars.color.background.fill.warning.secondary,
  borderRadius: spacing(1),
  flexShrink: 0,
};

const markedForDeleteLabelStyle: CssProps = {
  color: themeVars.color.foreground.inverse,
};

interface IFullscreenToggleButtonProps {
  panelId: PanelId;
  activePanel: PanelId | null;
  onToggle: (id: PanelId) => void;
}

const noop = () => {};

const FullscreenToggleButton = memo(
  ({ panelId, activePanel, onToggle }: IFullscreenToggleButtonProps) => {
    const onClick = useCallback(() => onToggle(panelId), [panelId, onToggle]);
    return (
      <Button
        css={fullscreenToggleStyle}
        variant="ghost"
        size="md"
        aria-label="toggle-fullscreen"
        icon={
          activePanel === panelId ? (
            <ArrowDownRightArrowUpLeftIcon />
          ) : (
            <ArrowUpLeftArrowDownRightIcon />
          )
        }
        onClick={onClick}
      />
    );
  }
);

interface ICollapsibleAcceptButtonProps {
  label: string;
  onClick?: () => void;
}

// Labelled button at >= lg; icon-only (with tooltip) below lg. The tooltip is
// on the narrow variant only, so it never duplicates a visible label.
const CollapsibleAcceptButton = memo(
  ({ label, onClick }: ICollapsibleAcceptButtonProps) => (
    <>
      <Button
        css={[acceptAllButtonStyle, acceptButtonWideStyle]}
        variant="outline"
        size="md"
        aria-label={label}
        icon={<CheckDoubleIcon />}
        onClick={onClick}
      >
        {label}
      </Button>
      <Tooltip label={label}>
        <Button
          css={[acceptAllButtonStyle, acceptButtonNarrowStyle]}
          variant="outline"
          size="md"
          aria-label={label}
          icon={<CheckDoubleIcon />}
          onClick={onClick}
        />
      </Tooltip>
    </>
  )
);

interface IDeletedFileBannerProps {
  actionLabel: string;
  onAccept?: () => void;
}

// Warning banner for the panel whose side deleted the file. Shared by both
// panels — only the action handler and label differ.
const DeletedFileBanner = memo(
  ({ actionLabel, onAccept }: IDeletedFileBannerProps) => {
    const { t } = useTranslation();
    return (
      <div css={deletedFileBannerStyle}>
        <div css={deletedFileBannerRowStyle}>
          <div css={deletedFileBannerLabelStyle}>
            <InfoCircleFilledIcon size={20} />
            <Text variant="uiMD" css={deletedFileBannerTextStyle}>
              {t("conflicts.fileDeleted")}
            </Text>
          </div>
          {onAccept && (
            <Button
              css={deletedFileBannerActionStyle}
              variant="ghost"
              size="md"
              onClick={onAccept}
            >
              {actionLabel}
            </Button>
          )}
        </div>
      </div>
    );
  }
);

export interface IFilesTreeConflictingTextFileProps {
  filePath: string;
  fileConflict: ConflictResolvedRows;
  blockResolutions?: BlockResolutions | null;
  onBlockAction?: (blockIndex: number, choice: BlockResolutionChoice) => void;
  onAcceptAllCurrent?: () => void;
  onAcceptAllIncoming?: () => void;
  mergedResult?: ConflictMergedResult | null;
  resultFileSize?: number;
  showResult?: boolean;
  currentBranchAtRevision: string | null;
  incomingBranchAtRevision: string | null;
  // Branch the merged Result reflects (the accepted side); defaults to current.
  resultBranchAtRevision?: string | null;
  manuallyEditedBlocks?: Record<number, true>;
  onBlockManuallyEdited?: (blockIndex: number) => void;
  onContentEdited?: () => void;
  onContentSaved?: (
    content: string,
    size: number,
    isLatest: boolean,
    saved: { repositoryId: string; filePath: string }
  ) => void;
  onBlockResetToBase?: (blockIndex: number) => void;
  conflictContentRevision?: number;
  conflictEditedContent?: string;
  // Deleted-file conflict: current branch deleted the file, incoming modified it.
  isCurrentFileDeleted?: boolean;
  // Deleted-file conflict: incoming branch deleted the file, current modified it.
  isIncomingFileDeleted?: boolean;
  onAcceptCurrentDeletion?: () => void;
  onAcceptIncomingAfterDeletion?: () => void;
  // Deletion accepted: show the marked-for-delete banner + Undo, dim the panels,
  // hide the per-panel actions.
  isMarkedForDelete?: boolean;
  onUndoDelete?: () => void;
}

export const FilesTreeConflictingTextFile = ({
  filePath,
  fileConflict,
  blockResolutions,
  onBlockAction,
  onAcceptAllCurrent,
  onAcceptAllIncoming,
  mergedResult,
  resultFileSize = 0,
  showResult = false,
  currentBranchAtRevision,
  incomingBranchAtRevision,
  resultBranchAtRevision,
  manuallyEditedBlocks = STABLE_EMPTY_OBJECT,
  onBlockManuallyEdited,
  onContentEdited,
  onContentSaved,
  onBlockResetToBase,
  conflictContentRevision = 0,
  conflictEditedContent,
  isCurrentFileDeleted = false,
  isIncomingFileDeleted = false,
  onAcceptCurrentDeletion,
  onAcceptIncomingAfterDeletion,
  isMarkedForDelete = false,
  onUndoDelete,
}: IFilesTreeConflictingTextFileProps) => {
  const { t } = useTranslation();

  const [fullscreenPanel, setFullscreenPanel] = useState<PanelId | null>(null);

  const toggleFullscreen = useCallback((id: PanelId) => {
    setFullscreenPanel((prev) => (prev === id ? null : id));
  }, []);

  const currentScrollRef = useRef<HTMLDivElement>(null);
  const incomingScrollRef = useRef<HTMLDivElement>(null);
  const baseScrollRef = useRef<HTMLDivElement>(null);
  const [monacoExternalScroll, setMonacoExternalScroll] = useState<{
    top: number;
    left: number;
  }>({ top: 0, left: 0 });
  const syncScrollRafRef = useRef<number | null>(null);
  // Panel driving the scroll; only its events propagate. `null` means Monaco.
  const activePanel = useRef<HTMLDivElement | null>(null);
  // Panel whose scrollbar is held; sync never writes to it or it fights the drag.
  const heldPanel = useRef<HTMLDivElement | null>(null);

  const onPanelWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    // While a scrollbar is held, wheel events drive it, not the hovered panel.
    const held = heldPanel.current;
    if (held && held !== e.currentTarget) {
      activePanel.current = held;
      held.scrollTop += e.deltaY;
      held.scrollLeft += e.deltaX;
      return;
    }
    activePanel.current = e.currentTarget;
  }, []);

  const onPanelPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      activePanel.current = e.currentTarget;
      heldPanel.current = e.currentTarget;
    },
    []
  );

  useEffect(() => {
    const clearHeld = () => {
      heldPanel.current = null;
    };
    window.addEventListener("pointerup", clearHeld);
    window.addEventListener("pointercancel", clearHeld);
    return () => {
      window.removeEventListener("pointerup", clearHeld);
      window.removeEventListener("pointercancel", clearHeld);
    };
  }, []);

  const syncScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    // Only the active panel propagates, avoiding feedback loops and oscillation.
    if (e.currentTarget !== activePanel.current) return;

    // Capture now — e.currentTarget is nulled once the handler returns.
    const source = e.currentTarget;
    const { scrollTop, scrollLeft } = source;

    // Coalesce rapid scrolls into one frame.
    if (syncScrollRafRef.current !== null) {
      cancelAnimationFrame(syncScrollRafRef.current);
    }
    syncScrollRafRef.current = requestAnimationFrame(() => {
      syncScrollRafRef.current = null;
      const refs = [currentScrollRef, incomingScrollRef, baseScrollRef];
      for (const ref of refs) {
        if (ref.current && ref.current !== source) {
          ref.current.scrollTop = scrollTop;
          ref.current.scrollLeft = scrollLeft;
          // Nudge the virtualizer to recalc visible rows.
          ref.current.dispatchEvent(new Event("scroll"));
        }
      }
      // Keep Monaco in step; it guards its own echo.
      setMonacoExternalScroll({ top: scrollTop, left: scrollLeft });
    });
  }, []);

  const handleMonacoScroll = useCallback(
    (scrollTop: number, scrollLeft: number) => {
      // External pushes are filtered upstream, so this is a genuine Monaco scroll.
      activePanel.current = null;
      const refs = [currentScrollRef, incomingScrollRef, baseScrollRef];
      for (const ref of refs) {
        if (ref.current && ref.current !== heldPanel.current) {
          ref.current.scrollTop = scrollTop;
          ref.current.scrollLeft = scrollLeft;
          ref.current.dispatchEvent(new Event("scroll"));
        }
      }
    },
    []
  );

  const currentContent = useMemo(() => {
    // Incoming deleted the file: offer Accept Current; otherwise Accept All
    // Current. Hidden once a resolution is accepted (no Ignore for delete).
    const headerAction =
      !isMarkedForDelete &&
      (isIncomingFileDeleted
        ? onAcceptCurrentDeletion && (
            <div css={deletedFileHeaderActionsStyle}>
              <CollapsibleAcceptButton
                label={t("conflicts.acceptCurrent")}
                onClick={onAcceptCurrentDeletion}
              />
            </div>
          )
        : !isCurrentFileDeleted &&
          onAcceptAllCurrent && (
            <CollapsibleAcceptButton
              label={t("conflicts.acceptAllCurrent")}
              onClick={onAcceptAllCurrent}
            />
          ));

    return (
      <div css={[textFileWrapperStyle, textFileWrapperLeftStyle]}>
        <div css={textFileHeaderStyle}>
          {headerAction}
          <Text variant="uiMD" color="secondary" css={textFileHeaderLabelStyle}>
            {t("current")}
            {currentBranchAtRevision ? `: ${currentBranchAtRevision}` : ""}
          </Text>
          <FullscreenToggleButton
            panelId="current"
            activePanel={fullscreenPanel}
            onToggle={toggleFullscreen}
          />
        </div>
        {isCurrentFileDeleted && !isMarkedForDelete && (
          <DeletedFileBanner
            actionLabel={t("conflicts.fileDeleted.acceptCurrentAndDelete")}
            onAccept={onAcceptCurrentDeletion}
          />
        )}
        {!isCurrentFileDeleted && (
          <div
            css={textFileContentStyle}
            ref={currentScrollRef}
            onScroll={syncScroll}
            onWheel={onPanelWheel}
            onPointerDown={onPanelPointerDown}
          >
            <FilesTreeTextFile
              filePath={filePath}
              file={fileConflict.ours}
              scrollingRef={currentScrollRef}
              panelSide="current"
              blockResolutions={blockResolutions}
              onBlockAction={onBlockAction}
              manuallyEditedBlocks={manuallyEditedBlocks}
              noWrap
              maxLineChars={fileConflict.maxLineLength}
            />
          </div>
        )}
        {!isCurrentFileDeleted && (
          <ConflictingTextFileSummaryConnected data={fileConflict.ours} />
        )}
      </div>
    );
  }, [
    isCurrentFileDeleted,
    isIncomingFileDeleted,
    isMarkedForDelete,
    onAcceptAllCurrent,
    onAcceptCurrentDeletion,
    t,
    currentBranchAtRevision,
    syncScroll,
    onPanelWheel,
    onPanelPointerDown,
    filePath,
    fileConflict.ours,
    fileConflict.maxLineLength,
    blockResolutions,
    onBlockAction,
    manuallyEditedBlocks,
    fullscreenPanel,
    toggleFullscreen,
  ]);

  const incomingContent = useMemo(() => {
    // Current deleted the file: offer Accept Incoming; otherwise Accept All
    // Incoming. Hidden once a resolution is accepted (no Ignore for delete).
    const headerAction =
      !isMarkedForDelete &&
      (isCurrentFileDeleted
        ? onAcceptIncomingAfterDeletion && (
            <div css={deletedFileHeaderActionsStyle}>
              <CollapsibleAcceptButton
                label={t("conflicts.acceptIncoming")}
                onClick={onAcceptIncomingAfterDeletion}
              />
            </div>
          )
        : !isIncomingFileDeleted &&
          onAcceptAllIncoming && (
            <CollapsibleAcceptButton
              label={t("conflicts.acceptAllIncoming")}
              onClick={onAcceptAllIncoming}
            />
          ));

    return (
      <div css={[textFileWrapperStyle, textFileWrapperRightStyle]}>
        <div css={textFileHeaderStyle}>
          {headerAction}
          <Text variant="uiMD" color="secondary" css={textFileHeaderLabelStyle}>
            {t("incoming")}
            {incomingBranchAtRevision ? `: ${incomingBranchAtRevision}` : ""}
          </Text>
          <FullscreenToggleButton
            panelId="incoming"
            activePanel={fullscreenPanel}
            onToggle={toggleFullscreen}
          />
        </div>
        {isIncomingFileDeleted && !isMarkedForDelete && (
          <DeletedFileBanner
            actionLabel={t("conflicts.fileDeleted.acceptIncomingAndDelete")}
            onAccept={onAcceptIncomingAfterDeletion}
          />
        )}
        {!isIncomingFileDeleted && (
          <div
            css={textFileContentStyle}
            ref={incomingScrollRef}
            onScroll={syncScroll}
            onWheel={onPanelWheel}
            onPointerDown={onPanelPointerDown}
          >
            <FilesTreeTextFile
              filePath={filePath}
              file={fileConflict.theirs}
              scrollingRef={incomingScrollRef}
              panelSide="incoming"
              blockResolutions={blockResolutions}
              onBlockAction={onBlockAction}
              manuallyEditedBlocks={manuallyEditedBlocks}
              noWrap
              maxLineChars={fileConflict.maxLineLength}
            />
          </div>
        )}
        {!isIncomingFileDeleted && (
          <ConflictingTextFileSummaryConnected data={fileConflict.theirs} />
        )}
      </div>
    );
  }, [
    isCurrentFileDeleted,
    isIncomingFileDeleted,
    isMarkedForDelete,
    onAcceptAllIncoming,
    onAcceptIncomingAfterDeletion,
    t,
    incomingBranchAtRevision,
    syncScroll,
    onPanelWheel,
    onPanelPointerDown,
    filePath,
    fileConflict.theirs,
    fileConflict.maxLineLength,
    blockResolutions,
    onBlockAction,
    manuallyEditedBlocks,
    fullscreenPanel,
    toggleFullscreen,
  ]);

  const baseContent = useMemo(
    () => (
      <div css={[textFileWrapperStyle]}>
        <div css={textFileHeaderStyle}>
          <Text variant="uiMD" color="secondary" css={textFileHeaderLabelStyle}>
            {t("base")}
            {currentBranchAtRevision ? `: ${currentBranchAtRevision}` : ""}
          </Text>
          <FullscreenToggleButton
            panelId="base"
            activePanel={fullscreenPanel}
            onToggle={toggleFullscreen}
          />
        </div>
        <div
          css={textFileContentStyle}
          ref={baseScrollRef}
          onScroll={syncScroll}
          onWheel={onPanelWheel}
          onPointerDown={onPanelPointerDown}
        >
          <FilesTreeTextFile
            filePath={filePath}
            file={fileConflict.base}
            scrollingRef={baseScrollRef}
            panelSide="base"
            blockResolutions={blockResolutions}
            noWrap
            maxLineChars={fileConflict.maxLineLength}
          />
        </div>
        <ConflictingTextFileSummaryConnected data={fileConflict.base} />
      </div>
    ),
    [
      filePath,
      fileConflict.base,
      fileConflict.maxLineLength,
      blockResolutions,
      syncScroll,
      onPanelWheel,
      onPanelPointerDown,
      fullscreenPanel,
      toggleFullscreen,
      t,
      currentBranchAtRevision,
    ]
  );

  const resultSummaryData = useMemo(
    () => ({ size: resultFileSize }),
    [resultFileSize]
  );

  const handleBlockManuallyEdited = useCallback(
    (blockIndex: number) => {
      onBlockManuallyEdited?.(blockIndex);
    },
    [onBlockManuallyEdited]
  );

  // Stores the block ranges (in saved-content coordinate space) captured at
  // the most recent save. Used to restore correct conflict marker positions
  // on editor remount (e.g. after maximizing/minimizing the Result panel)
  // when conflictEditedContent differs from the original merged content.
  const storedBlockRangesRef = useRef<ResultBlockRange[] | null>(null);

  useEffect(() => {
    storedBlockRangesRef.current = null;
  }, [filePath]);

  const handleResultContentSaved = useCallback(
    (
      content: string,
      blockRanges: ResultBlockRange[],
      size: number,
      isLatest: boolean,
      saved: { repositoryId: string; filePath: string }
    ) => {
      if (saved.filePath === filePath.replace(/^\//, "")) {
        storedBlockRangesRef.current = blockRanges;
      }
      onContentSaved?.(content, size, isLatest, saved);
    },
    [onContentSaved, filePath]
  );

  // Build augmented content that includes non-conflict deleted lines
  // so Monaco can show them as regular lines with red decorations.
  // Also computes adjusted block ranges and line number lists.
  //
  // When the user has manually edited and saved content in the result
  // panel, `conflictEditedContent` holds the last-saved text. We diff
  // it against base to compute green (insert) lines so decorations
  // survive remount. Deleted-line interleaving is skipped because the
  // edited content may have arbitrary line changes.
  const augmentedResult = useMemo(() => {
    if (!mergedResult) return null;

    if (conflictEditedContent !== undefined) {
      const baseContent = fileConflict.base.content;

      // Build a set of line numbers inside conflict block ranges
      // so we can exclude them from non-conflict insert decoration.
      const blockLineSet = new Set<number>();
      for (const r of mergedResult.resultBlockRanges) {
        const end = Math.max(r.startLine, r.endLine);
        for (let ln = r.startLine; ln <= end; ln++) {
          blockLineSet.add(ln);
        }
      }

      // Diff edited content vs base to find insert lines
      let parsedDiff: Change[] | null = null;
      try {
        const diff = diffBaseToTarget(
          filePath,
          baseContent,
          conflictEditedContent
        );
        if (diff.length > 0) parsedDiff = diff;
      } catch {
        // Fallback to no diff — no green lines
      }

      const rows = buildRowsFromParsedDiff({
        path: filePath,
        content: conflictEditedContent,
        parsedDiff,
      });

      const insertLines: number[] = [];
      for (const row of rows.rows) {
        if (
          row.kind === "line" &&
          row.isInsert &&
          !blockLineSet.has(row.lineNumber)
        ) {
          insertLines.push(row.lineNumber);
        }
      }

      return {
        content: conflictEditedContent,
        insertLines,
        deletedLines: [] as number[],
        // Use block ranges captured at save time when available. These reflect
        // the actual tracked positions in the saved content (accounting for any
        // lines the user added before or within conflict regions). Fall back to
        // mergedResult ranges when no save has occurred yet for this content.
        blockRanges:
          storedBlockRangesRef.current ?? mergedResult.resultBlockRanges,
      };
    }

    const contentLines = mergedResult.content.split("\n");
    const augLines: string[] = [];
    const insertLines: number[] = [];
    const deletedLines: number[] = [];
    const lineMap: Record<number, number> = {};

    let augLine = 0;
    for (const row of mergedResult.rows) {
      if (row.kind === "deleted" && row.conflictBlockIndex === undefined) {
        augLine++;
        augLines.push(row.content);
        deletedLines.push(augLine);
      } else if (row.kind === "line") {
        augLine++;
        augLines.push(contentLines[row.lineNumber - 1]);
        lineMap[row.lineNumber] = augLine;
        if (row.isInsert && row.conflictBlockIndex === undefined) {
          insertLines.push(augLine);
        }
      }
    }

    const blockRanges = mergedResult.resultBlockRanges.map((r) => ({
      blockIndex: r.blockIndex,
      startLine: lineMap[r.startLine] ?? r.startLine,
      endLine: lineMap[r.endLine] ?? r.endLine,
    }));

    return {
      content: augLines.join("\n"),
      insertLines,
      deletedLines,
      blockRanges,
    };
  }, [
    mergedResult,
    conflictEditedContent,
    fileConflict.base.content,
    filePath,
  ]);

  const placeholderBlocks = useMemo(() => {
    const blocks: Record<number, true> = {};
    for (const r of mergedResult?.resultBlockRanges ?? []) {
      if (r.isPlaceholder) blocks[r.blockIndex] = true;
    }
    return blocks;
  }, [mergedResult]);

  const resultContent = useMemo(
    () => (
      <div css={[textFileWrapperStyle]}>
        <div css={textFileHeaderStyle}>
          <Text variant="uiMD" color="secondary" css={textFileHeaderLabelStyle}>
            {t("result")}
            {resultBranchAtRevision
              ? `: ${resultBranchAtRevision.split("@")[0]}`
              : ""}
          </Text>
          <FullscreenToggleButton
            panelId="result"
            activePanel={fullscreenPanel}
            onToggle={toggleFullscreen}
          />
        </div>
        {augmentedResult ? (
          <div css={monacoContentStyle}>
            <ConflictResultMonacoEditor
              filePath={filePath}
              content={augmentedResult.content}
              resultBlockRanges={augmentedResult.blockRanges}
              conflictBlocks={fileConflict.conflictBlocks as ConflictBlock[]}
              blockResolutions={blockResolutions ?? null}
              manuallyEditedBlocks={manuallyEditedBlocks}
              placeholderBlocks={placeholderBlocks}
              onBlockManuallyEdited={handleBlockManuallyEdited}
              onContentEdited={onContentEdited ?? noop}
              onContentSaved={handleResultContentSaved}
              onBlockResetToBase={onBlockResetToBase}
              nonConflictInsertLines={augmentedResult.insertLines}
              nonConflictDeletedLines={augmentedResult.deletedLines}
              onScroll={handleMonacoScroll}
              externalScrollTop={monacoExternalScroll.top}
              externalScrollLeft={monacoExternalScroll.left}
              conflictContentRevision={conflictContentRevision}
            />
          </div>
        ) : (
          <div css={textFileContentStyle} />
        )}
        {mergedResult && (
          <ConflictingTextFileSummaryConnected data={resultSummaryData} />
        )}
      </div>
    ),

    [
      filePath,
      augmentedResult,
      mergedResult,
      blockResolutions,
      manuallyEditedBlocks,
      placeholderBlocks,
      handleBlockManuallyEdited,
      onContentEdited,
      handleResultContentSaved,
      onBlockResetToBase,
      handleMonacoScroll,
      monacoExternalScroll,
      conflictContentRevision,
      fullscreenPanel,
      toggleFullscreen,
      t,
      resultBranchAtRevision,
      resultSummaryData,
      fileConflict.conflictBlocks,
    ]
  );

  const markedForDeleteBanner = isMarkedForDelete ? (
    <div css={markedForDeleteBannerStyle}>
      <div css={deletedFileBannerLabelStyle}>
        <InfoCircleFilledIcon size={20} />
        <Text variant="uiMD" css={markedForDeleteLabelStyle}>
          {t("conflicts.fileDeleted.markedForDelete")}
        </Text>
      </div>
      {onUndoDelete && (
        <Button
          css={deletedFileBannerActionStyle}
          variant="ghost"
          size="sm"
          onClick={onUndoDelete}
        >
          {t("conflicts.fileDeleted.undo")}
        </Button>
      )}
    </div>
  ) : undefined;

  return (
    <div css={containerStyle}>
      <DynamicConflictsLayout
        current={currentContent}
        incoming={incomingContent}
        base={baseContent}
        result={showResult ? resultContent : undefined}
        conflictCount={fileConflict.conflictBlocks.length}
        fullscreenPanel={fullscreenPanel}
        banner={markedForDeleteBanner}
        contentDisabled={isMarkedForDelete}
      />
    </div>
  );
};
