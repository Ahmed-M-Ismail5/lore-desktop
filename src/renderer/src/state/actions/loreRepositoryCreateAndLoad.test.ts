// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loreRepositoryCreateAndLoad,
  resolveCreateRepositoryUrl,
} from "./loreRepositoryCreateAndLoad";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type * as UrlHelpers from "@renderer/utils/urlHelpers";

const awaitLoreInvokeMock = vi.fn();
const clearAuthIdentityMock = vi.fn();
const buildUrlWithOrgMock = vi.fn();

// Spies on the real builder so an unsafe namespace can be shown never to reach
// the URL at all, not merely to be absent from the result.
vi.mock("@renderer/utils/urlHelpers", async (importOriginal) => {
  const actual = await importOriginal<typeof UrlHelpers>();
  return {
    ...actual,
    buildRemoteRepositoryUrlWithOrg: (
      ...args: Parameters<typeof actual.buildRemoteRepositoryUrlWithOrg>
    ) => {
      buildUrlWithOrgMock(...args);
      return actual.buildRemoteRepositoryUrlWithOrg(...args);
    },
  };
});

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

const commandHandlers: Record<string, (event: unknown) => void> =
  Object.create(null);

vi.mock("@renderer/utils/loreEventDispatcher", () => ({
  subscribeToCommand: (commandId: string, handler: (e: unknown) => void) => {
    commandHandlers[commandId] = handler;
    return () => delete commandHandlers[commandId];
  },
}));

vi.mock("./clearAuthIdentity", () => ({
  clearAuthIdentity: (options: unknown) => clearAuthIdentityMock(options),
}));

vi.mock("./loreRepositoryCreate", () => ({
  loreRepositoryCreate: () => ({ type: "lore/repositoryCreate/fulfilled" }),
}));

vi.mock("./loreRepositoryList", () => ({
  loreRepositoryList: () => ({ type: "lore/repositoryList/fulfilled" }),
}));

const REPO_PATH = "/disk/my-repo";

vi.mock("./loreLoadRepository", () => ({
  loreLoadRepository: () => ({ type: "lore/loadRepository/fulfilled" }),
  openRepositoryOperation: () => "op-test",
}));

describe("loreRepositoryCreateAndLoad creator stamping", () => {
  let dispatched: { type: string; payload?: unknown }[];
  let dispatch: ReturnType<typeof vi.fn>;

  const run = (
    serverUrl: string | undefined,
    currentUserOrgName: string | null
  ) =>
    loreRepositoryCreateAndLoad({
      repoName: "my-repo",
      locationOnDisk: "/disk",
      serverUrl,
      org: serverUrl ? "some-org" : undefined,
    })(
      dispatch,
      () =>
        ({
          repositories: { currentUserOrgName },
          orgs: { organizations: null, currentUserOrgName: null },
        }) as never,
      undefined
    );

  beforeEach(() => {
    dispatched = [];
    dispatch = vi.fn((action: { type: string; payload?: unknown }) => {
      dispatched.push(action);
      return {
        unwrap: () =>
          Promise.resolve({ id: "repo-1", repositoryPath: REPO_PATH }),
      };
    });
  });

  const stampFor = () =>
    dispatched.find((a) => a.type.includes("setRepositoryCreatorInfo")) as
      | { payload: { key: string; creatorUsername: string } }
      | undefined;

  it("stamps the creating user on a local-only create so Personal can exclude other owners later", async () => {
    await run(undefined, "alice");
    expect(stampFor()?.payload).toEqual({
      key: hashRepositoryPath(REPO_PATH),
      creatorUsername: "alice",
    });
  });

  // Guessing an owner would be worse than none: the Personal filter treats an
  // unknown creator as the current user's, which is recoverable; a wrong stamp
  // is persisted and is not.
  it("stamps nothing on a local-only create when the current user is unknown", async () => {
    await run(undefined, null);
    expect(stampFor()).toBeUndefined();
  });

  it("stamps nothing on a remote create — its creator resolves from the remote", async () => {
    await run("lores://host", "alice");
    expect(stampFor()).toBeUndefined();
  });
});

type Options = AwaitLoreInvokeOptions<unknown>;
type InvokeArgs = Options["args"];

const token = (preferredUsername: unknown) => ({
  tag: LoreEventTag.AUTH_USER_TOKEN,
  data: { id: "user-1", preferredUsername, expires: 0 },
});
const complete = (status: number) => ({
  tag: LoreEventTag.COMPLETE,
  data: { status },
});

const invokeEndListeners = new Set<(args: { commandId: string }) => void>();
const loreInvokeMock = vi.fn();

