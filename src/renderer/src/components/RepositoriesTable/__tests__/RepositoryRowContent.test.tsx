// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { RepositoryRowContent } from "../RepositoryRowContent";

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const baseRepo = {
  id: "r1",
  repositoryName: "game",
  repositoryPath: "/repos/game",
  serverUrl: null,
} as unknown as SliceRepository;

function renderRow(repo: SliceRepository, onOpenFolder: () => void) {
  render(
    <MemoryRouter>
      <RepositoryRowContent
        repo={repo}
        servers={[]}
        isFavorite={false}
        onOpenFolder={onOpenFolder}
      />
    </MemoryRouter>
  );
}

const folderButton = () => screen.queryByRole("button");

describe("RepositoryRowContent open folder", () => {
  it("shows the button on a missing row and calls the handler with it", () => {
    const onOpenFolder = vi.fn();
    const repo = { ...baseRepo, isMissing: true } as SliceRepository;
    renderRow(repo, onOpenFolder);

    fireEvent.click(folderButton()!);

    expect(onOpenFolder).toHaveBeenCalledExactlyOnceWith(repo);
  });

  it("hides the button while the row is cloning", () => {
    renderRow({ ...baseRepo, isCloning: true } as SliceRepository, vi.fn());

    expect(screen.queryAllByRole("button")).toHaveLength(0);

    expect(folderButton()).toBeNull();
  });
});
