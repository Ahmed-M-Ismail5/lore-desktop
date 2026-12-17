// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// ref 25652: out-of-view rows are hidden by default (not just dimmed), the
// "show folders outside the view" toggle reveals them dimmed instead, and an
// out-of-view file gets an Add to view action once shown.
//
// @vitest-environment jsdom

import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { FsNode } from "@shared/fs";

vi.mock("react/jsx-runtime", () => import("@emotion/react/jsx-runtime"));
vi.mock(
  "react/jsx-dev-runtime",
  () => import("@emotion/react/jsx-dev-runtime")
);

vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

// Passthrough: the row's own rendering is what's under test here.
vi.mock("../../plugins/OverridableSlot", () => ({
  OverridableSlot: ({ children }: { children?: React.ReactNode }) => (
    <>{children}</>
  ),
}));

const { FilesTree } = await import("../FilesTree");

beforeAll(() => {
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }
});

const onFileClick = vi.fn();
const onDirectoryClick = vi.fn();
const onAddToView = vi.fn();

const renderTree = (
  tree: FsNode[],
  props: Partial<Parameters<typeof FilesTree>[0]> = {}
) =>
  render(
    <I18nextProvider i18n={i18n}>
      <FilesTree
        tree={tree}
        onFileClick={onFileClick}
        onDirectoryClick={onDirectoryClick}
        onAddToView={onAddToView}
        {...props}
      />
    </I18nextProvider>
  );

describe("FilesTree — out-of-view hiding", () => {
  it("hides a root-level out-of-view node by default", () => {
    const visibleNode: FsNode = {
      name: "src",
      relativePath: "src",
      fullPath: "/repo/src",
      type: "directory",
      children: [],
    };
    const hiddenNode: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };

    renderTree([visibleNode, hiddenNode]);

    expect(screen.getByText("src")).toBeTruthy();
    expect(screen.queryByText("Plugins")).toBeNull();
  });

  it("shows the out-of-view node dimmed when showOutOfView is true", () => {
    const hiddenNode: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
    };

    renderTree([hiddenNode], { showOutOfView: true });

    expect(screen.getByText("Plugins")).toBeTruthy();
  });

  it("shows the empty-view message when every root node is out of view", () => {
    const hiddenNode: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };

    renderTree([hiddenNode]);

    expect(
      screen.getByText(
        i18n.t("filesTree.outOfView.hiddenChildren", { count: 1 })
      )
    ).toBeTruthy();
  });

  it("shows a hidden-children message instead of 'No Files' when a folder's children are all hidden", () => {
    const folder: FsNode = {
      name: "Content",
      relativePath: "Content",
      fullPath: "/repo/Content",
      type: "directory",
      isFetched: true,
      children: [
        {
          name: "Cinematics",
          relativePath: "Content/Cinematics",
          fullPath: "/repo/Content/Cinematics",
          type: "directory",
          isOutOfView: true,
          isDirectlyOutOfView: true,
        },
      ],
    };

    renderTree([folder]);
    fireEvent.click(screen.getByText("Content"));

    expect(screen.queryByText(i18n.t("filesTree.folder.empty"))).toBeNull();
    expect(
      screen.getByText(
        i18n.t("filesTree.outOfView.hiddenChildren", { count: 1 })
      )
    ).toBeTruthy();
  });

  it("still shows the real empty-folder message when a folder genuinely has no children", () => {
    const folder: FsNode = {
      name: "Empty",
      relativePath: "Empty",
      fullPath: "/repo/Empty",
      type: "directory",
      isFetched: true,
      children: [],
    };

    renderTree([folder]);
    fireEvent.click(screen.getByText("Empty"));

    expect(screen.getByText(i18n.t("filesTree.folder.empty"))).toBeTruthy();
  });
});