// The reply resolves first and the events stream on a later tick, the ordering
// that previously dropped them; LORE_INVOKE_END follows the last event.
const lookup =
  (status: number, events: unknown[]) =>
  (args: InvokeArgs): Promise<unknown> => {
    setTimeout(() => {
      for (const event of events) commandHandlers[args.commandId]?.(event);
      for (const listener of [...invokeEndListeners]) {
        listener({ commandId: args.commandId });
      }
    });
    return Promise.resolve({ status });
  };
type Lookup = ReturnType<typeof lookup>;

const signedIn = (username: unknown) =>
  lookup(0, [token(username), complete(0)]);
// What the real SDK returns: the lookup keys the token store by the lores://
// URL, login stores under the auth service URL, so it finds nothing either way.
const noTokenFound = lookup(0, [complete(0)]);
const notAuthenticated = lookup(16, [complete(16)]);
const notAuthorized = lookup(17, [token("svc.account"), complete(17)]);
const authless = lookup(1, [
  {
    tag: LoreEventTag.COMPLETE,
    data: {
      status: 1,
      error: { errorCode: 1, message: "no auth endpoint available" },
    },
  },
]);

const loginAs =
  (name: unknown) =>
  (options: Options): Promise<unknown> => {
    options.onEvent?.({
      tag: LoreEventTag.AUTH_USER_INFO,
      data: { id: "user-2", name },
    } as never);
    return Promise.resolve({ status: 0 });
  };

// Serves authLocalUserInfo calls from `lookups` in order; login uses `login`.
function mockServer(
  lookups: Lookup[],
  login: (options: Options) => Promise<unknown> = loginAs("jane.doe")
) {
  const queue = [...lookups];
  loreInvokeMock.mockImplementation((args: InvokeArgs) => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected authLocalUserInfo call");
    return next(args);
  });
  awaitLoreInvokeMock.mockImplementation((options: Options) => {
    if (options.args.loreLibCall === "authLoginInteractive")
      return login(options);
    throw new Error(`unexpected ${options.args.loreLibCall} call`);
  });
}

const lookupCalls = () => loreInvokeMock.mock.calls as [InvokeArgs][];
const loginCalls = () =>
  awaitLoreInvokeMock.mock.calls.filter(
    ([options]: [Options]) =>
      options.args.loreLibCall === "authLoginInteractive"
  );

const resolveFresh = () =>
  resolveCreateRepositoryUrl("lores://host", "", null, "my-repo");

