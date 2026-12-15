// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The file tree as operations: select file, expand folder, the tree paint for
// open-repository, and first usable on the tree screen.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import {
  resetActiveOperationsForTests,
  setActiveOperation,
} from "@renderer/observability/activeOperations";
import { resetFirstUsableForTests } from "@renderer/observability/markFirstUsable";
import { openOperation } from "@renderer/observability/operation";
import { resetOperationRefsForTests } from "@renderer/observability/operationRefs";
import { filesTreeListDirectory } from "@renderer/state/actions/filesTreeListDirectory";
import { filesTreeLoadFile } from "@renderer/state/actions/filesTreeLoadFile";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { filesTreeMiddleware } from "@renderer/state/middlewares/filesTreeMiddleware";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import i18n from "@renderer/utils/i18n";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { LOCATION_CHANGE } from "redux-first-history";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsFile, FsNode } from "@shared/fs";
import type { ReactNode } from "react";

vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

vi.mock("@renderer/components/plugins/OverridableSlot", () => ({
  OverridableSlot: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock(
  "@renderer/components/connected/FilesTreeContextMenuConnected",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    FilesTreeContextMenuConnected: () => null,
  })
);

vi.mock("@renderer/components/connected/RepositoryViewModalConnected", () => ({
  RepositoryViewModalConnected: () => null,
}));

// The fileDiff invoke is out of scope; the load's IPC read is what's measured.
vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: vi.fn(() => Promise.resolve()),
}));

const { FilesTreeConnected } =
  await import("@renderer/components/connected/FilesTreeConnected/FilesTreeConnected");
const { FilesTreeFileConnected } =
  await import("@renderer/components/connected/FilesTreeFileConnected/FilesTreeFileConnected");

const REPO_ID = "repo-ops";
const REPO_PATH = "/repos/ops";
const REVISION = "rev-1";

type Payload = { kind: string; operationId?: string; [key: string]: unknown };

const api = {
  openObservabilityOperation: vi.fn((_request: { key: string; kind: string }) =>
    Promise.resolve(true)
  ),
  recordObservability: vi.fn((_payload: Payload) => undefined),
  getRepositoryFs: vi.fn(() =>
    Promise.resolve({ entries: [] as FsNode[], totalCount: 0 })
  ),
  loadRepositoryFile: vi.fn(
    (): Promise<FsFile> =>
      Promise.resolve({
        content: new ArrayBuffer(0),
        byteLength: 0,
        isBinary: false,
      } as unknown as FsFile)
  ),
};

const records = (kind: string, operationId?: string) =>
  api.recordObservability.mock.calls
    .map(([payload]) => payload)
    .filter(
      (p) =>
        p.kind === kind &&
        (operationId === undefined || p.operationId === operationId)
    );

// Throws rather than returning undefined, which records() reads as "any id".
const keyOf = (nth: number): string => {
  const request = api.openObservabilityOperation.mock.calls[nth - 1]?.[0];
  if (!request) throw new Error(`operation ${nth} was not opened`);
  return request.key;
};

const opened = (kind: string) =>
  api.openObservabilityOperation.mock.calls.filter(
    ([request]) => request.kind === kind
  );

const makeRepository = (): SliceRepository =>
  ({
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    repositoryName: "ops",
    statusRevision: {
      repository: REPO_ID,
      branch: "b1",
      branchName: "main",
      revision: REVISION,
      revisionNumber: 1,
      revisionLocal: REVISION,
      revisionLocalNumber: 1,
    },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
    orgName: null,
    serverUrl: null,
  }) as unknown as SliceRepository;

let pathname = "/";

const makeStore = () => {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });
  store.dispatch(
    loreLoadRepository.fulfilled(makeRepository(), "load", { path: REPO_PATH })
  );
  return store;
};

type Store = ReturnType<typeof makeStore>;

const navigate = (store: Store, filePath: string) => {
  pathname = buildFileBrowserUrl(REPO_ID, "main", filePath);
  store.dispatch({ type: "test/navigate" });
};

