// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Repository View switch dialog (ref 25254).
//
// One connected file, not a connected/presentation pair: selections, text
// and checks are interdependent enough that splitting them would just move
// props back and forth between two files (same call CloneRepositoryModalConnected
// makes for a comparable multi-phase EDS modal).

import {
  AlertInline,
  Button,
  EDSProvider,
  Modal,
  ModalContent,
  ModalHeader,
  ProgressIndicator,
  Select,
  Tag,
  Text,
  TextField,
  highDensityThemeClass,
  themeVars,
} from "@epicgames/eds-react";
import { ViewFilterTree } from "@renderer/components/ViewFilterTree";
import { useSingleRepositoryViewModalInstance } from "@renderer/hooks/useSingleRepositoryViewModalInstance";
import { applyRepositoryView } from "@renderer/state/actions/applyRepositoryView";
import { loreRepositoryViewCheckLocalChanges } from "@renderer/state/actions/loreRepositoryViewCheckLocalChanges";
import { loreRepositoryViewDryRun } from "@renderer/state/actions/loreRepositoryViewDryRun";
import { loreRepositoryViewListFiles } from "@renderer/state/actions/loreRepositoryViewListFiles";
import { loreRepositoryViewReadNamedFile } from "@renderer/state/actions/loreRepositoryViewReadNamedFile";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryActiveViewRulesSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryRevisionLocalSelector,
  lastLoadedRepositoryServerUrlSelector,
  repositoryNameSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { pendingViewApplyForCurrentRepositorySelector } from "@renderer/state/selectors/pendingViewApplySelector";
import { repositoryViewSelector } from "@renderer/state/selectors/repositoryViewSelector";
import { clearPendingViewApply } from "@renderer/state/slices/pendingViewApplySlice";
import { spacing } from "@renderer/theme/spacing";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { createIsPathExcluded } from "@renderer/utils/createIsPathExcluded";
import { formatFileSize } from "@renderer/utils/formatFileSize";
import {
  chooseStartingRepositoryView,
  getDroppedFolders,
  rulesEqual,
  selectionsToRules,
} from "@renderer/utils/repositoryViewRules";
import {
  parseViewFilterPathspec,
  serializeViewFilterSelections,
} from "@renderer/utils/viewFilterPathspec";
import {
  EMPTY_SELECTIONS,
  isPathIncluded,
} from "@renderer/utils/viewFilterSelection";
import {
  getErrorMessage,
  isTransientConnectionError,
} from "@shared/loreErrors";
import { debounce } from "radash";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import type { RepositoryViewLocalChange } from "@renderer/state/actions/loreRepositoryViewCheckLocalChanges";
import type { RepositoryViewDryRunSummary } from "@renderer/state/actions/loreRepositoryViewDryRun";
import type { RepositoryView } from "@renderer/state/slices/repositoryViewSlice";
import type { CssProps } from "@renderer/theme/styles";
import type { ViewFilterSelections } from "@renderer/utils/viewFilterSelection";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  // Set when opened via a plugin's workspace.requestView call: pre-selects
  // this named view file and shows the confirmation banner. Never applies
  // anything by itself — Apply view still requires a user click.
  requestedViewFile?: string;
  requestedByPluginId?: string;
}

// Apply's outcome table (ref 25255):
// - connectionLost: transport dropped mid-widening — same fingerprint clone
//   retries on (isTransientConnectionError). Retryable; the view was not
//   yet published, so re-running Apply completes it.
// - generic: everything else. Includes a local-modification refusal (the
//   pre-check already blocks Apply for the cases it catches, so this is
//   Lore's raw refusal text for whatever slipped past it), an unverified
//   diverged-branch "needs a merge" refusal (no fingerprint to match on),
//   and the "offline, narrowing onto not-yet-local content" case:
//   isLocalOnly means no remote at all, so a "Connect to
//   change the view" recovery can never actually apply to the repos this
//   would fire on — falls through to Lore's raw message instead of giving
//   an impossible instruction.
type ApplyErrorKind = "connectionLost" | "generic";

interface ApplyErrorState {
  kind: ApplyErrorKind;
  message: string;
}

const CHECK_DEBOUNCE_MS = 500;
const EVERYTHING_VALUE = "__everything__";
const NAMED_PREFIX = "named:";
// Matches no listed option: a hand edit or restored custom baseline lands
// here instead of a stale "Load file..."/named-view label. Rendered as a
// disabled "Custom" entry, not the bare placeholder.
const NO_SOURCE_VALUE = "";

const contentWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(2),
};

const subtitleStyle: CssProps = {
  marginBottom: spacing(2),
};

const pluginRequestBannerStyle: CssProps = {
  marginBottom: spacing(2),
};

const resumedApplyBannerStyle: CssProps = {
  marginBottom: spacing(2),
};

const bodyStyle: CssProps = {
  display: "flex",
  gap: spacing(3),
  minHeight: 360,
};

const paneStyle: CssProps = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  gap: spacing(1),
  minWidth: 0,
};

