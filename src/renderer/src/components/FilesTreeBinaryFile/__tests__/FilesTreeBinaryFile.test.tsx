// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IFilesTreeBinaryFilePreviewLoad } from "../FilesTreeBinaryFile";
import type { FilesTreeFile } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

const virtualizer = vi.hoisted(() => ({
  props: [] as { startMargin?: number; hasScrollRef: boolean }[],
}));
// jsdom has no layout, so the real Virtualizer would size every row at 0.
vi.mock("virtua", () => ({
  Virtualizer: <T,>({
    data,
    children,
    scrollRef,
    startMargin,
  }: {
    data: readonly T[];
    children: (item: T, index: number) => React.ReactElement;
    scrollRef?: { current: HTMLElement | null };
    startMargin?: number;
  }) => {
    virtualizer.props.push({
      startMargin,
      hasScrollRef: !!scrollRef?.current,
    });
    return <>{data.map(children)}</>;
  },
}));

const { FilesTreeBinaryFile } = await import("../FilesTreeBinaryFile");

const baseFile: FilesTreeFile = {
  path: "/Content/Mesh.uasset",
  revision: "rev",
  content: new ArrayBuffer(0),
  parsedDiff: null,
  rows: [],
  rowsCount: 0,
  isBinary: true,
  byteLength: 300 * 1024 * 1024,
};

const renderFile = (
  filePath: string,
  file: FilesTreeFile,
  previewLoad?: IFilesTreeBinaryFilePreviewLoad
) =>
  render(
    <I18nextProvider i18n={i18n}>
      <FilesTreeBinaryFile
        filePath={filePath}
        file={file}
        previewLoad={previewLoad}
      />
    </I18nextProvider>
  );

