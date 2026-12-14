// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buttonClasses, themeVars } from "@epicgames/eds-react";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  renderWithBranchStore,
  testBranch,
} from "../../BranchFilterChipsConnected/__tests__/renderWithBranchStore";
import { stubVirtuaLayout } from "../../BranchSwitcherConnected/__tests__/stubVirtuaLayout";
import { BranchSelectorConnected } from "../BranchSelectorConnected";

vi.mock("react/jsx-runtime", () => import("@emotion/react/jsx-runtime"));
vi.mock(
  "react/jsx-dev-runtime",
  () => import("@emotion/react/jsx-dev-runtime")
);

const LONG_BRANCH_NAME =
  "feature/revisions-branch-picker-with-a-very-long-name-that-cannot-fit-in-the-trigger";

const trigger = () => screen.getByRole("button", { name: "dev" });

const optionFor = (name: string) =>
  within(screen.getByRole("listbox"))
    .getByText(name)
    .closest("[role=option]") as HTMLElement;

const renderSelector = (onBranchChange = vi.fn()) => {
  renderWithBranchStore(
    <BranchSelectorConnected
      selectedBranchId="branch-dev"
      onBranchChange={onBranchChange}
    />
  );
  return onBranchChange;
};

describe("BranchSelectorConnected trigger", () => {
  stubVirtuaLayout({ viewportHeight: 340, rowHeight: 34 });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders as a filled EDS dropdown button with the chevron in the end icon slot", () => {
    renderSelector();

    const button = trigger();
    expect(button.classList).toContain(buttonClasses.variant.solid);
    expect(button.classList).toContain(buttonClasses.size.md);
    expect(button.classList).not.toContain(buttonClasses.variant.outline);
    expect(button.getAttribute("aria-haspopup")).toBe("listbox");
    expect(button.getAttribute("aria-expanded")).toBe("false");

    const label = button.querySelector(`.${buttonClasses.label}`);
    expect(label?.textContent).toBe("dev");
    expect(label?.querySelector("svg")).toBeNull();

    const icon = button.querySelector(`svg.${buttonClasses.icon}`);
    expect(icon).not.toBeNull();
    expect(button.lastElementChild).toBe(icon);
  });

  it("ellipsizes a long selected branch name inside the fixed-width trigger", () => {
    renderWithBranchStore(
      <BranchSelectorConnected selectedBranchId="branch-long" />,
      {
        local: {
          "branch-long": testBranch("branch-long", LONG_BRANCH_NAME),
        },
      }
    );

    const button = screen.getByRole("button", { name: LONG_BRANCH_NAME });
    expect(getComputedStyle(button).width).toBe("450px");

    const label = button.querySelector<HTMLElement>(`.${buttonClasses.label}`);
    expect(label?.textContent).toBe(LONG_BRANCH_NAME);
    const labelStyle = getComputedStyle(label as HTMLElement);
    expect(labelStyle.minWidth).toBe("0");
    expect(labelStyle.overflow).toBe("hidden");
    expect(labelStyle.textOverflow).toBe("ellipsis");
    expect(labelStyle.whiteSpace).toBe("nowrap");
  });

  it("shows the pressed background only while the picker is open", () => {
    renderSelector();

    const pressed = themeVars.color.background.fill.subtle.press;
    expect(getComputedStyle(trigger()).backgroundColor).not.toBe(pressed);

    fireEvent.click(trigger());
    expect(getComputedStyle(trigger()).backgroundColor).toBe(pressed);

    fireEvent.click(trigger());
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(getComputedStyle(trigger()).backgroundColor).not.toBe(pressed);
  });

  it("shows a dash when no branch is selected", () => {
    renderWithBranchStore(<BranchSelectorConnected />);

    expect(screen.getByRole("button", { name: "-" })).toBeTruthy();
  });

  it("opens a searchable listbox and reports the expanded state", () => {
    renderSelector();

    fireEvent.click(trigger());

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    const search = screen.getByRole("combobox");
    const listbox = screen.getByRole("listbox");
    expect(search.getAttribute("aria-controls")).toBe(listbox.id);
    expect(document.activeElement).toBe(search);
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    expect(optionFor("main").getAttribute("aria-selected")).toBe("false");
    expect(optionFor("dev").getAttribute("aria-selected")).toBe("true");
  });

  it("filters the list after the search debounce", () => {
    vi.useFakeTimers();
    renderSelector();

    fireEvent.click(trigger());
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "MA" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    expect(within(listbox).queryByText("dev")).toBeNull();
    expect(optionFor("main")).toBeTruthy();
  });

  it("selects with the keyboard and closes the picker", () => {
    const onBranchChange = renderSelector();

    fireEvent.click(trigger());
    const search = screen.getByRole("combobox");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onBranchChange).toHaveBeenCalledWith("branch-dev");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the Remote toggle beside the trigger", () => {
    renderSelector();

    const remote = screen.getByRole("button", { name: "Remote" });
    expect(remote.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(remote);
    expect(remote.getAttribute("aria-pressed")).toBe("true");
  });
});
