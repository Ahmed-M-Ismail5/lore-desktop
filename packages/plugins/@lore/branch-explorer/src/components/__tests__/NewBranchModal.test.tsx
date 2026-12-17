// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import i18nInstance from "../../i18n";
import { NewBranchModal } from "../NewBranchModal";

import type {
  NewBranchModalBranch,
  NewBranchModalProps,
} from "../NewBranchModal";

// The parent-branch menu is virtualized, and jsdom lays everything out at 0px,
// so the virtualizer would render no rows. Give elements a size, as a window does.
const sizeDescriptors = {
  clientHeight: Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight"
  ),
  clientWidth: Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth"
  ),
};
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 400,
  });
});
afterAll(() => {
  for (const [key, descriptor] of Object.entries(sizeDescriptors)) {
    if (descriptor)
      Object.defineProperty(HTMLElement.prototype, key, descriptor);
  }
});

// EDS Modal/ComboBox rely on ResizeObserver via react-aria-components; jsdom
// doesn't provide one.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe(): void {
      // intentionally empty
    }
    unobserve(): void {
      // intentionally empty
    }
    disconnect(): void {
      // intentionally empty
    }
  } as unknown as typeof ResizeObserver;
}

function branch(
  overrides: Partial<NewBranchModalBranch> &
    Pick<NewBranchModalBranch, "id" | "name">
): NewBranchModalBranch {
  return { isCurrent: false, ...overrides };
}

// commands.call("repository.create") parks a {resolve, reject} settler so
// tests can assert the in-flight state, then drive success or failure.
function makeCommands() {
  type Settler = { resolve: () => void; reject: (e: unknown) => void };
  const pending: Settler[] = [];
  const createBranchSpy = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => pending.push({ resolve, reject }))
  );
  const resolveCreate = () => {
    for (const s of pending.splice(0)) s.resolve();
  };
  // Reject with a SerializedError-shaped plain object — the shape Redux
  // Toolkit's .unwrap() re-throws in production (not an Error instance).
  const rejectCreateSerialized = (message: string) => {
    for (const s of pending.splice(0)) s.reject({ name: "Error", message });
  };
  const commands: NewBranchModalProps["commands"] = {
    call: vi.fn((_key: string, args: unknown) => {
      return createBranchSpy(args);
    }),
  };
  return { commands, createBranchSpy, resolveCreate, rejectCreateSerialized };
}

// react-aria's ModalOverlay only mounts on a closed→open transition from a
// mounted parent; rendering isOpen=true on first paint renders nothing. This
// host starts closed and opens on click, mirroring how the page drives it.
function ModalHost(props: {
  commands: NewBranchModalProps["commands"];
  branches: readonly NewBranchModalBranch[];
  onClose: () => void;
  onCreated: () => void;
  remoteEnabled?: boolean;
  onSetRemoteEnabled?: (enabled: boolean) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>open-modal</button>
      <NewBranchModal
        isOpen={open}
        onClose={() => {
          setOpen(false);
          props.onClose();
        }}
        commands={props.commands}
        branches={props.branches}
        onCreated={props.onCreated}
        remoteEnabled={props.remoteEnabled}
        onSetRemoteEnabled={props.onSetRemoteEnabled}
      />
    </>
  );
}

async function openModal(
  branches: NewBranchModalBranch[],
  commands: NewBranchModalProps["commands"],
  overrides: Partial<{
    onClose: () => void;
    onCreated: () => void;
    remoteEnabled: boolean;
    onSetRemoteEnabled: (enabled: boolean) => void;
  }> = {}
) {
  const onClose = overrides.onClose ?? vi.fn();
  const onCreated = overrides.onCreated ?? vi.fn();
  await act(async () => {
    render(
      <ModalHost
        commands={commands}
        branches={branches}
        onClose={onClose}
        onCreated={onCreated}
        remoteEnabled={overrides.remoteEnabled}
        onSetRemoteEnabled={overrides.onSetRemoteEnabled}
      />
    );
  });
  // Flush a microtask cycle post-mount before opening. react-aria's overlay
  // machinery settles here; the page tests get this implicitly from their
  // awaited branch-publish act, and without it the open races in CI.
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    fireEvent.click(screen.getByText("open-modal"));
  });
  // react-aria's ModalOverlay portals asynchronously; a single act flush is
  // enough locally but races in CI. Poll until the modal body mounts before
  // any test interacts with it.
  await screen.findByPlaceholderText("feature/my-branch");
  return { onClose, onCreated };
}

const nameInput = () => screen.getByPlaceholderText("feature/my-branch");
const createButton = () => screen.getByRole("button", { name: /^create$/i });

