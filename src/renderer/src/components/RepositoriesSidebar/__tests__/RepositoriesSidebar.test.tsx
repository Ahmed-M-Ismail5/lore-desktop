// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests that Organizations/Personal render only when showOrgAndPersonalSections
// is set; the public build keeps a flat All + Favorites sidebar.
//
// @vitest-environment jsdom

import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RepositoriesSidebar } from "../RepositoriesSidebar";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("react/jsx-runtime", () => import("@emotion/react/jsx-runtime"));
vi.mock(
  "react/jsx-dev-runtime",
  () => import("@emotion/react/jsx-dev-runtime")
);

// jsdom lacks CSS.escape, which react-aria (EDS Tooltip) calls on mount.
beforeAll(() => {
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }
});

const REPOS = [
  { id: "1", repositoryName: "repo-a", orgName: "AcmeOrg" },
  { id: "2", repositoryName: "repo-b", orgName: "alice" },
] as unknown as SliceRepository[];

function renderSidebar(showOrgAndPersonalSections: boolean) {
  return render(
    <I18nextProvider i18n={i18n}>
      <RepositoriesSidebar
        repos={REPOS}
        selectedFilter="all"
        onFilterChange={vi.fn()}
        currentUserOrgName="alice"
        personalNamespaces={new Set(["alice"])}
        showOrgAndPersonalSections={showOrgAndPersonalSections}
      />
    </I18nextProvider>
  );
}

describe("RepositoriesSidebar", () => {
  const all = () => i18n.t("repositories.sidebar.all");
  const favorites = () => i18n.t("repositories.sidebar.favorites");
  const organizations = () => i18n.t("repositories.sidebar.organizations");
  const personal = () => i18n.t("repositories.sidebar.personal");

  it("shows only All and Favorites when Org/Personal are hidden (default)", () => {
    renderSidebar(false);
    expect(screen.getByText(all())).toBeTruthy();
    expect(screen.getByText(favorites())).toBeTruthy();
    expect(screen.queryByText(organizations())).toBeNull();
    expect(screen.queryByText(personal())).toBeNull();
  });

  it("renders Organizations and Personal when the flag is on", () => {
    renderSidebar(true);
    expect(screen.getByText(all())).toBeTruthy();
    expect(screen.getByText(favorites())).toBeTruthy();
    expect(screen.getByText(organizations())).toBeTruthy();
    expect(screen.getByText(personal())).toBeTruthy();
  });

  // The plugin's authoritative org list must get a sidebar
  // entry even when no repo has been cached for that org yet.
  it("shows an org supplied only by the plugin, with no cached repo", () => {
    render(
      <I18nextProvider i18n={i18n}>
        <RepositoriesSidebar
          repos={REPOS}
          selectedFilter="all"
          onFilterChange={vi.fn()}
          currentUserOrgName="alice"
          personalNamespaces={new Set(["alice"])}
          pluginOrganizations={["PluginOnlyOrg"]}
          showOrgAndPersonalSections
        />
      </I18nextProvider>
    );

    expect(screen.getByText("PluginOnlyOrg")).toBeTruthy();
  });

  describe("icon position across collapse", () => {
    const title = () => i18n.t("repositories.sidebar.title");

    function inlineLayout(element: HTMLElement) {
      const style = getComputedStyle(element);
      return {
        justifyContent: style.justifyContent,
        paddingInline: style.getPropertyValue("padding-inline"),
      };
    }

    function collapse() {
      fireEvent.click(screen.getByRole("button", { name: title() }));
    }

    it.each([["all"], ["favorites"]] as const)(
      "keeps the %s icon at the same inset when collapsed",
      (key) => {
        renderSidebar(false);
        const label = i18n.t(`repositories.sidebar.${key}`);
        const expanded = inlineLayout(
          screen.getByRole("button", { name: label })
        );

        collapse();
        const collapsed = inlineLayout(
          screen.getByRole("button", { name: label })
        );

        expect(expanded.justifyContent).toBe("flex-start");
        expect(expanded.paddingInline).not.toBe("");
        expect(collapsed).toEqual(expanded);
      }
    );

    it("keeps the Organizations and Personal icons at the same inset when collapsed", () => {
      renderSidebar(true);
      const headerInset = (label: string) =>
        getComputedStyle(
          screen.getByText(label).closest("button") as HTMLElement
        ).getPropertyValue("padding-inline");
      const expandedOrg = headerInset(organizations());
      const expandedPersonal = headerInset(personal());

      collapse();

      expect(expandedOrg).not.toBe("");
      expect(
        inlineLayout(screen.getByRole("button", { name: organizations() }))
      ).toEqual({ justifyContent: "flex-start", paddingInline: expandedOrg });
      expect(
        inlineLayout(screen.getByRole("button", { name: personal() }))
      ).toEqual({
        justifyContent: "flex-start",
        paddingInline: expandedPersonal,
      });
    });
  });
});