const seedLoadedFile = (store: Store, path: string, content: string) => {
  const arg = { hashId: REVISION, path, repositoryPath: REPO_PATH };
  const encoded = new TextEncoder().encode(content);
  store.dispatch(filesTreeLoadFile.pending(`seed-${path}`, arg));
  store.dispatch(
    filesTreeLoadFile.fulfilled(
      {
        file: {
          content: encoded.buffer,
          byteLength: encoded.byteLength,
          isBinary: false,
        } as unknown as FsFile,
        fileDiffData: null,
        metadata: null,
      },
      `seed-${path}`,
      arg
    )
  );
};

const listRoot = (store: Store, nodes: FsNode[]) =>
  store.dispatch(
    filesTreeListDirectory.fulfilled(
      { entries: nodes, totalCount: nodes.length },
      "root",
      {
        hashId: REVISION,
        path: "/",
      }
    )
  );

const runMiddleware = (store: Store) => {
  const handler = filesTreeMiddleware({
    getState: store.getState,
    dispatch: store.dispatch,
  })((action) => action);
  return () => handler({ type: LOCATION_CHANGE, payload: {} }) as Promise<void>;
};

const withProviders = (store: Store, children: ReactNode) => (
  <Provider store={store}>
    <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
  </Provider>
);

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const FETCHED_DIR: FsNode = {
  name: "art",
  relativePath: "art",
  fullPath: `${REPO_PATH}/art`,
  type: "directory",
  isFetched: true,
  children: [],
};

const UNFETCHED_DIR: FsNode = {
  name: "src",
  relativePath: "src",
  fullPath: `${REPO_PATH}/src`,
  type: "directory",
  isFetched: false,
};

// Async rAF and MessageChannel, so a mark can only land after the commit.
class StubMessageChannel {
  port1 = {
    onmessage: null as ((event: unknown) => void) | null,
    close: () => {
      this.port1.onmessage = null;
    },
  };
  port2 = {
    postMessage: () => {
      setTimeout(() => this.port1.onmessage?.({}), 0);
    },
    close: () => undefined,
  };
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  }
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }
});

beforeEach(() => {
  pathname = "/";
  vi.clearAllMocks();
  resetActiveOperationsForTests();
  resetOperationRefsForTests();
  resetFirstUsableForTests();
  (window as unknown as { api: typeof api }).api = api;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    setTimeout(() => cb(0), 0)
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) =>
    clearTimeout(handle)
  );
  vi.stubGlobal("MessageChannel", StubMessageChannel);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("O12 — expand folder", () => {
  it("opens no operation for an already-fetched folder", async () => {
    const store = makeStore();
    listRoot(store, [FETCHED_DIR, UNFETCHED_DIR]);
    render(withProviders(store, <FilesTreeConnected />));

    fireEvent.click(screen.getByText("art"));
    await act(async () => undefined);

    expect(opened("expandFolder")).toHaveLength(0);
    expect(api.getRepositoryFs).not.toHaveBeenCalled();
  });

  it("opens expandFolder with a getRepositoryFs IPC step for an unfetched folder", async () => {
    const store = makeStore();
    listRoot(store, [FETCHED_DIR, UNFETCHED_DIR]);
    render(withProviders(store, <FilesTreeConnected />));

    fireEvent.click(screen.getByText("src"));

    expect(opened("expandFolder")).toEqual([
      [{ key: keyOf(1), kind: "expandFolder", trigger: "user" }],
    ]);
    await waitFor(() =>
      expect(records("operationSettled", keyOf(1))).toHaveLength(1)
    );
    expect(records("operationStep", keyOf(1))).toEqual([
      expect.objectContaining({
        step: expect.objectContaining({
          type: "ipc",
          channel: "getRepositoryFs",
          ok: true,
        }),
      }),
    ]);
    expect(records("operationFirstVisible", keyOf(1))).toEqual([
      expect.objectContaining({ fallback: false }),
    ]);
    expect(records("operationSettled", keyOf(1))[0]).toMatchObject({
      outcome: "ok",
    });
  });
});

