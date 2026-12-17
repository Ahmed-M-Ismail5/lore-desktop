// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import { loreRepositoryCreate } from "@renderer/state/actions/loreRepositoryCreate";
import { loreRepositoryList } from "@renderer/state/actions/loreRepositoryList";
import { selectCurrentUserOrgName } from "@renderer/state/selectors/currentUserOrgNameSelector";
import {
  getRepositoryEntryKey,
  setRepositoryCreatorInfo,
} from "@renderer/state/slices/repositoriesSlice";
import { cacheRepositories } from "@renderer/state/slices/serversSlice";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { hiResNow } from "@renderer/utils/hiResNow";
import { subscribeToCommand } from "@renderer/utils/loreEventDispatcher";
import { recordCommandHandled } from "@renderer/utils/recordCommandHandled";
import { buildRemoteRepositoryUrlWithOrg } from "@renderer/utils/urlHelpers";
import { isGrpcTransportLog } from "@shared/loreLogRelevance";
import { ulid } from "ulid";

import { interpretAuthEvents, isAuthlessError } from "./authResult";
import { clearAuthIdentity } from "./clearAuthIdentity";

import type { AuthResult } from "./authResult";
import type { AppDispatch, RootState } from "../store";
import type {
  LoreAuthLocalUserInfoArgs,
  LoreAuthLoginInteractiveArgs,
} from "@lore-vcs/sdk/types/args";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

interface RepositoryCreateAndLoadRequest {
  repoName: string;
  locationOnDisk: string;
  serverUrl?: string;
  // Org/namespace selected in the form (empty = "Personal"). Used only for
  // authed remotes, which require a namespace.
  org?: string;
  authToken?: string;
  showProgress?: boolean;
}

// LORE_INVOKE_END follows the command's final event flush on the same channel,
// so unlike the invoke reply it can't overtake the streamed events.
function waitForInvokeEnd(commandId: string) {
  let unsubscribe = () => {};
  const ended = new Promise<void>((resolve) => {
    unsubscribe = window.api.onLoreInvokeEnd((args) => {
      if (args.commandId === commandId) resolve();
    });
  });
  return { ended, unsubscribe: () => unsubscribe() };
}

// No on-disk repo exists yet, so target the server directly, as clone does.
async function lookupServerAuth(serverUrl: string): Promise<AuthResult> {
  const commandId = ulid();
  const authEvents: LoreEvent[] = [];
  const unsubscribeEvents = subscribeToCommand(commandId, (event) => {
    if (
      event.tag === LoreEventTag.COMPLETE ||
      event.tag === LoreEventTag.AUTH_USER_TOKEN ||
      isGrpcTransportLog(event)
    ) {
      authEvents.push(event);
    }
  });
  const invokeEnd = waitForInvokeEnd(commandId);
  try {
    // Bypasses awaitLoreInvoke, which unsubscribes on the reply: authless and
    // rejected lookups reply non-zero, and that reply can beat the token and
    // COMPLETE that interpretAuthEvents needs.
    try {
      await window.api.loreInvoke<LoreAuthLocalUserInfoArgs>({
        commandId,
        loreLibCall: "authLocalUserInfo",
        repositoryPath: "",
        loreLibArgs: { withIdentityToken: true, authEndpoint: serverUrl },
        requestedAt: hiResNow(),
      });
    } finally {
      recordCommandHandled(commandId);
    }
    await invokeEnd.ended;
  } catch {
    // The invoke itself failed, so no stream end is coming.
  } finally {
    invokeEnd.unsubscribe();
    unsubscribeEvents();
  }
  return interpretAuthEvents(authEvents);
}

// Typed as string but arrives over IPC; never coerce a missing name to "undefined".
const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

// Lore sets AUTH_USER_INFO's name to the preferred username, else name, else id.
async function loginToServer(
  serverUrl: string,
  auth: AuthResult
): Promise<string | undefined> {
  // The browser flow reuses a rejected token, repeating the denial.
  if (auth.notAuthorized) {
    await clearAuthIdentity({
      repositoryPath: "",
      authUrl: serverUrl,
      userId: auth.tokenEvent?.data.id,
    });
  }
  let username: string | undefined;
  await awaitLoreInvoke<LoreAuthLoginInteractiveArgs>({
    args: {
      commandId: ulid(),
      loreLibCall: "authLoginInteractive",
      repositoryPath: "",
      loreLibArgs: { noBrowser: false, remoteUrl: serverUrl },
    },
    // The reply can overtake the streamed AUTH_USER_INFO; COMPLETE cannot.
    resolveOnComplete: true,
    onEvent: (event) => {
      if (event.tag === LoreEventTag.AUTH_USER_INFO) {
        username = nonEmptyString(event.data.name);
      }
    },
  });
  return username;
}

// A rejected token still carries a preferredUsername, so gate on success.
const usernameFrom = (auth: AuthResult) =>
  auth.succeeded
    ? nonEmptyString(auth.tokenEvent?.data.preferredUsername)
    : undefined;

