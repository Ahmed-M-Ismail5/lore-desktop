// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  ExclamationCircleIcon,
  FileIcon,
  ProgressIndicator,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { useOffsetInScrollElement } from "@renderer/components/FilesTree/useOffsetInScrollElement";
import { spacing } from "@renderer/theme/spacing";
import { labelForAssetKey } from "@renderer/utils/assetMetadataLabels";
import { formatFileSize } from "@renderer/utils/formatFileSize";
import {
  MAX_FORCE_LOAD_BYTES,
  PREVIEWABLE_BINARY_EXTENSIONS,
  TEXT_PREVIEW_MAX_BYTES,
} from "@shared/fs";
import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import type { FilesTreeFile } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";
import type { CssProps } from "@renderer/theme/styles";
import type { CSSProperties } from "react";

const containerStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  width: "100%",
  overflow: "auto",
};

const centeredStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  justifyContent: "center",
  alignItems: "center",
  height: "100%",
  width: "100%",
  padding: spacing(2),
  gap: spacing(),
};

const thumbnailSectionStyle: CssProps = {
  display: "flex",
  justifyContent: "center",
  alignItems: "center",
  padding: spacing(4),
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
  background: themeVars.color.background.elevated.low,
};

const thumbnailImgStyle: CssProps = {
  maxWidth: "100%",
  maxHeight: "320px",
  height: "fit-content",
  width: "fit-content",
};

const thumbnailPlaceholderStyle: CssProps = {
  display: "flex",
  justifyContent: "center",
  alignItems: "center",
  minHeight: "192px",
  padding: spacing(4),
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
  background: themeVars.color.background.elevated.low,
};

const captionStyle: CssProps = {
  padding: spacing(1, 4),
  color: themeVars.color.foreground.secondary,
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
  background: themeVars.color.background.elevated.low,
};

const rowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: spacing(25),
  padding: spacing(1, 4),
};

const rowEvenStyle: CSSProperties = {
  background: themeVars.color.background.elevated.low,
};

const rowKeyStyle: CssProps = {
  flexShrink: 0,
};

const rowValueStyle: CssProps = {
  flex: "1 1 0",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  textAlign: "right",
};

// Long values wrap in the right column (clamped) with the key top-aligned
// instead of stacking; full text stays in the title tooltip.
const LONG_VALUE_CHARS = 48;
const LONG_VALUE_LINE_CLAMP = 3;

const rowLongStyle: CSSProperties = {
  alignItems: "flex-start",
  padding: spacing(2, 4),
};

const rowValueLongStyle: CSSProperties = {
  whiteSpace: "normal",
  wordBreak: "break-word",
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: LONG_VALUE_LINE_CLAMP,
};

// ProgressIndicator has no size prop; size is controlled via css (see
// ScanRepositoryBannerConnected for the same pattern).
const spinnerStyle: CssProps = {
  flexShrink: 0,
  width: "20px",
  height: "20px",
};

const renderMetadataRow = (
  tag: { key: string; value: string },
  index: number
) => {
  const isLong = tag.value.length > LONG_VALUE_CHARS;
  return (
    <div
      key={tag.key}
      css={rowStyle}
      style={{
        ...(index % 2 === 0 && rowEvenStyle),
        ...(isLong && rowLongStyle),
      }}
    >
      <Text variant="uiSM" css={rowKeyStyle}>
        {labelForAssetKey(tag.key)}
      </Text>
      <Text
        variant="uiSM"
        css={rowValueStyle}
        style={isLong ? rowValueLongStyle : undefined}
        title={tag.value}
      >
        {tag.value}
      </Text>
    </div>
  );
};

// Gates a file over the preview-size limit (readFileForRenderer.ts) behind an
// explicit load, per the VFS interactive design (§3): size + "Load preview"
// instead of fetching immediately, a spinner only once the load has run a
// while, and Cancel/Retry. Owned by FilesTreeBinaryFileConnected.
export interface IFilesTreeBinaryFilePreviewLoad {
  phase: "idle" | "waiting" | "error";
  // Only meaningful while phase is "waiting" — set after a short delay so a
  // fast read never flashes a spinner.
  showSpinner: boolean;
  // Swaps the button's label from "Load preview" to "Try again".
  wasCancelled: boolean;
  errorMessage?: string;
  onLoad: () => void;
  onCancel: () => void;
}