describe("resolveCreateRepositoryUrl", () => {
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset();
    clearAuthIdentityMock.mockReset();
    loreInvokeMock.mockReset();
    buildUrlWithOrgMock.mockReset();
    invokeEndListeners.clear();
    vi.stubGlobal("window", {
      api: {
        loreInvoke: loreInvokeMock,
        onLoreInvokeEnd: (cb: (args: { commandId: string }) => void) => {
          invokeEndListeners.add(cb);
          return () => invokeEndListeners.delete(cb);
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns undefined for a local/authless create (no serverUrl)", async () => {
    await expect(
      resolveCreateRepositoryUrl(undefined, "", "jane.doe", "my-repo")
    ).resolves.toBeUndefined();
    expect(loreInvokeMock).not.toHaveBeenCalled();
  });

  it("builds serverUrl/org/repo when an explicit org is selected", async () => {
    await expect(
      resolveCreateRepositoryUrl(
        "lores://host",
        "SomeOrg",
        "jane.doe",
        "my-repo"
      )
    ).resolves.toBe("lores://host/SomeOrg/my-repo");
    expect(loreInvokeMock).not.toHaveBeenCalled();
  });

  it("uses the cached signed-in namespace when no org is selected (Personal)", async () => {
    await expect(
      resolveCreateRepositoryUrl("lores://host", "", "jane.doe", "my-repo")
    ).resolves.toBe("lores://host/jane.doe/my-repo");
    expect(loreInvokeMock).not.toHaveBeenCalled();
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
  });

  // Fresh app: no repo load has cached currentUserOrgName yet.
  it("logs in and takes the namespace from the login when the lookup finds no token", async () => {
    mockServer([noTokenFound], loginAs("jane.doe"));

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");

    const [[login]] = loginCalls() as [Options][];
    expect(login.args.loreLibArgs).toEqual({
      noBrowser: false,
      remoteUrl: "lores://host",
    });
    expect(login.resolveOnComplete).toBe(true);
    // A second lookup would miss for the same reason as the first.
    expect(lookupCalls()).toHaveLength(1);
    expect(clearAuthIdentityMock).not.toHaveBeenCalled();
  });

  it("reports the namespace error when the login finds an authless server", async () => {
    mockServer([noTokenFound], () =>
      Promise.reject(new Error("no authentication configured on server"))
    );

    await expect(resolveFresh()).rejects.toThrow(/personal namespace/i);
    expect(loginCalls()).toHaveLength(1);
  });

  it("asks to sign in when the login reports no user", async () => {
    mockServer([noTokenFound], () => Promise.resolve({ status: 0 }));

    await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
  });

  it("uses the lookup's namespace without logging in when it does find a token", async () => {
    mockServer([signedIn("jane.doe")]);

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");

    const [[args]] = lookupCalls();
    expect(args.loreLibCall).toBe("authLocalUserInfo");
    expect(args.repositoryPath).toBe("");
    expect(args.loreLibArgs).toEqual({
      withIdentityToken: true,
      authEndpoint: "lores://host",
    });
    expect(loginCalls()).toHaveLength(0);
    expect(invokeEndListeners.size).toBe(0);
  });

  // Status 16 is not what this call returns when signed out (see noTokenFound),
  // but an explicit not-authenticated must still lead to a login.
  it("logs in when the lookup reports not authenticated", async () => {
    mockServer([notAuthenticated]);

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");
    expect(loginCalls()).toHaveLength(1);
    expect(clearAuthIdentityMock).not.toHaveBeenCalled();
  });

  it("drops a rejected identity before logging in, never creating under its namespace", async () => {
    mockServer([notAuthorized]);

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");
    expect(clearAuthIdentityMock).toHaveBeenCalledWith({
      repositoryPath: "",
      authUrl: "lores://host",
      userId: "user-1",
    });
    expect(loginCalls()).toHaveLength(1);
    expect(clearAuthIdentityMock.mock.invocationCallOrder[0]).toBeLessThan(
      awaitLoreInvokeMock.mock.invocationCallOrder[0]
    );
  });

  it("surfaces a failed or cancelled login", async () => {
    mockServer([noTokenFound], () =>
      Promise.reject(new Error("Login cancelled"))
    );

    await expect(resolveFresh()).rejects.toThrow("Login cancelled");
  });

  it("does not attempt a login when the lookup reports an authless or unreachable server", async () => {
    mockServer([authless]);

    await expect(resolveFresh()).rejects.toThrow(/personal namespace/i);
    expect(loginCalls()).toHaveLength(0);
  });

  // The server-supplied name becomes a URL path segment, so an unsafe one is
  // rejected rather than escaped — it would otherwise repoint the create.
  it("asks to sign in when the login's name contains a path separator, building no URL", async () => {
    mockServer([noTokenFound], loginAs("a/b"));

    await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
    expect(buildUrlWithOrgMock).not.toHaveBeenCalled();
  });

  it("asks to sign in when the login's name contains a newline", async () => {
    mockServer([noTokenFound], loginAs("jane\ndoe"));

    await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
    expect(buildUrlWithOrgMock).not.toHaveBeenCalled();
  });

  it("asks to sign in when the login's name is '..'", async () => {
    mockServer([noTokenFound], loginAs(".."));

    await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
    expect(buildUrlWithOrgMock).not.toHaveBeenCalled();
  });

  it("asks to sign in when the login's name is '.'", async () => {
    mockServer([noTokenFound], loginAs("."));

    await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
    expect(buildUrlWithOrgMock).not.toHaveBeenCalled();
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["a number", 42],
    ["an object", { toString: () => "jane.doe" }],
  ])(
    "asks to sign in when the login's name is %s, never building a URL from it",
    async (_label, name) => {
      mockServer([noTokenFound], loginAs(name));

      await expect(resolveFresh()).rejects.toThrow(/sign in to this server/i);
      expect(buildUrlWithOrgMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["a number", 42],
  ])(
    "logs in when the cached token's username is %s",
    async (_label, preferredUsername) => {
      mockServer([signedIn(preferredUsername)], loginAs("jane.doe"));

      await expect(resolveFresh()).resolves.toBe(
        "lores://host/jane.doe/my-repo"
      );
      expect(loginCalls()).toHaveLength(1);
    }
  );

  it("ignores an unsafe cached namespace and takes the login's name instead", async () => {
    mockServer([signedIn("a/b")], loginAs("jane.doe"));

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");
    expect(loginCalls()).toHaveLength(1);
    expect(buildUrlWithOrgMock).toHaveBeenCalledWith(
      "lores://host",
      "jane.doe",
      "my-repo"
    );
  });

  // No stream end follows a failed invoke; waiting for one would hang.
  it("does not wait for a stream end when the invoke itself fails", async () => {
    mockServer([() => Promise.reject(new Error("ipc failed"))]);

    await expect(resolveFresh()).resolves.toBe("lores://host/jane.doe/my-repo");
    expect(invokeEndListeners.size).toBe(0);
  });
});