// Server-supplied and used as a URL path segment: reject unsafe values instead
// of escaping them, so the create cannot be pointed at another namespace.
const UNSAFE_NAMESPACE_CHARS = /[/\\\s?#%]/;

const isControlChar = (char: string) => {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
};

const isSafeNamespaceSegment = (name: string) =>
  name.length > 0 &&
  // URL normalization collapses dot segments.
  name !== "." &&
  name !== ".." &&
  !UNSAFE_NAMESPACE_CHARS.test(name) &&
  !Array.from(name).some(isControlChar);

// Length only: the value itself is untrusted and may carry a crafted payload.
const warnUnsafeNamespace = (source: string, name: string) =>
  console.warn(
    `Ignoring unsafe personal namespace from ${source} (length ${name.length})`
  );

// Unreachable servers also report as authless, so don't claim either cause.
const namespaceUnavailableError = () =>
  new Error(
    "Couldn't determine your personal namespace on this server. Check that it is reachable, or pick an organization."
  );

// Logs in here rather than leaving it to loreRepositoryCreate: its login retry
// runs after the URL is built, too late to supply the namespace.
async function resolvePersonalNamespace(serverUrl: string): Promise<string> {
  const auth = await lookupServerAuth(serverUrl);
  const cachedUsername = usernameFrom(auth);
  if (cachedUsername) {
    if (isSafeNamespaceSegment(cachedUsername)) return cachedUsername;
    warnUnsafeNamespace("the cached token", cachedUsername);
  }
  // The lookup uses the server URL but login saves the token under the auth
  // URL, so the lookup misses (reading as authless); only a failed one is trusted.
  if (auth.isAuthless && !auth.succeeded) throw namespaceUnavailableError();
  let username: string | undefined;
  try {
    username = await loginToServer(serverUrl, auth);
  } catch (err) {
    if (isAuthlessError(err)) throw namespaceUnavailableError();
    throw err;
  }
  if (username) {
    if (isSafeNamespaceSegment(username)) return username;
    warnUnsafeNamespace("the login", username);
  }
  throw new Error(
    "Sign in to this server to create a personal repository, or pick an organization."
  );
}

// Decides the remote URL for a create. Local (no serverUrl) returns undefined.
// The URL is serverUrl/<org>/repo, where <org> is the explicit selection or the
// signed-in user's namespace (Personal). The repo name is a single segment (the
// form rejects slashes), so the org always comes from the dropdown rather than
// the name. The namespace is looked up when not cached: on a fresh app no repo
// load has populated currentUserOrgName yet.
export const resolveCreateRepositoryUrl = async (
  serverUrl: string | undefined,
  org: string | undefined,
  currentUserOrgName: string | null,
  repoName: string
): Promise<string | undefined> => {
  if (!serverUrl) return undefined;
  const orgForUrl =
    org || currentUserOrgName || (await resolvePersonalNamespace(serverUrl));
  return buildRemoteRepositoryUrlWithOrg(serverUrl, orgForUrl, repoName);
};

export const loreRepositoryCreateAndLoad = createAsyncThunk<
  void,
  RepositoryCreateAndLoadRequest,
  { dispatch: AppDispatch; state: RootState }
>(
  "lore/repositoryCreateAndLoad",
  async (
    { repoName, locationOnDisk, serverUrl, org, authToken },
    { dispatch, getState }
  ) => {
    const repositoryPath = locationOnDisk
      ? `${locationOnDisk}/${repoName}`
      : repoName;

    const repositoryUrl = await resolveCreateRepositoryUrl(
      serverUrl,
      org,
      selectCurrentUserOrgName(getState()),
      repoName
    );

    await dispatch(
      loreRepositoryCreate({ repositoryPath, repositoryUrl, serverUrl })
    ).unwrap();

    const loaded = await dispatch(
      loreLoadRepository({
        path: repositoryPath,
        authToken,
        // No server selected → local-only repo; flag it so it's persisted.
        localOnly: !serverUrl,
        operation: openRepositoryOperation("user"),
      })
    ).unwrap();

    // A local-only repo has no remote, so repositoryCreatorResolverMiddleware
    // can never resolve its creator — this create is the only moment ownership
    // is known. Stamp it here and nowhere else: inferring it on a later load
    // would durably misattribute repos left behind by another Lore identity.
    // Unknown current user means we stay silent rather than guess.
    const creatorUsername = selectCurrentUserOrgName(getState());
    if (!serverUrl && creatorUsername) {
      dispatch(
        setRepositoryCreatorInfo({
          key: getRepositoryEntryKey(loaded),
          creatorUsername,
        })
      );
    }

    // Refresh the list so the new repository is visible in the table as soon
    // as the background process disappears.
    if (serverUrl) {
      try {
        const repos = await dispatch(
          loreRepositoryList({ serverUrl })
        ).unwrap();
        dispatch(cacheRepositories({ serverUrl, repos }));
      } catch {
        // Best-effort — onCreated triggers a fallback refresh.
      }
    }
  }
);