const treePaneStyle: CssProps = {
  ...paneStyle,
  border: `1px solid ${themeVars.color.border.subtle}`,
  borderRadius: themeVars.size.borderRadius[8],
  padding: spacing(1),
  overflowY: "auto",
  maxHeight: 420,
};

const textAreaStyle: CssProps = {
  flex: 1,
  textarea: { resize: "none", height: "100%", fontFamily: "monospace" },
};

// flex-end, not a guessed marginTop: Select has a label row the button
// doesn't, so this is what bottom-aligns the button with the input itself
// rather than the label above it.
const sourceRowStyle: CssProps = {
  display: "flex",
  gap: spacing(),
  alignItems: "flex-end",
};

const sourceSelectStyle: CssProps = {
  flex: 1,
};

const helperTextStyle: CssProps = {
  fontSize: "11px",
};

// File names and Lore messages can be long unbroken strings.
const errorTextStyle: CssProps = {
  overflowWrap: "anywhere",
  whiteSpace: "normal",
  minWidth: 0,
  maxWidth: "100%",
};

const textLabelStyle: CssProps = {
  marginTop: spacing(2),
};

const footerContentStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(0.5),
  alignItems: "flex-start",
};

// ModalFooter only takes closeButton/submitButton, no slot for the status
// line, so this is our own row instead (padding measured against the running
// app), status left / buttons right, no divider.
const customFooterStyle: CssProps = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-end",
  gap: spacing(4),
  padding: spacing(5),
};

const footerStatusStyle: CssProps = {
  flex: 1,
  minWidth: 0,
};

const footerButtonsStyle: CssProps = {
  display: "flex",
  gap: spacing(2),
  flexShrink: 0,
};

const localChangesListStyle: CssProps = {
  margin: 0,
  paddingLeft: themeVars.size.dimension[16],
};

const dryRunRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
};

// Falls back to a read-only "custom" rule list when text isn't
// tree-representable ("Custom view: n rules", tree read-only, text
// editable).
function resolveTextSource(text: string): {
  selections: ViewFilterSelections;
  customRules: string[] | null;
  // A line parseViewFilterPathspec flagged as using a reserved pattern
  // character — Apply would otherwise silently do nothing.
  unsafeLine: string | null;
} {
  const parsed = parseViewFilterPathspec(text);
  if (parsed.selections) {
    return {
      selections: parsed.selections,
      customRules: null,
      unsafeLine: null,
    };
  }
  return {
    selections: EMPTY_SELECTIONS,
    customRules: text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    unsafeLine: parsed.unsafeLine ?? null,
  };
}