describe("FilesTree — Add to view", () => {
  const outOfViewFile: FsNode = {
    name: "secret.txt",
    relativePath: "secret.txt",
    fullPath: "/repo/secret.txt",
    type: "file",
    isOutOfView: true,
  };

  it("offers Add to view for an out-of-view file once shown", () => {
    renderTree([outOfViewFile], { showOutOfView: true });

    expect(
      screen.getByText(i18n.t("filesTree.outOfView.addToView"))
    ).toBeTruthy();
  });

  it("does not offer Add to view for an out-of-view directory", () => {
    const hiddenDir: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
    };

    renderTree([hiddenDir], { showOutOfView: true });

    expect(
      screen.queryByText(i18n.t("filesTree.outOfView.addToView"))
    ).toBeNull();
  });

  // Regression: a nested repository is also
  // !isExpandable (never has children to expand into), so it fell through
  // to the file-only Add to view action despite being a directory.
  it("does not offer Add to view for an out-of-view nested-repository directory", () => {
    const nestedRepo: FsNode = {
      name: "vendor-plugin",
      relativePath: "vendor-plugin",
      fullPath: "/repo/vendor-plugin",
      type: "directory",
      isOutOfView: true,
      isNestedRepository: true,
    };

    renderTree([nestedRepo], { showOutOfView: true });

    expect(
      screen.queryByText(i18n.t("filesTree.outOfView.addToView"))
    ).toBeNull();
  });

  it("does not offer Add to view for a file that is also ignored", () => {
    const ignoredAndOutOfView: FsNode = {
      ...outOfViewFile,
      isIgnored: true,
    };

    renderTree([ignoredAndOutOfView], { showOutOfView: true });

    expect(
      screen.queryByText(i18n.t("filesTree.outOfView.addToView"))
    ).toBeNull();
  });

  it("calls onAddToView with the node and does not trigger onFileClick", () => {
    renderTree([outOfViewFile], { showOutOfView: true });

    fireEvent.click(screen.getByText(i18n.t("filesTree.outOfView.addToView")));

    expect(onAddToView).toHaveBeenCalledWith(outOfViewFile);
    expect(onFileClick).not.toHaveBeenCalled();
  });

  const badgedFile: FsNode = { ...outOfViewFile, isDirectlyOutOfView: true };

  it("adds to view from the cloud badge without selecting the row", () => {
    const onRowClick = vi.fn();
    onAddToView.mockClear();
    onFileClick.mockClear();
    render(
      <I18nextProvider i18n={i18n}>
        <div onClick={onRowClick}>
          <FilesTree
            tree={[badgedFile]}
            onFileClick={onFileClick}
            onDirectoryClick={onDirectoryClick}
            onAddToView={onAddToView}
            showOutOfView
          />
        </div>
      </I18nextProvider>
    );

    const badge = screen.getByTestId("out-of-view-badge");
    expect(badge.tagName).toBe("BUTTON");
    expect(badge.getAttribute("aria-label")).toBe(
      i18n.t("filesTree.outOfView.addToViewAriaLabel", {
        name: badgedFile.name,
      })
    );
    fireEvent.click(badge);

    expect(onAddToView).toHaveBeenCalledTimes(1);
    expect(onAddToView).toHaveBeenCalledWith(badgedFile);
    expect(onFileClick).not.toHaveBeenCalled();
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("disables the cloud badge button while an Add-to-view request is in flight", () => {
    renderTree([badgedFile], { showOutOfView: true, isAddingToView: true });

    expect(
      (screen.getByTestId("out-of-view-badge") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("makes the badge icon ignore pointer events so a disabled click cannot reach the row", () => {
    renderTree([badgedFile], { showOutOfView: true, isAddingToView: true });

    const icon = screen.getByTestId("out-of-view-badge").querySelector("svg");
    expect(icon).not.toBeNull();
    expect(getComputedStyle(icon as Element).pointerEvents).toBe("none");
  });

  it("keeps the directory badge non-interactive", () => {
    const dir: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };
    renderTree([dir], { showOutOfView: true });

    expect(screen.getByTestId("out-of-view-badge").tagName).toBe("SPAN");
  });

  it("disables the button while an Add-to-view request is in flight", () => {
    renderTree([outOfViewFile], {
      showOutOfView: true,
      isAddingToView: true,
    });

    const button = screen
      .getByText(i18n.t("filesTree.outOfView.addToView"))
      .closest("button");
    expect(button?.disabled).toBe(true);
  });
});

describe("FilesTree — out-of-view cloud badge", () => {
  it("shows the badge for an out-of-view file and an out-of-view directory", () => {
    const hiddenDir: FsNode = {
      name: "Plugins",
      relativePath: "Plugins",
      fullPath: "/repo/Plugins",
      type: "directory",
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };
    const hiddenFile: FsNode = {
      name: "secret.txt",
      relativePath: "secret.txt",
      fullPath: "/repo/secret.txt",
      type: "file",
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };

    renderTree([hiddenDir, hiddenFile], { showOutOfView: true });

    expect(screen.getAllByTestId("out-of-view-badge")).toHaveLength(2);
  });

  it("does not show the badge for a row that is in view", () => {
    const visibleDir: FsNode = {
      name: "src",
      relativePath: "src",
      fullPath: "/repo/src",
      type: "directory",
      children: [],
    };

    renderTree([visibleDir]);

    expect(screen.queryByTestId("out-of-view-badge")).toBeNull();
  });

  // A mixed directory (isOutOfView true from a descendant alone) is still
  // in view — a badge here would wrongly say "not in your view".
  it("does not show the badge for a mixed directory, only isDirectlyOutOfView", () => {
    const mixedDir: FsNode = {
      name: "Content",
      relativePath: "Content",
      fullPath: "/repo/Content",
      type: "directory",
      isOutOfView: true,
      children: [],
    };

    renderTree([mixedDir]);

    expect(screen.queryByTestId("out-of-view-badge")).toBeNull();
  });

  it("resolves a real, non-key tooltip string for the badge", () => {
    // Guards against a missing translation key, same as the other row
    // badges, without asserting on the Radix tooltip's hover content.
    const tooltip = i18n.t("filesTree.outOfView.notInViewTooltip");
    expect(tooltip).toBeTruthy();
    expect(tooltip).not.toBe("filesTree.outOfView.notInViewTooltip");
  });
});
