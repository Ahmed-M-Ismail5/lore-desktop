// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ProgressIndicator } from "@epicgames/eds-react";
import { CenteredContentLayout } from "@renderer/layouts/CenteredContentLayout";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { centeredBoxStyle, type CssProps } from "@renderer/theme/styles";
import { markRepositoryRouteActive } from "@renderer/utils/repositoryRouteSession";
import { runtimeSettings } from "@renderer/utils/runtimeSettings";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import config from "@shared/config";
import { use, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { push, replace } from "redux-first-history";

const layoutStyle: CssProps = {
  height: "100%",
};

const contentBoxStyle: CssProps = {
  height: "100%",
};

export const LoginPage = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
  const { token } = use(runtimeSettings);
  const sessionReadStartedRef = useRef(false);

  useEffect(() => {
    (async () => {
      // CLI path (Open / Open Recent / direct invocation): load it if not
      // already loaded, then navigate to its file browser.
      const { path, isValidRepositoryPath } =
        await window.api.getRepositoryPath();
      if (isValidRepositoryPath) {
        if (path !== repositoryPath) {
          // This load is the session's read too: its fulfilled re-runs this
          // effect into the matching-path branch, which must not read again.
          sessionReadStartedRef.current = true;
          dispatch(
            loreLoadRepository({
              path,
              authToken: token,
              forceCheckAuth: true,
              operation: openRepositoryOperation("startup"),
            })
          );
          return;
        }
        if (repositoryId && branchName) {
          // Persisted id/branch may be stale. Navigate on them for a fast
          // first paint, then read the repo once to reconcile.
          if (!sessionReadStartedRef.current) {
            sessionReadStartedRef.current = true;
            // The route mounts right after; clear a stale exit flag so the
            // reconciliation is not rejected, yet a later exit still stops it.
            markRepositoryRouteActive();
            dispatch(
              loreLoadRepository({
                path,
                authToken: token,
                background: true,
                allowInteractiveLogin: true,
                operation: openRepositoryOperation("startup"),
              })
            );
          }
          dispatch(replace(buildFileBrowserUrl(repositoryId, branchName)));
          return;
        }
      }

      // No CLI path → land on the repositories list. Persisted last-loaded
      // repo is intentionally NOT auto-restored on a normal launch; the user
      // picks the next repo from the list.
      dispatch(push(config.paths.frontend.repositoriesLocal));
    })();
  }, [dispatch, repositoryId, repositoryPath, branchName, token]);

  return (
    <CenteredContentLayout rootCss={layoutStyle}>
      <div css={[centeredBoxStyle, contentBoxStyle]}>
        <ProgressIndicator label={t("loading")} />
      </div>
    </CenteredContentLayout>
  );
};