describe("O12 — cached preview", () => {
  it("opens selectFile and sends operationCached", async () => {
    const store = makeStore();
    seedLoadedFile(store, "/a.txt", "hello\n");
    navigate(store, "a.txt");

    await runMiddleware(store)();

    expect(opened("selectFile")).toEqual([
      [{ key: keyOf(1), kind: "selectFile", trigger: "user" }],
    ]);
    expect(api.loadRepositoryFile).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(records("operationCached", keyOf(1))).toHaveLength(1)
    );
  });
});

describe("O7 — file selection supersession", () => {
  it("supersedes the first selection, which never settles or becomes visible", async () => {
    const first = deferred<FsFile>();
    const second = deferred<FsFile>();
    api.loadRepositoryFile
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const store = makeStore();
    const run = runMiddleware(store);

    navigate(store, "a.txt");
    const firstRun = run();
    navigate(store, "b.txt");
    const secondRun = run();
    second.resolve({
      content: new ArrayBuffer(0),
      byteLength: 0,
      isBinary: false,
    } as unknown as FsFile);
    await Promise.all([firstRun, secondRun]);

    expect(opened("selectFile")).toHaveLength(2);
    await waitFor(() =>
      expect(records("operationSuperseded", keyOf(1))).toEqual([
        expect.objectContaining({ by: keyOf(2) }),
      ])
    );
    // The second load records its read; the first was aborted before its own.
    await waitFor(() =>
      expect(records("operationStep", keyOf(2)).length).toBeGreaterThan(0)
    );
    expect(records("operationSettled", keyOf(1))).toHaveLength(0);
    expect(records("operationFirstVisible", keyOf(1))).toHaveLength(0);
  });
});

describe("O10 — paint", () => {
  it("marks the selected text preview visible after paint", async () => {
    const store = makeStore();
    seedLoadedFile(store, "/notes.txt", "hello\n");
    navigate(store, "notes.txt");
    setActiveOperation("selectFile", openOperation("selectFile", "user"));

    render(withProviders(store, <FilesTreeFileConnected />));

    expect(records("operationFirstVisible")).toHaveLength(0);
    await waitFor(() =>
      expect(records("operationFirstVisible", keyOf(1))).toEqual([
        expect.objectContaining({ fallback: false }),
      ])
    );
  });

  it("marks an image preview visible on the image's load", async () => {
    const store = makeStore();
    seedLoadedFile(store, "/img/a.png", "");
    navigate(store, "img/a.png");
    setActiveOperation("selectFile", openOperation("selectFile", "user"));

    const { container } = render(
      withProviders(store, <FilesTreeFileConnected />)
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(records("operationFirstVisible")).toHaveLength(0);

    fireEvent.load(img!);

    await waitFor(() =>
      expect(records("operationFirstVisible", keyOf(1))).toEqual([
        expect.objectContaining({ fallback: false }),
      ])
    );
  });

  it("marks the active openRepository once the root tree has entries, and first usable once", async () => {
    const store = makeStore();
    setActiveOperation(
      "openRepository",
      openOperation("openRepository", "user")
    );
    render(withProviders(store, <FilesTreeConnected />));

    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(records("operationFirstVisible")).toHaveLength(0);
    expect(records("firstUsable")).toHaveLength(0);

    act(() => {
      listRoot(store, [FETCHED_DIR]);
    });

    await waitFor(() =>
      expect(records("operationFirstVisible", keyOf(1))).toHaveLength(1)
    );
    await waitFor(() =>
      expect(records("firstUsable")).toEqual([
        expect.objectContaining({ screen: "tree" }),
      ])
    );

    act(() => {
      listRoot(store, [FETCHED_DIR, UNFETCHED_DIR]);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(records("firstUsable")).toHaveLength(1);
  });
});