beforeEach(() => {
  virtualizer.props = [];
  globalThis.ResizeObserver ??= class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  } as unknown as typeof ResizeObserver;
  URL.createObjectURL = vi.fn(() => "blob:thumbnail");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FilesTreeBinaryFile", () => {
  it("renders the main-parsed preview without any asset content", () => {
    renderFile("/Content/Mesh.uasset", {
      ...baseFile,
      uassetPreview: {
        metadata: [{ key: "AssetClass", value: "StaticMesh" }],
        thumbnail: { mime: "image/png", data: new ArrayBuffer(8) },
      },
    });

    expect(screen.getByText("StaticMesh")).toBeTruthy();
    expect(screen.getByRole("img").getAttribute("src")).toBe("blob:thumbnail");
    expect(screen.queryByTestId("preview-unsupported-icon")).toBeNull();
  });

  it("renders metadata rows through the virtualizer with alternating and long styling", () => {
    const longValue = "x".repeat(60);
    renderFile("/Content/Mesh.uasset", {
      ...baseFile,
      uassetPreview: {
        metadata: [
          { key: "AssetClass", value: "StaticMesh" },
          { key: "Other", value: "short" },
          { key: "Long", value: longValue },
        ],
        thumbnail: null,
      },
    });

    expect(virtualizer.props.length).toBeGreaterThan(0);
    expect(virtualizer.props.at(-1)?.hasScrollRef).toBe(true);
    const first = screen.getByTitle("StaticMesh").parentElement as HTMLElement;
    const second = screen.getByTitle("short").parentElement as HTMLElement;
    const long = screen.getByTitle(longValue).parentElement as HTMLElement;
    expect(first.style.background).not.toBe("");
    expect(second.style.background).toBe("");
    expect(long.style.alignItems).toBe("flex-start");
    expect(first.style.alignItems).toBe("");
  });

  it("does not mount the virtualizer without metadata", () => {
    renderFile("/Content/Mesh.uasset", {
      ...baseFile,
      uassetPreview: {
        metadata: [],
        thumbnail: { mime: "image/png", data: new ArrayBuffer(8) },
      },
    });

    expect(screen.getByRole("img")).toBeTruthy();
    expect(virtualizer.props.length).toBe(0);
  });

  it("refreshes startMargin when the thumbnail finishes loading and changes height", () => {
    let listTop = 64;
    const originalRect = Element.prototype.getBoundingClientRect;
    const observed: Element[] = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe = vi.fn((el: Element) => {
        observed.push(el);
      });
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
    Element.prototype.getBoundingClientRect = function () {
      if ((this as HTMLElement).firstElementChild?.getAttribute("title")) {
        return { top: listTop } as DOMRect;
      }
      if ((this as HTMLElement).querySelector('[title="StaticMesh"]')) {
        return {
          top: (this as HTMLElement).querySelector("img") ? 0 : listTop,
        } as DOMRect;
      }
      return { top: 0 } as DOMRect;
    };

    try {
      renderFile("/Content/Mesh.uasset", {
        ...baseFile,
        uassetPreview: {
          metadata: [{ key: "AssetClass", value: "StaticMesh" }],
          thumbnail: { mime: "image/png", data: new ArrayBuffer(8) },
        },
      });

      const img = screen.getByRole("img");
      expect(observed).toContain(img.parentElement);
      expect(virtualizer.props.at(-1)?.startMargin).toBe(64);

      listTop = 340;
      fireEvent.load(img);
      expect(virtualizer.props.at(-1)?.startMargin).toBe(340);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("falls back to the size-only view when no preview was parsed", () => {
    renderFile("/Content/Mesh.uasset", { ...baseFile, uassetPreview: null });

    expect(
      screen.getByText("Preview is not supported for this file type")
    ).toBeTruthy();
    expect(screen.getByText("UASSET file, 307200 KB")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it.each([
    ["/media/clip.mp4", "MP4 file, 2 KB"],
    ["/docs/spec.pdf", "PDF file, 2 KB"],
    ["/v1.2/payload", "2 KB"],
  ])("shows %s as a type without preview support", (filePath, details) => {
    renderFile(filePath, { ...baseFile, path: filePath, byteLength: 2048 });

    expect(
      screen.getByText("Preview is not supported for this file type")
    ).toBeTruthy();
    expect(screen.getByText(details)).toBeTruthy();
    const icon = screen.getByTestId("preview-unsupported-icon");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
  });

  it("omits the size when it is unknown, as for a deleted file", () => {
    renderFile("/media/clip.mp4", { ...baseFile, byteLength: 0 });

    expect(screen.getByText("MP4 file")).toBeTruthy();
  });

  it("says a file is too large to preview rather than unsupported", () => {
    renderFile("/Logs/huge.log", {
      ...baseFile,
      path: "/Logs/huge.log",
      byteLength: 40 * 1024 * 1024,
      isTooLargeToPreview: true,
    });

    expect(
      screen.getByText(i18n.t("filesTree.files.too-large-to-preview"))
    ).toBeTruthy();
    expect(
      screen.getByText(
        i18n.t("filesTree.files.too-large-to-preview-size", {
          size: "40.0 MB",
          limit: "32.0 MB",
        })
      )
    ).toBeTruthy();
    expect(screen.getByText("LOG file")).toBeTruthy();
    expect(
      screen.queryByText(i18n.t("filesTree.files.preview-not-supported"))
    ).toBeNull();
  });

  it("shows the forced-load message and no Load button over the force-load cap", () => {
    renderFile("/Logs/huge.log", {
      ...baseFile,
      path: "/Logs/huge.log",
      isTooLargeToPreview: true,
      exceedsForceLoadLimit: true,
    });

    expect(
      screen.getByText(i18n.t("filesTree.files.too-large-to-preview-forced"))
    ).toBeTruthy();
    expect(
      screen.getByText(
        i18n.t("filesTree.files.too-large-to-preview-size", {
          size: "300.0 MB",
          limit: "64.0 MB",
        })
      )
    ).toBeTruthy();
    expect(screen.getByText("LOG file")).toBeTruthy();
    expect(screen.queryByText(/KB/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  describe("gated by a preview-load controller", () => {
    const gatedFile: FilesTreeFile = {
      ...baseFile,
      path: "/Logs/huge.log",
      byteLength: 40 * 1024 * 1024,
      isTooLargeToPreview: true,
    };

    it("shows a Load preview button sized from the file, on first offer", () => {
      const onLoad = vi.fn();
      renderFile("/Logs/huge.log", gatedFile, {
        phase: "idle",
        showSpinner: false,
        wasCancelled: false,
        onLoad,
        onCancel: vi.fn(),
      });

      expect(
        screen.getByText(
          i18n.t("filesTree.files.too-large-to-preview-size", {
            size: "40.0 MB",
            limit: "32.0 MB",
          })
        )
      ).toBeTruthy();
      const button = screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "40.0 MB" })
      );
      fireEvent.click(button);
      expect(onLoad).toHaveBeenCalledTimes(1);
    });

    it("relabels the button 'Try again' after a cancel", () => {
      renderFile("/Logs/huge.log", gatedFile, {
        phase: "idle",
        showSpinner: false,
        wasCancelled: true,
        onLoad: vi.fn(),
        onCancel: vi.fn(),
      });

      expect(
        screen.getByText(i18n.t("filesTree.files.loadPreviewRetry"))
      ).toBeTruthy();
    });

    it("shows nothing extra in the first second of a load (no flicker)", () => {
      renderFile("/Logs/huge.log", gatedFile, {
        phase: "waiting",
        showSpinner: false,
        wasCancelled: false,
        onLoad: vi.fn(),
        onCancel: vi.fn(),
      });

      expect(
        screen.queryByText(i18n.t("filesTree.files.downloadingFromServer"))
      ).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows the spinner and Cancel once the load has taken a while", () => {
      const onCancel = vi.fn();
      renderFile("/Logs/huge.log", gatedFile, {
        phase: "waiting",
        showSpinner: true,
        wasCancelled: false,
        onLoad: vi.fn(),
        onCancel,
      });

      expect(
        screen.getByText(i18n.t("filesTree.files.downloadingFromServer"))
      ).toBeTruthy();
      const cancelButton = screen.getByRole("button", {
        name: i18n.t("filesTree.files.downloadCancel"),
      });
      expect(document.activeElement).toBe(cancelButton);
      fireEvent.click(cancelButton);
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("shows the error with Retry", () => {
      const onLoad = vi.fn();
      renderFile("/Logs/huge.log", gatedFile, {
        phase: "error",
        showSpinner: false,
        wasCancelled: false,
        errorMessage: i18n.t("filesTree.files.downloadOfflineError"),
        onLoad,
        onCancel: vi.fn(),
      });

      expect(
        screen.getByText(i18n.t("filesTree.files.downloadOfflineError"))
      ).toBeTruthy();
      const retryButton = screen.getByRole("button", {
        name: i18n.t("filesTree.files.downloadRetry"),
      });
      expect(document.activeElement).toBe(retryButton);
      fireEvent.click(retryButton);
      expect(onLoad).toHaveBeenCalledTimes(1);
    });
  });
});