const threeBranches = [
  branch({ id: "b1", name: "main", isCurrent: true }),
  branch({ id: "b2", name: "race-test" }),
  branch({ id: "b3", name: "release/1.0" }),
];

const menuHeight = () =>
  (screen.getByRole("listbox").parentElement as HTMLElement).style.height;

const focusedRowIndex = () =>
  document.querySelector<HTMLElement>("[role='option'][data-focus]")?.dataset
    .index;

afterEach(() => {
  vi.clearAllMocks();
});

describe("NewBranchModal", () => {
  it("offers a Remote toggle that asks the page to turn Remote on", async () => {
    const onSetRemoteEnabled = vi.fn();
    const { commands } = makeCommands();
    await openModal(threeBranches, commands, {
      remoteEnabled: false,
      onSetRemoteEnabled,
    });

    const toggle = screen.getByRole("button", { name: "Remote" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(onSetRemoteEnabled).toHaveBeenCalledWith(true);
  });

  it("shows no Remote toggle without a Remote state (no server)", async () => {
    const { commands } = makeCommands();
    await openModal(threeBranches, commands);

    expect(screen.queryByRole("button", { name: "Remote" })).toBeNull();
  });

  it("translates the create button with the plugin's language", async () => {
    i18nInstance.addResourceBundle("xx", "translation", {
      "newBranch.create": "Erstellen",
    });
    try {
      await act(async () => i18nInstance.changeLanguage("xx"));
      const h = makeCommands();
      await openModal(
        [branch({ id: "b1", name: "main", isCurrent: true })],
        h.commands
      );
      expect(screen.getByRole("button", { name: "Erstellen" })).toBeTruthy();
    } finally {
      await act(async () => i18nInstance.changeLanguage("en"));
    }
  });

  it("does not create while the name is empty", async () => {
    const h = makeCommands();
    await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.click(createButton());
    });

    expect(h.createBranchSpy).not.toHaveBeenCalled();
  });

  it("creates off the current branch (no explicit base) and closes on success", async () => {
    const h = makeCommands();
    const { onClose, onCreated } = await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.click(createButton());
    });

    expect(h.createBranchSpy).toHaveBeenCalledTimes(1);
    // Base defaults to the current branch, so no explicit baseBranch.
    expect(h.createBranchSpy.mock.calls[0][0]).toEqual({
      branch: "feature-x",
      baseBranch: undefined,
    });
    // Callbacks fire only after createBranch resolves.
    expect(onCreated).not.toHaveBeenCalled();
    await act(async () => {
      h.resolveCreate();
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("trims surrounding whitespace from the branch name", async () => {
    const h = makeCommands();
    await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "  feature-x  " } });
    });
    await act(async () => {
      fireEvent.click(createButton());
    });

    expect(h.createBranchSpy.mock.calls[0][0]).toMatchObject({
      branch: "feature-x",
    });
    await act(async () => {
      h.resolveCreate();
    });
  });

  it("surfaces the lore error message (not [object Object]) and stays open on failure", async () => {
    const h = makeCommands();
    const { onClose } = await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.click(createButton());
    });

    const message = "unable to create a branch without a revision";
    await act(async () => {
      h.rejectCreateSerialized(message);
    });

    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText("[object Object]")).toBeNull();
    // The modal stays open so the user can read the error and retry.
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "New branch dialog" })
    ).toBeTruthy();
  });

  it("keeps the input and the error when the current branch flips during a failed create", async () => {
    const h = makeCommands();
    const onMain = [
      branch({ id: "b1", name: "main", isCurrent: true }),
      branch({ id: "b2", name: "race-test" }),
    ];
    const onRaceTest = [
      branch({ id: "b1", name: "main" }),
      branch({ id: "b2", name: "race-test", isCurrent: true }),
    ];
    const host = (branches: NewBranchModalBranch[]) => (
      <ModalHost
        commands={h.commands}
        branches={branches}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    );
    let rerender!: (ui: JSX.Element) => void;
    await act(async () => {
      ({ rerender } = render(host(onMain)));
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-modal"));
    });
    await screen.findByPlaceholderText("feature/my-branch");

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.click(createButton());
    });
    // Optimistic switch to the chosen parent, reverted when it fails.
    await act(async () => {
      rerender(host(onRaceTest));
    });
    await act(async () => {
      rerender(host(onMain));
    });
    const message = "You have local changes that conflict";
    await act(async () => {
      h.rejectCreateSerialized(message);
    });

    expect(screen.getByText(message)).toBeTruthy();
    expect((nameInput() as HTMLInputElement).value).toBe("feature-x");
  });

  async function failCreate(h: ReturnType<typeof makeCommands>) {
    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.click(createButton());
    });
    await act(async () => {
      h.rejectCreateSerialized("create failed");
    });
    expect(screen.getByText("create failed")).toBeTruthy();
  }

  it("clears the error when the name changes", async () => {
    const h = makeCommands();
    await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );
    await failCreate(h);

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-y" } });
    });

    expect(screen.queryByText("create failed")).toBeNull();
  });

  it("clears the error when the parent changes", async () => {
    const h = makeCommands();
    await openModal(
      [
        branch({ id: "b1", name: "main", isCurrent: true }),
        branch({ id: "b2", name: "race-test" }),
      ],
      h.commands
    );
    await failCreate(h);

    const parentInput = screen.getByRole("combobox");
    await act(async () => {
      fireEvent.change(parentInput, { target: { value: "race" } });
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "race-test" }));
    });

    expect(screen.queryByText("create failed")).toBeNull();
    expect((parentInput as HTMLInputElement).value).toBe("race-test");
  });

  it("creates only the parent-branch rows in view, not one per branch", async () => {
    const h = makeCommands();
    const many = Array.from({ length: 1000 }, (_, i) =>
      branch({ id: `b${i}`, name: `branch-${i}`, isCurrent: i === 0 })
    );
    await openModal(many, h.commands);

    const parentInput = screen.getByRole("combobox");
    await act(async () => {
      fireEvent.change(parentInput, { target: { value: "branch" } });
    });

    const rows = await screen.findAllByRole("option");
    // jsdom cannot resolve EDS's CSS row-height tokens, so how many rows fit
    // is not meaningful here; without virtualization all 1,000 would render.
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(many.length);
    // Mounting several hundred jsdom rows is slow under a full parallel run.
  }, 30_000);

  it("sizes a parent-branch row by its padding and content", async () => {
    const h = makeCommands();
    await openModal(threeBranches, h.commands);

    await act(async () => {
      fireEvent.mouseDown(screen.getByRole("combobox"));
    });

    await waitFor(() =>
      expect(menuHeight()).toContain(
        `3 * calc(2 * ${themeVars.selection.paddingTopBottom.child.xlNext} + ${themeVars.selection.adornmentNext})`
      )
    );
  });

  it("ends a long parent-branch name in an ellipsis and shows it in full on hover", async () => {
    const h = makeCommands();
    const longName = `feature/${"very-long-".repeat(12)}name`;
    await openModal(
      [
        branch({ id: "b1", name: "main", isCurrent: true }),
        branch({ id: "b2", name: longName }),
      ],
      h.commands
    );

    await act(async () => {
      fireEvent.mouseDown(screen.getByRole("combobox"));
    });

    const row = screen.getByRole("option", { name: longName });
    expect(within(row).getByTitle(longName).getAttribute("style")).toBe(
      "display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-block-start: 0;"
    );
  });

  it("drops a parent-branch search that EDS ended without reporting it", async () => {
    const h = makeCommands();
    await openModal(threeBranches, h.commands);
    const parentInput = screen.getByRole("combobox");

    await act(async () => {
      fireEvent.mouseDown(parentInput);
      fireEvent.change(parentInput, { target: { value: "mai" } });
    });
    await waitFor(() => expect(menuHeight()).toMatch(/^min\(calc\(1 \* /));

    await act(async () => {
      fireEvent.click(screen.getByRole("option", { selected: true }));
    });
    await act(async () => {
      fireEvent.mouseDown(parentInput);
    });

    await waitFor(() => expect(menuHeight()).toMatch(/^min\(calc\(3 \* /));
  });

  it("keeps the focus on the first parent-branch row when Up is pressed there", async () => {
    const h = makeCommands();
    await openModal(threeBranches, h.commands);
    const parentInput = screen.getByRole("combobox");

    await act(async () => {
      fireEvent.mouseDown(parentInput);
    });
    expect(focusedRowIndex()).toBe("0");

    await act(async () => {
      fireEvent.keyDown(parentInput, { key: "ArrowUp" });
    });

    expect(focusedRowIndex()).toBe("0");
  });

  it("submits on Enter in the name field", async () => {
    const h = makeCommands();
    await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.keyDown(nameInput(), { key: "Enter" });
    });

    expect(h.createBranchSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      h.resolveCreate();
    });
  });

  it("ignores Enter while an IME composition is in flight", async () => {
    const h = makeCommands();
    await openModal(
      [branch({ id: "b1", name: "main", isCurrent: true })],
      h.commands
    );

    await act(async () => {
      fireEvent.change(nameInput(), { target: { value: "feature-x" } });
    });
    await act(async () => {
      fireEvent.keyDown(nameInput(), { key: "Enter", isComposing: true });
    });

    expect(h.createBranchSpy).not.toHaveBeenCalled();
  });
});