export const RepositoryViewModalConnected = ({
  isOpen: requestedIsOpen,
  onClose,
  requestedViewFile,
  requestedByPluginId,
}: Props) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();

  const isOpen = useSingleRepositoryViewModalInstance(requestedIsOpen, onClose);

  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryName = useAppSelector(repositoryNameSelector);
  const revision = useAppSelector(lastLoadedRepositoryRevisionLocalSelector);
  const outOfViewPaths = useAppSelector(
    lastLoadedRepositoryOutOfViewPathsSelector
  );
  const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);
  const activeViewRules = useAppSelector(
    lastLoadedRepositoryActiveViewRulesSelector
  );
  const serverUrl = useAppSelector(lastLoadedRepositoryServerUrlSelector);
  // A local-only repository's remote is a placeholder nothing answers on.
  const remoteUrl = isLocalOnly ? undefined : (serverUrl ?? undefined);
  const sessionView = useAppSelector((state) =>
    repositoryViewSelector(state, repositoryPath)
  );
  // An apply this repository never confirmed finished (ref 25924); null on
  // an ordinary open.
  const pendingApply = useAppSelector(
    pendingViewApplyForCurrentRepositorySelector
  );

  // The baseline (currently active) view's own exclusions — a folder in
  // here was never materialized on disk, so the pre-apply local-changes
  // scan must not try to walk it (see runChecks below). outOfViewPaths only
  // lists excluded paths that do exist on disk; the baseline's selections
  // (set by resetFromBaseline) cover an excluded folder with nothing there.
  const isOutOfViewOnDisk = useMemo(
    () => createIsPathExcluded(outOfViewPaths),
    [outOfViewPaths]
  );
  const baselineSelectionsRef = useRef<ViewFilterSelections | null>(null);

  const [selections, setSelections] =
    useState<ViewFilterSelections>(EMPTY_SELECTIONS);
  const [customRules, setCustomRules] = useState<string[] | null>(null);
  // Mirrors resolveTextSource's unsafeLine, above.
  const [unsafeRuleLine, setUnsafeRuleLine] = useState<string | null>(null);
  const [textValue, setTextValue] = useState("");
  const [selectedSourceValue, setSelectedSourceValue] =
    useState(EVERYTHING_VALUE);
  const [resetToken, setResetToken] = useState(0);

  const [namedFiles, setNamedFiles] = useState<string[]>([]);
  const [namedFilesError, setNamedFilesError] = useState(false);
  const [isLoadingSource, setIsLoadingSource] = useState(false);
  const [loadSourceError, setLoadSourceError] = useState<string | null>(null);

  const [localChanges, setLocalChanges] = useState<
    RepositoryViewLocalChange[] | null
  >(null);
  const [dryRunSummary, setDryRunSummary] =
    useState<RepositoryViewDryRunSummary | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [localChangesUnchecked, setLocalChangesUnchecked] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [changesFound, setChangesFound] = useState(0);
  const [isApplying, setIsApplying] = useState(false);
  const [applyError, setApplyError] = useState<ApplyErrorState | null>(null);
  const [isResumedApply, setIsResumedApply] = useState(false);

  // Frozen at open; compared against to detect changes. Chosen by
  // chooseStartingRepositoryView (see repositoryViewSlice's doc comment).
  const baselineRulesRef = useRef<string[]>([]);
  const baselineViewRef = useRef<RepositoryView>({
    kind: "whole",
    name: null,
    rules: [],
  });

  // Bumped on close/reopen and at the start of each named-file or Load
  // file... read, so a still-in-flight read can't overwrite a newer one.
  const sourceSessionRef = useRef(0);

  const resetFromBaseline = useCallback(() => {
    sourceSessionRef.current += 1;
    const baselineView = chooseStartingRepositoryView(
      sessionView,
      activeViewRules,
      outOfViewPaths
    );
    baselineViewRef.current = baselineView;

    const {
      selections: nextSelections,
      customRules: nextCustomRules,
      unsafeLine,
    } = resolveTextSource(baselineView.rules.join("\n"));
    // Compared as the editor will hold them, not as stored: a view file's
    // comments, blank lines and spacing would otherwise count as an edit the
    // moment the dialog opens.
    const baselineRules = nextCustomRules ?? selectionsToRules(nextSelections);
    baselineRulesRef.current = baselineRules;
    baselineSelectionsRef.current = nextCustomRules ? null : nextSelections;
    setSelections(nextSelections);
    setCustomRules(nextCustomRules);
    setUnsafeRuleLine(unsafeLine);
    setTextValue(baselineView.rules.join("\n"));
    setSelectedSourceValue(
      baselineView.kind === "named" && baselineView.name
        ? `${NAMED_PREFIX}${baselineView.name}`
        : baselineRules.length === 0
          ? EVERYTHING_VALUE
          : NO_SOURCE_VALUE
    );
    setResetToken((prev) => prev + 1);
    setLocalChanges(null);
    setLocalChangesUnchecked(false);
    setDryRunSummary(null);
    setCheckError(null);
    setApplyError(null);
    setLoadSourceError(null);
    setIsResumedApply(false);
  }, [sessionView, activeViewRules, outOfViewPaths]);

  useEffect(() => {
    if (!isOpen) return;
    resetFromBaseline();
    // Only re-seed when the dialog (re)opens — not on every outOfViewPaths or
    // sessionView tick while it's sitting open, which would stomp the user's
    // in-progress edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !repositoryPath || !repositoryId || !revision) return;
    setNamedFilesError(false);
    dispatch(
      loreRepositoryViewListFiles({
        repositoryPath,
        repository: repositoryId,
        revision,
        remoteUrl,
      })
    )
      .unwrap()
      .then(setNamedFiles)
      .catch((error: unknown) => {
        console.error("Failed to list named views:", error);
        setNamedFiles([]);
        setNamedFilesError(true);
      });
  }, [isOpen, repositoryPath, repositoryId, revision, remoteUrl, dispatch]);

  const currentRules = useMemo(
    () => customRules ?? selectionsToRules(selections),
    [customRules, selections]
  );
  const hasChanges = !rulesEqual(currentRules, baselineRulesRef.current);
  // Extracted so the checks effect's deps array is a plain variable, not
  // an inline expression eslint-plugin-react-hooks can't statically verify.
  const currentRulesKey = currentRules.join("\n");

  // Bumped on every rules change so a check resolving after a newer one
  // started (debounce delay, or overlap) can tell it's stale and skip
  // applying its result over a fresher one.
  const checkGenerationRef = useRef(0);
  // The calls of a check a newer one replaces are aborted, not left to run.
  const inFlightChecksRef = useRef<{ abort: () => void } | null>(null);

  // Core of the pre-apply checks, extracted so handleApply can also run it
  // immediately and undebounced, right before Apply fires — the debounced
  // wrapper only reruns on a rules change, so its result can be stale by
  // however long the user takes to actually click Apply afterward.
  const runCheckOnce = useCallback(
    async (
      rules: string[],
      candidateSelections: ViewFilterSelections,
      // Free-text rules may use pathspec syntax (globs, name-only
      // re-includes) getDroppedFolders/isPathIncluded can't resolve as
      // literal folder paths — could miss untracked changes a glob
      // actually drops. Scan everything, unfiltered.
      isUnrepresentable: boolean
    ): Promise<
      | { status: "ok"; blockingChanges: RepositoryViewLocalChange[] }
      | { status: "error"; message: string }
      // A newer generation started before this call finished — the
      // caller must treat the verdict as inconclusive, not "clean".
      | { status: "stale" }
    > => {
      if (!repositoryPath || !repositoryId || !revision) {
        return { status: "ok", blockingChanges: [] };
      }
      const generation = checkGenerationRef.current;
      const { droppedFolders: parsedDroppedFolders, scanEverything } =
        getDroppedFolders(rules);
      // A folder already dropped by the *baseline* view was never
      // materialized on disk — scanning it by path errors "invalid
      // path", disabling Apply for any edit keeping that exclusion.
      const baselineSelections = baselineSelectionsRef.current;
      const isAlreadyOutOfView = (folder: string) =>
        isOutOfViewOnDisk(folder) ||
        (baselineSelections !== null &&
          !isPathIncluded(baselineSelections, folder));
      const droppedFolders = isUnrepresentable
        ? []
        : parsedDroppedFolders.filter((folder) => !isAlreadyOutOfView(folder));
      inFlightChecksRef.current?.abort();
      setChangesFound(0);
      const localChangesCheck = dispatch(
        loreRepositoryViewCheckLocalChanges({
          repositoryPath,
          repositoryId,
          droppedFolders,
          scanEverything: isUnrepresentable || scanEverything,
        })
      );
      const dryRun = dispatch(
        loreRepositoryViewDryRun({
          repositoryPath,
          revision,
          viewRules: rules,
          // revisionSync (called directly, not via loreRevisionSync)
          // acquires the remote resolving the target — dials the
          // lores://localhost placeholder and hangs otherwise (redux.md).
          offline: isLocalOnly,
          onChangesFound: (count) => {
            if (generation === checkGenerationRef.current) {
              setChangesFound(count);
            }
          },
        })
      );
      const inFlightChecks = {
        abort: () => {
          localChangesCheck.abort();
          dryRun.abort();
        },
      };
      inFlightChecksRef.current = inFlightChecks;
      try {
        const [{ changes, tooLargeToCheck }, summary] = await Promise.all([
          localChangesCheck.unwrap(),
          dryRun.unwrap(),
        ]);
        if (generation !== checkGenerationRef.current) {
          return { status: "stale" };
        }
        // A scanEverything ("**") scan reports changes in folders the
        // candidate view re-includes too, which must not block Apply.
        // Skipped for unrepresentable rules —
        // no selections map to resolve against, so every change blocks.
        const blockingChanges = isUnrepresentable
          ? changes
          : changes.filter(
              (change) => !isPathIncluded(candidateSelections, change.path)
            );
        setLocalChanges(blockingChanges);
        setLocalChangesUnchecked(tooLargeToCheck);
        setDryRunSummary(summary);
        return { status: "ok", blockingChanges };
      } catch (error) {
        // An aborted scan was replaced by a newer check, which owns the verdict.
        if (
          generation !== checkGenerationRef.current ||
          isCancellation(error)
        ) {
          return { status: "stale" };
        }
        const message = getErrorMessage(error) ?? String(error);
        setDryRunSummary(null);
        setCheckError(message);
        return { status: "error", message };
      } finally {
        inFlightChecks.abort();
        if (inFlightChecksRef.current === inFlightChecks) {
          inFlightChecksRef.current = null;
        }
        if (generation === checkGenerationRef.current) setIsChecking(false);
      }
    },
    [
      repositoryPath,
      repositoryId,
      revision,
      isLocalOnly,
      isOutOfViewOnDisk,
      dispatch,
    ]
  );

  // Debounced so the checks don't re-fire on every keystroke/tick toggle —
  // only after the candidate view settles for a moment. handleApply calls
  // runCheckOnce directly, bypassing this debounce, for its own immediate
  // re-check right before Apply.
  const runChecks = useMemo(
    () => debounce({ delay: CHECK_DEBOUNCE_MS }, runCheckOnce),
    [runCheckOnce]
  );

  // Cancels the debounce instance being discarded on deps change or before
  // unmount — otherwise a pending timer fires after the fact, dispatching
  // stale lore invokes and racing a newer check's result.
  useEffect(() => {
    return () => {
      runChecks.cancel();
    };
  }, [runChecks]);

  // A genuine unmount (route/navigation teardown, not just isOpen
  // flipping false) has no other cleanup that touches the generation —
  // cancelling the debounce above only stops a not-yet-fired timer, and
  // handleApply's own immediate check bypasses that debounce entirely.
  // useLayoutEffect, not useEffect: a passive cleanup runs after the
  // unmount commit, leaving the same commit-to-cleanup window an in-flight
  // check could resolve clean in and still dispatch Apply (same reasoning
  // as the close invalidation below).
  useLayoutEffect(() => {
    return () => {
      checkGenerationRef.current += 1;
      inFlightChecksRef.current?.abort();
    };
  }, []);

  // Synchronous with the close/ownership-loss commit, not deferred like a
  // passive effect: a plain useEffect's bump can
  // still be beaten by an in-flight check's promise resolving in the
  // window between React committing isOpen=false and that passive effect
  // actually running. useLayoutEffect runs within the same commit,
  // closing that window. isOpen already folds in ownership loss (it's
  // useSingleRepositoryViewModalInstance's own return value).
  useLayoutEffect(() => {
    if (!isOpen) {
      checkGenerationRef.current += 1;
      inFlightChecksRef.current?.abort();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    // Bumped and cleared synchronously, not left for the debounced check —
    // otherwise canApply reads the previous (or no) results as "clean" for
    // the whole debounce window, letting Apply through unchecked rules.
    checkGenerationRef.current += 1;
    // A prior error (and Retry label) described the request that failed,
    // not whatever's edited next.
    setApplyError(null);
    setChangesFound(0);
    if (!hasChanges) {
      inFlightChecksRef.current?.abort();
      setIsChecking(false);
      setLocalChanges(null);
      setLocalChangesUnchecked(false);
      setDryRunSummary(null);
      setCheckError(null);
      return;
    }
    setIsChecking(true);
    setLocalChanges(null);
    setLocalChangesUnchecked(false);
    setDryRunSummary(null);
    setCheckError(null);
    void runChecks(currentRules, selections, customRules !== null);
    // currentRulesKey stands in for currentRules (new array identity every
    // render) and customRules !== null (selections covers it): serialized
    // rules is what rulesEqual itself compares, and a repr/unrepr flip
    // changes it too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, hasChanges, currentRulesKey, selections, runChecks]);

  const handleTreeSelectionChange = useCallback(
    (next: ViewFilterSelections) => {
      setSelections(next);
      setCustomRules(null);
      setTextValue(serializeViewFilterSelections(next));
      setSelectedSourceValue(
        Object.keys(next).length === 0 ? EVERYTHING_VALUE : NO_SOURCE_VALUE
      );
    },
    []
  );

  // currentRules (and so the applyError-clearing effect) doesn't commit a
  // text edit until blur — clear here too, so a failed Retry doesn't
  // outlive a free-text edit still in progress.
  const handleTextChange = useCallback((value: string) => {
    setTextValue(value);
    setApplyError(null);
  }, []);

  const handleTextBlur = useCallback(() => {
    const {
      selections: nextSelections,
      customRules: nextCustomRules,
      unsafeLine,
    } = resolveTextSource(textValue);
    setSelections(nextSelections);
    setCustomRules(nextCustomRules);
    setUnsafeRuleLine(unsafeLine);
    setSelectedSourceValue(
      !nextCustomRules && Object.keys(nextSelections).length === 0
        ? EVERYTHING_VALUE
        : NO_SOURCE_VALUE
    );
    setResetToken((prev) => prev + 1);
  }, [textValue]);

  const applySourceContent = useCallback((content: string) => {
    const {
      selections: nextSelections,
      customRules: nextCustomRules,
      unsafeLine,
    } = resolveTextSource(content);
    setSelections(nextSelections);
    setCustomRules(nextCustomRules);
    setUnsafeRuleLine(unsafeLine);
    setTextValue(content);
    setResetToken((prev) => prev + 1);
  }, []);

  const handleSelectChange = useCallback(
    async (value: string) => {
      setLoadSourceError(null);

      if (value === EVERYTHING_VALUE) {
        setSelectedSourceValue(value);
        applySourceContent("");
        return;
      }

      if (
        value.startsWith(NAMED_PREFIX) &&
        repositoryPath &&
        repositoryId &&
        revision
      ) {
        const fileName = value.slice(NAMED_PREFIX.length);
        // Bump, don't just read, so a superseded request still loading
        // can't overwrite this one.
        sourceSessionRef.current += 1;
        const session = sourceSessionRef.current;
        setIsLoadingSource(true);
        try {
          const content = await dispatch(
            loreRepositoryViewReadNamedFile({
              repositoryPath,
              repository: repositoryId,
              revision,
              remoteUrl,
              fileName,
            })
          ).unwrap();
          if (session !== sourceSessionRef.current) return;
          setSelectedSourceValue(value);
          applySourceContent(content);
        } catch (error) {
          if (session !== sourceSessionRef.current) return;
          // Lore's message can be a raw native trace: log it, don't show it.
          console.error(`Failed to read named view "${fileName}":`, error);
          setLoadSourceError(
            t("repositoryView.right.namedFileError", { fileName })
          );
        } finally {
          if (session === sourceSessionRef.current) setIsLoadingSource(false);
        }
      }
    },
    [
      applySourceContent,
      dispatch,
      remoteUrl,
      repositoryId,
      repositoryPath,
      revision,
      t,
    ]
  );

  // Runs after resetFromBaseline above, so the requested file wins over the
  // seeded baseline. Loads it like picking it from the dropdown would —
  // Apply view is still required.
  //
  // Tracks the last requestedViewFile read, so a request made before the
  // repo is ready still loads once it is, without reloading later edits.
  const prefilledViewFileRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isOpen || !requestedViewFile) {
      prefilledViewFileRef.current = null;
      return;
    }
    if (!repositoryPath || !repositoryId || !revision) return;
    if (prefilledViewFileRef.current === requestedViewFile) return;
    prefilledViewFileRef.current = requestedViewFile;
    void handleSelectChange(`${NAMED_PREFIX}${requestedViewFile}`);
    // handleSelectChange's identity churns too often to be a dep here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, requestedViewFile, repositoryPath, repositoryId, revision]);

  // Runs after resetFromBaseline, like the requestedViewFile effect
  // (ref 25924): baseline stays last-known-good, candidate becomes the
  // interrupted view, so Apply re-enables against a real difference. Ref
  // compares by identity so this fires once per recovered entry; clearing
  // immediately (not just after a future Apply) makes it a one-time offer.
  const resumedApplyRef = useRef<typeof pendingApply>(null);
  useEffect(() => {
    if (!isOpen || !pendingApply) {
      resumedApplyRef.current = null;
      return;
    }
    if (resumedApplyRef.current === pendingApply) return;
    resumedApplyRef.current = pendingApply;
    applySourceContent(pendingApply.view.rules.join("\n"));
    setSelectedSourceValue(
      pendingApply.view.kind === "named" && pendingApply.view.name
        ? `${NAMED_PREFIX}${pendingApply.view.name}`
        : pendingApply.view.rules.length === 0
          ? EVERYTHING_VALUE
          : NO_SOURCE_VALUE
    );
    setIsResumedApply(true);
    dispatch(clearPendingViewApply());
    // applySourceContent's identity churns too often to be a dep here, same
    // rationale as handleSelectChange above; dispatch is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, pendingApply]);

  // "Load file...", a sibling button to the dropdown, not one of its
  // options — matches the clone dialog's dropdown + separate button layout.
  const handleLoadFileClick = useCallback(async () => {
    setLoadSourceError(null);
    // Same bump-per-load guard as handleSelectChange.
    sourceSessionRef.current += 1;
    const session = sourceSessionRef.current;
    setIsLoadingSource(true);
    try {
      const result = await window.api.openViewFile();
      if (session !== sourceSessionRef.current) return;
      if (result.canceled) return;
      if (result.error || result.content === null) {
        setLoadSourceError(
          t("repositoryView.right.loadFileError", {
            message: result.error ?? "Unknown error",
          })
        );
        return;
      }
      setSelectedSourceValue(NO_SOURCE_VALUE);
      applySourceContent(result.content);
    } finally {
      if (session === sourceSessionRef.current) setIsLoadingSource(false);
    }
  }, [applySourceContent, t]);

  const handleClose = useCallback(() => {
    if (isApplying) return;
    // Don't wait for the unmount-cleanup effect to cancel a pending check —
    // the dialog stays mounted (isOpen just flips false), so a stale timer
    // would otherwise still fire and dispatch into a closed dialog.
    runChecks.cancel();
    sourceSessionRef.current += 1;
    onClose();
  }, [isApplying, onClose, runChecks]);

  // The real apply's failure message: a transient connection drop gets a
  // dedicated retry message, everything else (including a local-
  // modification refusal that slipped past the pre-checks) falls through
  // to Lore's raw text.
  const buildApplyError = useCallback(
    (message: string): ApplyErrorState =>
      isTransientConnectionError(message)
        ? {
            kind: "connectionLost",
            message: t("repositoryView.footer.applyConnectionLost", {
              message,
            }),
          }
        : { kind: "generic", message },
    [t]
  );

  const handleApply = useCallback(async () => {
    if (!repositoryPath || !repositoryId) return;
    setIsApplying(true);
    setApplyError(null);

    // Re-validates right before Apply actually fires, not just whenever
    // the candidate rules last settled — see runCheckOnce's comment.
    // Bumping the generation here also invalidates any older debounced
    // check still in flight, the same way the rules-changed effect does.
    checkGenerationRef.current += 1;
    const outcome = await runCheckOnce(
      currentRules,
      selections,
      customRules !== null
    );
    if (outcome.status === "stale") {
      // A newer generation started before this check finished — a rules/
      // revision change, or the dialog closing — so its verdict, clean or
      // not, is irrelevant now. Abort rather than act on a result that's
      // already been superseded; whatever caused the newer generation
      // handles its own outcome (a newer check's result, or a closed
      // dialog with nothing left to update).
      setIsApplying(false);
      return;
    }
    if (outcome.status === "error") {
      // runCheckOnce already set checkError, same as a debounced failure.
      // No applyError: the real apply never ran.
      setIsApplying(false);
      return;
    }
    if (outcome.blockingChanges.length > 0) {
      // runCheckOnce already refreshed localChanges/dryRunSummary for the
      // footer's existing warning — canApply recomputes to false on the
      // next render, same as if the debounced check alone had caught this.
      setIsApplying(false);
      return;
    }

    const name = selectedSourceValue.startsWith(NAMED_PREFIX)
      ? selectedSourceValue.slice(NAMED_PREFIX.length)
      : null;
    const view: RepositoryView = {
      kind: customRules
        ? "custom"
        : name
          ? "named"
          : currentRules.length === 0
            ? "whole"
            : "custom",
      name,
      rules: currentRules,
    };
    try {
      await dispatch(
        applyRepositoryView({ repositoryPath, repositoryId, view })
      ).unwrap();
      onClose();
    } catch (error) {
      setApplyError(buildApplyError(getErrorMessage(error) ?? String(error)));
    } finally {
      setIsApplying(false);
    }
  }, [
    buildApplyError,
    customRules,
    currentRules,
    dispatch,
    onClose,
    repositoryId,
    repositoryPath,
    runCheckOnce,
    selections,
    selectedSourceValue,
  ]);

  const sourceOptions = useMemo(
    () => [
      { value: EVERYTHING_VALUE, label: t("repositoryView.right.everything") },
      ...namedFiles.map((name) => ({
        value: `${NAMED_PREFIX}${name}`,
        label: name,
      })),
      // Only listed while selected: a real option would look pickable, but
      // nothing maps back to NO_SOURCE_VALUE on selection.
      ...(selectedSourceValue === NO_SOURCE_VALUE
        ? [
            {
              value: NO_SOURCE_VALUE,
              label: t("repositoryView.right.custom"),
              disabled: true,
            },
          ]
        : []),
    ],
    [namedFiles, selectedSourceValue, t]
  );

  const hasBlockingLocalChanges = (localChanges?.length ?? 0) > 0;
  const canApply =
    hasChanges &&
    !isChecking &&
    !checkError &&
    !hasBlockingLocalChanges &&
    !isApplying &&
    // A named view still loading hasn't updated currentRules/selections yet
    // — Apply would persist the previous source's rules under the new
    // file's name.
    !isLoadingSource &&
    // Same reason the tree disables a pattern-character folder name:
    // Lore's handling here is unverified, and Apply could silently do
    // nothing.
    !unsafeRuleLine;

  const footerContent = useMemo(() => {
    if (!hasChanges) {
      return (
        <Text variant="paragraphSM">
          {t("repositoryView.footer.noChanges")}
        </Text>
      );
    }
    if (isChecking) {
      return (
        <div css={footerContentStyle}>
          <ProgressIndicator aria-label={t("repositoryView.footer.checking")} />
          <Text variant="paragraphSM">
            {changesFound > 0
              ? t("repositoryView.footer.checkingFound", {
                  count: changesFound,
                })
              : t("repositoryView.footer.checking")}
          </Text>
        </div>
      );
    }
    if (checkError) {
      return (
        <Text variant="paragraphSM" color="critical" css={errorTextStyle}>
          {checkError}
        </Text>
      );
    }
    if (hasBlockingLocalChanges) {
      return (
        <div css={footerContentStyle}>
          <Text variant="uiSMBold" color="critical">
            {t("repositoryView.footer.localChangesTitle")}
          </Text>
          <ul css={localChangesListStyle}>
            {(localChanges ?? []).map((change) => (
              <li key={change.path}>
                <Text variant="paragraphSM" css={errorTextStyle}>
                  {change.path}
                </Text>
              </li>
            ))}
          </ul>
        </div>
      );
    }
    if (dryRunSummary) {
      const addsLabel =
        dryRunSummary.addFileCount === 0
          ? t("repositoryView.footer.addsNoFiles")
          : t("repositoryView.footer.addsFiles", {
              count: dryRunSummary.addFileCount,
              size: formatFileSize(dryRunSummary.addByteCount),
            });
      const removesLabel =
        dryRunSummary.removeFileCount === 0
          ? t("repositoryView.footer.removesNoFiles")
          : t("repositoryView.footer.removesFiles", {
              count: dryRunSummary.removeFileCount,
            });
      const dryRunRow = (
        <div css={dryRunRowStyle}>
          <Tag size="sm" color="green" label={addsLabel} />
          <Tag size="sm" color="yellow" label={removesLabel} />
          <Text variant="paragraphSM" color="secondary">
            {t("repositoryView.footer.dryRunNote")}
          </Text>
        </div>
      );
      if (!localChangesUnchecked) return dryRunRow;
      return (
        <div css={footerContentStyle}>
          {dryRunRow}
          <Text variant="paragraphSM" color="critical">
            {t("repositoryView.footer.localChangesTooLarge")}
          </Text>
        </div>
      );
    }
    return null;
  }, [
    checkError,
    dryRunSummary,
    hasBlockingLocalChanges,
    hasChanges,
    isChecking,
    changesFound,
    localChanges,
    localChangesUnchecked,
    t,
  ]);

  // selections is already EMPTY_SELECTIONS whenever customRules is set
  // (resolveTextSource's unrepresentable branch returns both together), so
  // the tree always has a sane value to seed from in either case.
  const treeInitialSelections = selections;

  // Reads the frozen baseline, not the in-progress edit, so this line
  // doesn't change as the user ticks folders — only on reopen after Apply.
  const baselineView = baselineViewRef.current;
  const subtitleText =
    baselineView.kind === "named" && baselineView.name
      ? t("repositoryView.subtitle.named", { name: baselineView.name })
      : baselineView.kind === "whole"
        ? t("repositoryView.subtitle.whole")
        : t("repositoryView.subtitle.custom");

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label={t("repositoryView.modal.ariaLabel")}
        isOpen={isOpen}
        width={800}
        onOpenChange={handleClose}
        isDismissable={!hasChanges}
      >
        <ModalHeader
          eyebrow={t("repositoryView.modal.eyebrow")}
          title={repositoryName}
          closeLabel="close-repository-view-modal"
          close={handleClose}
        />
        <ModalContent>
          <div css={contentWrapperStyle}>
            {requestedByPluginId && (
              <div css={pluginRequestBannerStyle}>
                {/* Not warning/critical — requesting a view is harmless on
                its own, only Apply changes anything. */}
                <AlertInline
                  status="informational"
                  emphasis="low"
                  message={t("repositoryView.pluginRequest.banner", {
                    pluginId: requestedByPluginId,
                    viewFile: requestedViewFile,
                  })}
                />
              </div>
            )}
            {isResumedApply && (
              <div css={resumedApplyBannerStyle}>
                {/* Informational, same reasoning as the plugin-request
                banner above: nothing has changed yet, Apply still required. */}
                <AlertInline
                  status="informational"
                  emphasis="low"
                  message={t("repositoryView.resumedApply.banner")}
                />
              </div>
            )}
            <Text variant="paragraphSM" color="secondary" css={subtitleStyle}>
              {subtitleText}
            </Text>
            <div css={bodyStyle}>
              <div css={treePaneStyle}>
                {customRules && (
                  <Text variant="paragraphSM" color="secondary">
                    {t("repositoryView.left.customNotice", {
                      count: customRules.length,
                    })}
                  </Text>
                )}
                {repositoryPath && repositoryId && revision && (
                  <ViewFilterTree
                    source={{ kind: "local", repositoryPath }}
                    repository={repositoryId}
                    revision={revision}
                    initialSelections={treeInitialSelections}
                    readOnly={Boolean(customRules) || isApplying}
                    resetToken={resetToken}
                    onSelectionChange={handleTreeSelectionChange}
                  />
                )}
              </div>
              <div css={paneStyle}>
                <div css={sourceRowStyle}>
                  <Select
                    css={sourceSelectStyle}
                    size="sm"
                    label={t("repositoryView.right.title")}
                    placeholder={t("repositoryView.right.placeholder")}
                    options={sourceOptions}
                    // `?? null`, never undefined — EDS's Select freezes
                    // uncontrolled on remount if this is undefined then.
                    value={
                      sourceOptions.find(
                        (o) => o.value === selectedSourceValue
                      ) ?? null
                    }
                    onChange={(opt) =>
                      void handleSelectChange(String(opt.value))
                    }
                    disabled={isLoadingSource || isApplying}
                  />
                  <Button
                    variant="solid"
                    size="md"
                    onClick={() => void handleLoadFileClick()}
                    disabled={isLoadingSource || isApplying}
                  >
                    {t("repositoryView.right.loadFile")}
                  </Button>
                </div>
                {isLoadingSource && (
                  <ProgressIndicator
                    aria-label={t("repositoryView.right.loadFile")}
                  />
                )}
                {loadSourceError && (
                  <Text
                    variant="paragraphSM"
                    color="critical"
                    css={errorTextStyle}
                  >
                    {loadSourceError}
                  </Text>
                )}
                {namedFilesError && (
                  <Text
                    variant="paragraphSM"
                    color="critical"
                    css={errorTextStyle}
                  >
                    {t("repositoryView.right.namedFilesError")}
                  </Text>
                )}
                <Text
                  variant="paragraphXS"
                  color="secondary"
                  css={helperTextStyle}
                >
                  {t("repositoryView.right.helperText")}
                </Text>
                <Text
                  variant="eyebrowSM"
                  css={textLabelStyle}
                  color="secondary"
                >
                  {t("repositoryView.right.textLabel")}
                </Text>
                <TextField
                  multiline
                  css={textAreaStyle}
                  value={textValue}
                  onChange={handleTextChange}
                  disabled={isApplying}
                  inputProps={{
                    onBlur: handleTextBlur,
                    "aria-label": t("repositoryView.right.textLabel"),
                  }}
                />
                {unsafeRuleLine && (
                  <Text
                    variant="paragraphSM"
                    color="critical"
                    css={errorTextStyle}
                  >
                    {t("repositoryView.right.unsafePattern", {
                      line: unsafeRuleLine,
                    })}
                  </Text>
                )}
              </div>
            </div>
          </div>
        </ModalContent>
        <div css={customFooterStyle}>
          <div css={[footerContentStyle, footerStatusStyle]}>
            {footerContent}
            {applyError && (
              <Text variant="paragraphSM" color="critical" css={errorTextStyle}>
                {applyError.message}
              </Text>
            )}
          </div>
          <div css={footerButtonsStyle}>
            <Button variant="solid" onClick={handleClose} disabled={isApplying}>
              {t("cancel")}
            </Button>
            <Button
              variant="cta"
              size="md"
              onClick={() => void handleApply()}
              disabled={!canApply}
            >
              {applyError?.kind === "connectionLost"
                ? t("repositoryView.footer.retry")
                : t("repositoryView.footer.apply")}
            </Button>
          </div>
        </div>
      </Modal>
    </EDSProvider>
  );
};