export interface IFilesTreeBinaryFileProps {
  filePath: string;
  file: FilesTreeFile;
  previewLoad?: IFilesTreeBinaryFilePreviewLoad;
}

// Renders metadata table + optional thumbnail for .uasset/.umap files;
// every other binary gets the "preview not supported" state, as in the web client.
export const FilesTreeBinaryFile = memo(function FilesTreeBinaryFile({
  filePath,
  file,
  previewLoad,
}: IFilesTreeBinaryFileProps) {
  const { t } = useTranslation();
  const fileName = filePath.split("/").pop() ?? "";
  const dotIndex = fileName.lastIndexOf(".");
  const extension =
    dotIndex > 0 ? fileName.slice(dotIndex + 1).toLowerCase() : "";
  // Large binaries load without content, so size comes from byteLength; it is
  // 0 only when unknown (a deleted file), since an empty file is never binary.
  const byteLength = file.byteLength ?? 0;
  const isTooLargeToPreview = !!file.isTooLargeToPreview;
  // An oversized file states its size against the limit on its own line.
  const details = [
    extension && `${extension.toUpperCase()} file`,
    !isTooLargeToPreview &&
      byteLength > 0 &&
      `${Math.ceil(byteLength / 1024)} KB`,
  ]
    .filter(Boolean)
    .join(", ");
  const sizeLimitNotice =
    isTooLargeToPreview && byteLength > 0
      ? t("filesTree.files.too-large-to-preview-size", {
          size: formatFileSize(byteLength),
          limit: formatFileSize(
            file.exceedsForceLoadLimit
              ? MAX_FORCE_LOAD_BYTES
              : TEXT_PREVIEW_MAX_BYTES
          ),
        })
      : null;

  const isUasset = PREVIEWABLE_BINARY_EXTENSIONS.has(extension);

  const preview = isUasset ? file.uassetPreview : null;
  const metadata = preview?.metadata ?? [];
  const thumbnail = preview?.thumbnail ?? null;

  // The button a keyboard user just activated unmounts on every phase
  // change, so focus is moved to whichever control replaces it instead of
  // falling back to the document body.
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const phase = previewLoad?.phase;
  const showSpinner = previewLoad?.showSpinner;
  useEffect(() => {
    if (phase === "waiting" && showSpinner) cancelButtonRef.current?.focus();
  }, [phase, showSpinner]);
  useEffect(() => {
    if (phase === "error") retryButtonRef.current?.focus();
  }, [phase]);

  // Virtualizer reads scrollRef once on mount, so the list mounts only after
  // the scroll container exists.
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null
  );
  const scrollRef = useRef<HTMLElement | null>(null);
  scrollRef.current = scrollElement;
  const [thumbnailSrc, setThumbnailSrc] = useState<string | null>(null);
  const [thumbnailRevision, setThumbnailRevision] = useState(0);
  const prevBlobUrl = useRef<string | null>(null);
  useEffect(() => {
    if (prevBlobUrl.current) {
      URL.revokeObjectURL(prevBlobUrl.current);
      prevBlobUrl.current = null;
    }
    if (!thumbnail) {
      setThumbnailSrc(null);
      return;
    }
    const url = URL.createObjectURL(
      new Blob([thumbnail.data], { type: thumbnail.mime })
    );
    prevBlobUrl.current = url;
    setThumbnailSrc(url);
    return () => {
      URL.revokeObjectURL(url);
      prevBlobUrl.current = null;
    };
  }, [thumbnail]);

  const listRef = useRef<HTMLDivElement>(null);
  const startMargin = useOffsetInScrollElement(
    listRef,
    scrollElement,
    `${thumbnailSrc ?? ""}:${thumbnailRevision}`
  );

  if (isTooLargeToPreview && previewLoad) {
    if (previewLoad.phase === "error") {
      return (
        <div css={centeredStyle} role="status">
          <ExclamationCircleIcon size={32} color="secondary" aria-hidden />
          <Text variant="headingSM">{previewLoad.errorMessage}</Text>
          <Button
            ref={retryButtonRef}
            size="md"
            variant="solid"
            onClick={previewLoad.onLoad}
          >
            {t("filesTree.files.downloadRetry")}
          </Button>
        </div>
      );
    }
    if (previewLoad.phase === "waiting") {
      // First second of the load: nothing shown yet (avoids flicker).
      if (!previewLoad.showSpinner) {
        return (
          <div css={centeredStyle}>
            <FileIcon size={32} color="secondary" aria-hidden />
          </div>
        );
      }
      return (
        <div css={centeredStyle} role="status">
          <ProgressIndicator
            variant="circular"
            aria-label={t("filesTree.files.downloadingFromServer")}
            css={spinnerStyle}
          />
          <Text variant="headingSM">
            {t("filesTree.files.downloadingFromServer")}
          </Text>
          <Button
            ref={cancelButtonRef}
            size="md"
            variant="outline"
            onClick={previewLoad.onCancel}
          >
            {t("filesTree.files.downloadCancel")}
          </Button>
        </div>
      );
    }
    return (
      <div css={centeredStyle}>
        <FileIcon
          size={32}
          color="secondary"
          aria-hidden
          data-testid="preview-unsupported-icon"
        />
        <Text variant="headingSM">
          {t("filesTree.files.too-large-to-preview")}
        </Text>
        {sizeLimitNotice && (
          <Text variant="uiSM" color="secondary">
            {sizeLimitNotice}
          </Text>
        )}
        {details && (
          <Text variant="uiSM" color="secondary">
            {details}
          </Text>
        )}
        <Button size="md" variant="solid" onClick={previewLoad.onLoad}>
          {previewLoad.wasCancelled
            ? t("filesTree.files.loadPreviewRetry")
            : t("filesTree.files.loadPreview", {
                size: formatFileSize(byteLength),
              })}
        </Button>
      </div>
    );
  }

  if (!isUasset || (metadata.length === 0 && !thumbnailSrc)) {
    return (
      <div css={centeredStyle}>
        <FileIcon
          size={32}
          color="secondary"
          aria-hidden
          data-testid="preview-unsupported-icon"
        />
        <Text variant="headingSM">
          {file.exceedsForceLoadLimit
            ? t("filesTree.files.too-large-to-preview-forced")
            : isTooLargeToPreview
              ? t("filesTree.files.too-large-to-preview")
              : t("filesTree.files.preview-not-supported")}
        </Text>
        {sizeLimitNotice && (
          <Text variant="uiSM" color="secondary">
            {sizeLimitNotice}
          </Text>
        )}
        {details && (
          <Text variant="uiSM" color="secondary">
            {details}
          </Text>
        )}
      </div>
    );
  }

  return (
    <div css={containerStyle} ref={setScrollElement}>
      {thumbnailSrc ? (
        <div css={thumbnailSectionStyle}>
          <img
            css={thumbnailImgStyle}
            src={thumbnailSrc}
            alt={filePath}
            onLoad={() => setThumbnailRevision((count) => count + 1)}
          />
        </div>
      ) : (
        <div css={thumbnailPlaceholderStyle}>
          <Text variant="uiLG" color="secondary">
            {t("filesTree.files.preview-not-supported")}
          </Text>
        </div>
      )}
      {metadata.length > 0 && (
        <>
          <Text variant="uiXS" css={captionStyle}>
            {t("filesTree.files.uasset-metadata-caption")}
          </Text>
          <div ref={listRef}>
            {scrollElement && (
              <Virtualizer
                data={metadata}
                scrollRef={scrollRef}
                startMargin={startMargin}
              >
                {renderMetadataRow}
              </Virtualizer>
            )}
          </div>
        </>
      )}
    </div>
  );
});
