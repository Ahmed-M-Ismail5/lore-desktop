// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import Editor, { type OnMount } from "@monaco-editor/react";
import { conflictFileSaveFailedAlert } from "@renderer/state/conflictFileSaveFailedAlert";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  enqueueFileWrite,
  setEditorDirty,
  markWriteUnsaved,
  getConflictWriteSession,
  getFileWriteRevision,
  getFileSupersedeRevision,
  hasUnsavedWrite,
  isEditorDirty,
} from "@renderer/state/middlewares/conflictFileWriteQueue";
import { setPendingSave } from "@renderer/state/pendingSaveRegistry";
import { lastLoadedRepositorySelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { memo, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { applyBlockResolutionEdits } from "./applyBlockResolutionEdits";
import { blockLinesToEditText } from "./blockLinesToEditText";
import {
  buildBlockDecorations,
  createUnchangedCache,
} from "./conflictDecorations";
import { createTrackedRanges } from "./conflictTrackedRanges";
import { applyViewZones } from "./conflictViewZones";
import { containerStyle } from "./containerStyle";
import { disableModelBracketColors } from "./disableModelBracketColors";
import { findPlaceholderLineNumbers } from "./findPlaceholderLineNumbers";
import {
  HLJS_SEMANTIC_TOKENS_LEGEND,
  createHljsSemanticTokensBuilder,
} from "./hljsSemanticTokens";
import {
  EDITOR_OPTIONS,
  SAVE_DEBOUNCE_MS,
  getLanguageFromPath,
} from "./monacoEditorConfig";
import {
  CONFLICT_RESULT_THEME,
  decorationClassNames,
  getConflictResultTheme,
} from "./monacoTheme";
import { needsCrlf } from "./needsCrlf";
import { handleContentChange } from "./onContentChange";

import type { BlockLineData } from "./conflictDecorations";
import type { ResultBlockRange } from "@renderer/utils/buildMergedResult";
import type { BlockResolutions, ConflictBlock } from "@shared/conflicts";
import type * as monaco from "monaco-editor";

export interface ConflictResultMonacoEditorProps {
  filePath: string;
  content: string;
  resultBlockRanges: ResultBlockRange[];
  conflictBlocks: ConflictBlock[];
  blockResolutions: BlockResolutions | null;
  manuallyEditedBlocks: Record<number, true>;
  // Blocks currently showing a placeholder line that must not be saved.
  placeholderBlocks: Record<number, true>;
  nonConflictInsertLines: number[];
  nonConflictDeletedLines: number[];
  onBlockManuallyEdited: (blockIndex: number) => void;
  onContentEdited: () => void;
  onBlockResetToBase?: (blockIndex: number) => void;
  onContentSaved?: (
    content: string,
    blockRanges: ResultBlockRange[],
    size: number,
    isLatest: boolean,
    saved: { repositoryId: string; filePath: string }
  ) => void;
  onScroll: (scrollTop: number, scrollLeft: number) => void;
  externalScrollTop?: number;
  externalScrollLeft?: number;
  // Bumped by the store when `setConflictOriginalContent` fires.
  // Used to distinguish genuine external reloads from resolution-
  // only selector recomputations.
  conflictContentRevision?: number;
}

export const ConflictResultMonacoEditor = memo(
  ({
    filePath,
    content,
    resultBlockRanges,
    conflictBlocks,
    blockResolutions,
    manuallyEditedBlocks,
    placeholderBlocks,
    nonConflictInsertLines,
    nonConflictDeletedLines,
    onBlockManuallyEdited,
    onContentEdited,
    onContentSaved,
    onBlockResetToBase,
    onScroll,
    externalScrollTop,
    externalScrollLeft,
    conflictContentRevision = 0,
  }: ConflictResultMonacoEditorProps) => {
    const { t } = useTranslation();
    const dispatch = useAppDispatch();

    const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
    const monacoRef = useRef<typeof monaco | null>(null);
    const disposablesRef = useRef<monaco.IDisposable[]>([]);
    const decorationIdsRef = useRef<string[]>([]);
    const viewZoneIdsRef = useRef<string[]>([]);
    const isProgrammaticEditRef = useRef(false);
    // Current line numbers of deleted lines (updated after tracked-range
    // creation and after each non-programmatic edit).
    const deletedLineNumbersRef = useRef<Set<number>>(new Set());
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const scheduledRevisionRef = useRef<number | undefined>(undefined);
    const scheduledPathRef = useRef<string | undefined>(undefined);
    const scheduledSupersedeRef = useRef<number | undefined>(undefined);
    const unchangedCacheRef = useRef(createUnchangedCache());
    const trackedRangesRef = useRef<{ blockIndex: number; rangeId: string }[]>(
      []
    );
    const nonConflictInsertIdsRef = useRef<string[]>([]);
    const nonConflictDeletedIdsRef = useRef<string[]>([]);
    // Original content for each tracked deleted line (keyed by decoration id)
    const deletedLineContentRef = useRef<Record<string, string>>({});
    // Maps each insert decoration ID to its current line number so we can
    // detect when a line is fully removed (vs. shifted by edits elsewhere).
    const insertIdToLineRef = useRef<Record<string, number>>({});
    const prevBlockResolutionsRef = useRef<BlockResolutions | null>(null);
    const filePathRef = useRef(filePath);
    const buildHljsSemanticTokensRef = useRef(
      createHljsSemanticTokensBuilder()
    );
    const isScrollingFromExternal = useRef(false);

    const conflictBlocksRef = useRef(conflictBlocks);
    conflictBlocksRef.current = conflictBlocks;
    const blockResolutionsRef = useRef(blockResolutions);
    blockResolutionsRef.current = blockResolutions;
    const manuallyEditedBlocksRef = useRef(manuallyEditedBlocks);
    manuallyEditedBlocksRef.current = manuallyEditedBlocks;
    const placeholderBlocksRef = useRef(placeholderBlocks);
    placeholderBlocksRef.current = placeholderBlocks;
    const onBlockManuallyEditedRef = useRef(onBlockManuallyEdited);
    onBlockManuallyEditedRef.current = onBlockManuallyEdited;
    const loadedRepository = useAppSelector(lastLoadedRepositorySelector);
    const repositoryRef = useRef({ repositoryId: "", repositoryPath: "" });
    repositoryRef.current = {
      repositoryId: loadedRepository?.id ?? "",
      repositoryPath: loadedRepository?.repositoryPath ?? "",
    };
    const onContentEditedRef = useRef(onContentEdited);
    onContentEditedRef.current = onContentEdited;
    const sessionRef = useRef<{ repositoryId: string; session: number } | null>(
      null
    );
    if (
      sessionRef.current?.repositoryId !== repositoryRef.current.repositoryId
    ) {
      sessionRef.current = {
        repositoryId: repositoryRef.current.repositoryId,
        session: getConflictWriteSession(repositoryRef.current.repositoryId),
      };
    }

    const onContentSavedRef = useRef(onContentSaved);
    onContentSavedRef.current = onContentSaved;
    const onBlockResetToBaseRef = useRef(onBlockResetToBase);
    onBlockResetToBaseRef.current = onBlockResetToBase;

    // Keep filePath ref current
    filePathRef.current = filePath;

    // Strip deleted lines from editor content before saving to disk.
    // The editor content includes deleted lines for display purposes,
    // but they must not be persisted.
    const getContentForSave = useCallback(
      (
        editor: monaco.editor.IStandaloneCodeEditor,
        extraDropLines: number[] = []
      ): string => {
        const model = editor.getModel();
        if (
          !model ||
          (nonConflictDeletedIdsRef.current.length === 0 &&
            extraDropLines.length === 0)
        ) {
          return editor.getValue();
        }

        const deletedPositions = new Set<number>(extraDropLines);
        for (const id of nonConflictDeletedIdsRef.current) {
          const range = model.getDecorationRange(id);
          if (range) deletedPositions.add(range.startLineNumber);
        }

        if (deletedPositions.size === 0) return editor.getValue();

        const allLines = editor.getValue().split("\n");
        const filtered = allLines.filter(
          (_, i) => !deletedPositions.has(i + 1)
        );
        return filtered.join("\n");
      },
      []
    );

    const flushSave = useCallback(
      (
        editor: monaco.editor.IStandaloneCodeEditor,
        scheduledRevision?: number,
        originPath?: string
      ) => {
        const model = editor.getModel();
        const savePath = (originPath ?? filePathRef.current).replace(/^\//, "");
        if (
          scheduledRevision !== undefined &&
          scheduledSupersedeRef.current !== undefined &&
          scheduledSupersedeRef.current !==
            getFileSupersedeRevision(
              repositoryRef.current.repositoryId,
              savePath
            )
        ) {
          scheduledSupersedeRef.current = undefined;
          return;
        }
        const savedContent = getContentForSave(editor);
        // Placeholders are dropped only from the disk copy so saved block ranges
        // still match the editor copy on remount.
        const placeholderLines = model
          ? findPlaceholderLineNumbers(
              model,
              trackedRangesRef.current,
              placeholderBlocksRef.current,
              manuallyEditedBlocksRef.current
            )
          : [];
        const diskContent =
          placeholderLines.length > 0
            ? getContentForSave(editor, placeholderLines)
            : savedContent;

        // Compute block ranges in the saved content's coordinate space.
        // The Monaco tracked ranges reflect positions in the augmented content
        // (which includes non-conflict deleted lines interleaved). The saved
        // content strips those deleted lines, so we subtract the count of
        // deleted lines that appear before each block boundary.
        const adjustedBlockRanges: ResultBlockRange[] = [];
        if (model) {
          const deletedNums: number[] = [];
          for (const id of nonConflictDeletedIdsRef.current) {
            const range = model.getDecorationRange(id);
            if (range) deletedNums.push(range.startLineNumber);
          }
          deletedNums.sort((a, b) => a - b);

          for (const tr of trackedRangesRef.current) {
            const range = model.getDecorationRange(tr.rangeId);
            if (!range) continue;

            let deletedBeforeStart = 0;
            let deletedThroughEnd = 0;
            for (const ln of deletedNums) {
              if (ln < range.startLineNumber) deletedBeforeStart++;
              if (ln <= range.endLineNumber) deletedThroughEnd++;
            }

            adjustedBlockRanges.push({
              blockIndex: tr.blockIndex,
              startLine: range.startLineNumber - deletedBeforeStart,
              endLine: range.endLineNumber - deletedThroughEnd,
            });
          }
        }

        const { repositoryId, repositoryPath } = repositoryRef.current;
        const session = sessionRef.current?.session;
        // An invalidation (e.g. Unresolve) between scheduling and this flush
        // still lets the content save, but it must not finalize the file.
        const mayFinalize =
          scheduledRevision === undefined ||
          scheduledRevision === getFileWriteRevision(repositoryId, savePath);
        const supersedeAtSave = getFileSupersedeRevision(
          repositoryId,
          savePath
        );
        // Captures the request so a replay after a failed abort does not
        // depend on the live editor, which may show another file by then.
        const submit = (
          replayMayFinalize = true,
          renewedAccept = false
        ): Promise<void> =>
          enqueueFileWrite(
            repositoryId,
            savePath,
            () =>
              window.api.saveRepositoryFile(
                savePath,
                diskContent,
                repositoryPath
              ),
            session,
            submit
          )
            .then((saved) => {
              if (!saved) return;
              const {
                size,
                isLatest,
                wroteCurrentContent,
                acceptedWhilePending,
              } = saved;
              if (wroteCurrentContent)
                setEditorDirty(repositoryId, savePath, false);
              // A whole-file choice cleared the draft snapshot; republishing
              // this save would restore it.
              if (
                getFileSupersedeRevision(repositoryId, savePath) !==
                supersedeAtSave
              )
                return;
              onContentSavedRef.current?.(
                savedContent,
                adjustedBlockRanges,
                size,
                (isLatest &&
                  replayMayFinalize &&
                  (mayFinalize || renewedAccept)) ||
                  acceptedWhilePending,
                { repositoryId, filePath: savePath }
              );
            })
            .catch((error: unknown) => {
              console.error(error);
              dispatch(conflictFileSaveFailedAlert(savePath));
            });
        const savePromise = submit();
        setPendingSave(savePath, savePromise);
      },
      [dispatch, getContentForSave]
    );

    const saveToFile = useCallback(
      (editor: monaco.editor.IStandaloneCodeEditor) => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        const scheduledRevision = getFileWriteRevision(
          repositoryRef.current.repositoryId,
          filePathRef.current.replace(/^\//, "")
        );
        markWriteUnsaved(
          repositoryRef.current.repositoryId,
          filePathRef.current.replace(/^\//, "")
        );
        scheduledRevisionRef.current = scheduledRevision;
        scheduledSupersedeRef.current = getFileSupersedeRevision(
          repositoryRef.current.repositoryId,
          filePathRef.current.replace(/^\//, "")
        );
        const scheduledPath = filePathRef.current;
        scheduledPathRef.current = scheduledPath;
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          flushSave(editor, scheduledRevision, scheduledPath);
        }, SAVE_DEBOUNCE_MS);
      },
      [flushSave]
    );

    const applyTrackedRanges = useCallback(
      (
        editor: monaco.editor.IStandaloneCodeEditor,
        monacoInstance: typeof monaco,
        ranges: ResultBlockRange[],
        insertLines: number[],
        deletedLines: number[]
      ) => {
        const result = createTrackedRanges(
          editor,
          monacoInstance,
          ranges,
          insertLines,
          deletedLines,
          trackedRangesRef.current,
          nonConflictInsertIdsRef.current,
          nonConflictDeletedIdsRef.current
        );
        if (!result) return;
        trackedRangesRef.current = result.trackedRanges;
        nonConflictInsertIdsRef.current = result.insertIds;
        nonConflictDeletedIdsRef.current = result.deletedIds;
        deletedLineContentRef.current = result.deletedContent;
        deletedLineNumbersRef.current = new Set(deletedLines);
        const idToLine: Record<string, number> = {};
        for (let i = 0; i < result.insertIds.length; i++) {
          idToLine[result.insertIds[i]] = insertLines[i];
        }
        insertIdToLineRef.current = idToLine;
      },
      []
    );

    const updateDecorations = useCallback(
      (
        editor: monaco.editor.IStandaloneCodeEditor,
        resolutions: BlockResolutions | null,
        manualEdits: Record<number, true>
      ) => {
        const model = editor.getModel();
        if (!model) return;

        // Rebuild decorations from current tracked ranges
        const currentRanges = trackedRangesRef.current.map((tr) => {
          const range = model.getDecorationRange(tr.rangeId);
          return {
            blockIndex: tr.blockIndex,
            startLine: range?.startLineNumber ?? 1,
            endLine: range?.endLineNumber ?? 1,
          };
        });

        const blockRanges: ResultBlockRange[] = currentRanges.map((r) => ({
          blockIndex: r.blockIndex,
          startLine: r.startLine,
          endLine: r.endLine,
        }));

        const blockByIndex: Record<number, ConflictBlock> = {};
        for (const b of conflictBlocksRef.current)
          blockByIndex[b.blockIndex] = b;

        const blockLineData: BlockLineData[] = currentRanges.map((r) => {
          const block = blockByIndex[r.blockIndex];
          const currentLines: string[] = [];
          for (let ln = r.startLine; ln <= r.endLine; ln++) {
            currentLines.push(model.getLineContent(ln));
          }
          return {
            blockIndex: r.blockIndex,
            currentLines,
            baseLines: block?.baseLines ?? [],
          };
        });

        const decos = buildBlockDecorations(
          blockRanges,
          resolutions,
          manualEdits,
          blockLineData,
          unchangedCacheRef.current
        );

        // Add green decorations for non-conflict insert lines
        for (const id of nonConflictInsertIdsRef.current) {
          const range = model.getDecorationRange(id);
          if (!range) continue;
          decos.push({
            range: {
              startLineNumber: range.startLineNumber,
              startColumn: 1,
              endLineNumber: range.startLineNumber,
              endColumn: Number.MAX_SAFE_INTEGER,
            },
            options: {
              isWholeLine: true,
              className: decorationClassNames.insertLineBackground,
              marginClassName: decorationClassNames.insertLineGutter,
              // Prevent the decoration from expanding when the user types
              // inside the line (e.g. pressing Enter splits the line).
              stickiness: 1, // NeverGrowsWhenTypingAtEdges
            },
          });
        }

        // Add red decorations for non-conflict deleted lines
        for (const id of nonConflictDeletedIdsRef.current) {
          const range = model.getDecorationRange(id);
          if (!range) continue;
          decos.push({
            range: {
              startLineNumber: range.startLineNumber,
              startColumn: 1,
              endLineNumber: range.startLineNumber,
              endColumn: Number.MAX_SAFE_INTEGER,
            },
            options: {
              isWholeLine: true,
              className: decorationClassNames.deletedLineBackground,
              marginClassName: decorationClassNames.deletedLineGutter,
              stickiness: 1, // NeverGrowsWhenTypingAtEdges
            },
          });
        }

        decorationIdsRef.current = editor.deltaDecorations(
          decorationIdsRef.current,
          decos
        );
      },
      []
    );

    const updateViewZones = useCallback(
      (
        editor: monaco.editor.IStandaloneCodeEditor,
        resolutions: BlockResolutions | null,
        manualEdits: Record<number, true>,
        translate: (key: string) => string,
        onResetToBase?: (blockIndex: number) => void
      ) => {
        viewZoneIdsRef.current = applyViewZones(
          editor,
          trackedRangesRef.current,
          viewZoneIdsRef.current,
          resolutions,
          manualEdits,
          translate,
          onResetToBase
        );
      },
      []
    );

    const handleResetToBase = useCallback(
      (blockIndex: number) => {
        const editor = editorRef.current;
        const monacoInstance = monacoRef.current;
        if (!editor || !monacoInstance) return;

        const model = editor.getModel();
        if (!model) return;

        const tr = trackedRangesRef.current.find(
          (r) => r.blockIndex === blockIndex
        );
        if (!tr) return;

        const range = model.getDecorationRange(tr.rangeId);
        if (!range) return;

        const block = conflictBlocksRef.current.find(
          (b) => b.blockIndex === blockIndex
        );
        if (!block) return;

        isProgrammaticEditRef.current = true;
        try {
          editor.executeEdits("conflict-reset-to-base", [
            {
              range: new monacoInstance.Range(
                range.startLineNumber,
                1,
                range.endLineNumber,
                model.getLineMaxColumn(range.endLineNumber)
              ),
              text: blockLinesToEditText(block.baseLines),
            },
          ]);
        } finally {
          isProgrammaticEditRef.current = false;
        }

        saveToFile(editor);
        onBlockResetToBaseRef.current?.(blockIndex);
      },
      [saveToFile]
    );

    const handleEditorDidMount: OnMount = useCallback(
      (editor, monacoInstance) => {
        editorRef.current = editor;
        monacoRef.current = monacoInstance;

        // Define and set the theme (resolved once and cached to avoid
        // repeated getComputedStyle calls blocking the main thread)
        monacoInstance.editor.defineTheme(
          CONFLICT_RESULT_THEME,
          getConflictResultTheme()
        );
        monacoInstance.editor.setTheme(CONFLICT_RESULT_THEME);
        disposablesRef.current.push(disableModelBracketColors(editor));

        // Monaco's grammars tokenize differently from the highlight.js previews,
        // so every language is colored from highlight.js tokens instead.
        disposablesRef.current.push(
          monacoInstance.languages.registerDocumentSemanticTokensProvider("*", {
            getLegend: () => HLJS_SEMANTIC_TOKENS_LEGEND,
            provideDocumentSemanticTokens: (model) =>
              model === editor.getModel()
                ? {
                    data: buildHljsSemanticTokensRef.current(
                      filePathRef.current,
                      model.getLinesContent(),
                      nonConflictDeletedIdsRef.current.flatMap((id) => {
                        const range = model.getDecorationRange(id);
                        return range ? [range.startLineNumber] : [];
                      })
                    ),
                  }
                : null,
            releaseDocumentSemanticTokens: () => {},
          })
        );

        // Content mounted mid-save predates the pending write; reload once it lands.
        staleMountRef.current = hasUnsavedWrite(
          repositoryRef.current.repositoryId,
          filePath.replace(/^\//, "")
        );
        // Typing into the stale model would write old block text back to disk.
        if (staleMountRef.current) {
          editor.updateOptions({ readOnly: true });
        }

        // Set initial content
        const model = editor.getModel();
        if (model) {
          model.setValue(content);
          if (needsCrlf(content, conflictBlocksRef.current)) {
            model.setEOL(monacoInstance.editor.EndOfLineSequence.CRLF);
          }
        }

        // Create tracked ranges
        applyTrackedRanges(
          editor,
          monacoInstance,
          resultBlockRanges,
          nonConflictInsertLines,
          nonConflictDeletedLines
        );

        // Apply decorations and viewzones
        updateDecorations(editor, blockResolutions, manuallyEditedBlocks);
        updateViewZones(
          editor,
          blockResolutions,
          manuallyEditedBlocks,
          t,
          handleResetToBase
        );
        prevBlockResolutionsRef.current = blockResolutions;

        // Block cut / delete-line when the selection touches a deleted line.
        // Using addAction (which overrides built-in keybindings) instead of
        // onKeyDown + preventDefault, because Monaco dispatches keybinding
        // commands before the onKeyDown hook fires — so preventDefault is
        // too late to stop the command.
        const selectionTouchesDeletedLine = (
          ed: monaco.editor.ICodeEditor
        ): boolean => {
          if (deletedLineNumbersRef.current.size === 0) return false;
          const sel = ed.getSelection();
          if (!sel) return false;
          // For cut with no selection Monaco cuts the whole cursor line
          const startLine = sel.isEmpty()
            ? sel.positionLineNumber
            : sel.startLineNumber;
          const endLine = sel.isEmpty()
            ? sel.positionLineNumber
            : sel.endLineNumber;
          for (const ln of deletedLineNumbersRef.current) {
            if (startLine <= ln && endLine >= ln) return true;
          }
          return false;
        };

        disposablesRef.current.push(
          editor.addAction({
            id: "conflict.clipboardCut",
            label: "Cut",
            keybindings: [
              monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyX,
            ],
            run: (ed) => {
              if (selectionTouchesDeletedLine(ed)) return;
              ed.trigger(
                "conflict.clipboardCut",
                "editor.action.clipboardCutAction",
                null
              );
            },
          }),
          editor.addAction({
            id: "conflict.deleteLines",
            label: "Delete Lines",
            keybindings: [
              monacoInstance.KeyMod.CtrlCmd |
                monacoInstance.KeyMod.Shift |
                monacoInstance.KeyCode.KeyK,
            ],
            run: (ed) => {
              if (selectionTouchesDeletedLine(ed)) return;
              ed.trigger(
                "conflict.deleteLines",
                "editor.action.deleteLines",
                null
              );
            },
          })
        );

        // Listen for content changes
        const contentChangeRefs = {
          isProgrammaticEdit: isProgrammaticEditRef,
          nonConflictDeletedIds: nonConflictDeletedIdsRef,
          deletedLineContent: deletedLineContentRef,
          deletedLineNumbers: deletedLineNumbersRef,
          insertIdToLine: insertIdToLineRef,
          nonConflictInsertIds: nonConflictInsertIdsRef,
          trackedRanges: trackedRangesRef,
          blockResolutions: blockResolutionsRef,
          manuallyEditedBlocks: manuallyEditedBlocksRef,
        };
        const contentChangeCallbacks = {
          onBlockManuallyEdited: (blockIndex: number) =>
            onBlockManuallyEditedRef.current(blockIndex),
          onContentEdited: () => onContentEditedRef.current(),
          saveToFile,
          updateDecorations,
        };
        disposablesRef.current.push(
          editor.onDidChangeModelContent((e) => {
            handleContentChange(
              e,
              editor,
              monacoInstance,
              contentChangeRefs,
              contentChangeCallbacks
            );
          })
        );

        // Flush pending save on blur so content is persisted when focus leaves
        disposablesRef.current.push(
          editor.onDidBlurEditorText(() => {
            if (saveTimerRef.current) {
              clearTimeout(saveTimerRef.current);
              saveTimerRef.current = null;
              flushSave(
                editor,
                scheduledRevisionRef.current,
                scheduledPathRef.current
              );
            }
          })
        );

        // Listen for scroll changes
        disposablesRef.current.push(
          editor.onDidScrollChange((e) => {
            if (isScrollingFromExternal.current) return;
            onScroll(e.scrollTop, e.scrollLeft);
          })
        );
      },
      // Only depend on initial values — subsequent changes handled via effects
      // eslint-disable-next-line react-hooks/exhaustive-deps
      []
    );

    // Reset editor when the file changes OR the underlying conflict data
    // is reloaded from disk (e.g. markFileAsResolved reads fresh content).
    //
    // `content` is derived from the selector chain which uses both
    // `conflictOriginalContents` and `blockResolutions` as inputs.
    // When a block is resolved in-app, `blockResolutions` changes and
    // the selector recomputes `content` — but that should NOT trigger a
    // full setValue (it would wipe any in-app edits the user made).
    // The block-resolution effect below handles that case with targeted
    // executeEdits instead.
    //
    // `conflictContentRevision` is bumped only when
    // `setConflictOriginalContent` dispatches (external reload) — it is
    // the definitive signal that the base conflict data changed and the
    // editor must do a full reload.
    const prevFilePathRef = useRef(filePath);
    const staleMountRef = useRef(false);
    const prevRevisionRef = useRef(conflictContentRevision);
    const syncedSupersedeRef = useRef<{ path: string; revision: number }>({
      path: "",
      revision: 0,
    });
    useEffect(() => {
      const editor = editorRef.current;
      const monacoInstance = monacoRef.current;
      if (!editor || !monacoInstance) return;

      const fileChanged = prevFilePathRef.current !== filePath;
      const revisionChanged =
        prevRevisionRef.current !== conflictContentRevision;

      prevFilePathRef.current = filePath;
      prevRevisionRef.current = conflictContentRevision;

      // Only reload the model on a real file/revision change — otherwise
      // setValue would wipe in-flight user edits. Tracked ranges and
      // decorations still need to refresh below so edits outside conflict
      // blocks get the correct insert/delete highlights.
      let didReload = fileChanged || revisionChanged;

      // A whole-file choice replaced the draft: reload from its content and
      // discard the draft instead of flushing or re-saving it.
      const supersedePath = filePath.replace(/^\//, "");
      const supersedeRevision = getFileSupersedeRevision(
        repositoryRef.current.repositoryId,
        supersedePath
      );
      const synced = syncedSupersedeRef.current;
      const superseded =
        !fileChanged &&
        synced.path === supersedePath &&
        synced.revision !== supersedeRevision;
      syncedSupersedeRef.current = {
        path: supersedePath,
        revision: supersedeRevision,
      };
      if (superseded) {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        didReload = true;
        prevBlockResolutionsRef.current = blockResolutions;
      }

      // A same-file revision bump keeps the model while a write is pending or
      // in flight: it holds the newer result and setValue would restore stale text.
      if (
        didReload &&
        !fileChanged &&
        !superseded &&
        hasUnsavedWrite(
          repositoryRef.current.repositoryId,
          filePath.replace(/^\//, "")
        )
      ) {
        didReload = false;
      }

      if (fileChanged) {
        const locked = hasUnsavedWrite(
          repositoryRef.current.repositoryId,
          filePath.replace(/^\//, "")
        );
        if (locked !== staleMountRef.current) {
          staleMountRef.current = locked;
          editor.updateOptions({ readOnly: locked });
        }
      }

      if (staleMountRef.current && !didReload) {
        const key = filePath.replace(/^\//, "");
        const { repositoryId } = repositoryRef.current;
        if (!hasUnsavedWrite(repositoryId, key)) {
          staleMountRef.current = false;
          editor.updateOptions({ readOnly: false });
          if (!isEditorDirty(repositoryId, key)) {
            didReload = true;
            prevBlockResolutionsRef.current = blockResolutions;
          }
        }
      }

      if (didReload && saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        flushSave(
          editor,
          scheduledRevisionRef.current,
          scheduledPathRef.current
        );
      }

      if (didReload) {
        unchangedCacheRef.current = createUnchangedCache();
        buildHljsSemanticTokensRef.current = createHljsSemanticTokensBuilder();
        isProgrammaticEditRef.current = true;
        try {
          const model = editor.getModel();
          if (model) {
            model.setValue(content);
            if (needsCrlf(content, conflictBlocksRef.current)) {
              model.setEOL(monacoInstance.editor.EndOfLineSequence.CRLF);
            }
          }
        } finally {
          isProgrammaticEditRef.current = false;
        }

        // Rebuild tracked ranges to match the freshly-set content. Skip on a
        // resolution-only recompute: the model still holds the previous content,
        // so post-resolution resultBlockRanges would land on stale text and
        // corrupt the block-resolution effect's executeEdits.
        applyTrackedRanges(
          editor,
          monacoInstance,
          resultBlockRanges,
          nonConflictInsertLines,
          nonConflictDeletedLines
        );
      }

      updateDecorations(editor, blockResolutions, manuallyEditedBlocks);
      updateViewZones(
        editor,
        blockResolutions,
        manuallyEditedBlocks,
        t,
        handleResetToBase
      );

      if (fileChanged) {
        prevBlockResolutionsRef.current = blockResolutions;
      }
    }, [
      filePath,
      conflictContentRevision,
      content,
      resultBlockRanges,
      nonConflictInsertLines,
      nonConflictDeletedLines,
      blockResolutions,
      manuallyEditedBlocks,
      applyTrackedRanges,
      updateDecorations,
      updateViewZones,
      handleResetToBase,
      flushSave,
      t,
    ]);

    // Handle block resolution changes — apply targeted edits
    useEffect(() => {
      const editor = editorRef.current;
      const monacoInstance = monacoRef.current;
      if (!editor || !monacoInstance) return;

      // The read-only stale model rejects executeEdits; applying nothing and
      // saving it would write the old snapshot over the pending draft.
      if (staleMountRef.current && prevFilePathRef.current === filePath) return;

      const prevResolutions = prevBlockResolutionsRef.current;
      prevBlockResolutionsRef.current = blockResolutions;

      // No change (same reference) or file changed this render (handled above)
      if (prevResolutions === blockResolutions) return;
      if (prevFilePathRef.current !== filePath) return;

      const model = editor.getModel();
      if (!model) return;

      isProgrammaticEditRef.current = true;
      let didEdit = false;
      try {
        didEdit = applyBlockResolutionEdits({
          editor,
          monacoInstance,
          trackedRanges: trackedRangesRef.current,
          conflictBlocks,
          prevResolutions,
          blockResolutions,
          manuallyEditedBlocks,
        });
      } finally {
        isProgrammaticEditRef.current = false;
      }

      if (didEdit) {
        saveToFile(editor);
      }

      // Do NOT rebuild tracked ranges here: executeEdits mutated the model in
      // place and AlwaysGrowsWhenTypingAtEdges stickiness keeps each range
      // aligned. Rebuilding from resultBlockRanges reintroduces the
      // post-resolution/pre-edit mismatch.
      updateDecorations(editor, blockResolutions, manuallyEditedBlocks);
      updateViewZones(
        editor,
        blockResolutions,
        manuallyEditedBlocks,
        t,
        handleResetToBase
      );
    }, [
      blockResolutions,
      conflictBlocks,
      manuallyEditedBlocks,
      filePath,
      saveToFile,
      updateDecorations,
      updateViewZones,
      handleResetToBase,
      t,
    ]);

    // Update decorations/viewzones when manually edited blocks change
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      updateDecorations(editor, blockResolutions, manuallyEditedBlocks);
      updateViewZones(
        editor,
        blockResolutions,
        manuallyEditedBlocks,
        t,
        handleResetToBase
      );
    }, [
      manuallyEditedBlocks,
      blockResolutions,
      updateDecorations,
      updateViewZones,
      t,
      handleResetToBase,
    ]);

    // Handle external scroll sync
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      if (externalScrollTop === undefined && externalScrollLeft === undefined)
        return;

      isScrollingFromExternal.current = true;
      editor.setScrollPosition({
        scrollTop: externalScrollTop ?? 0,
        scrollLeft: externalScrollLeft ?? 0,
      });
      // Reset flag after a microtask so the scroll event fires first
      queueMicrotask(() => {
        isScrollingFromExternal.current = false;
      });
    }, [externalScrollTop, externalScrollLeft]);

    // Flush pending save and dispose event listeners on unmount
    useEffect(() => {
      return () => {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
          const editor = editorRef.current;
          if (editor) {
            flushSave(
              editor,
              scheduledRevisionRef.current,
              scheduledPathRef.current
            );
          }
        }
        disposablesRef.current.forEach((d) => d.dispose());
        disposablesRef.current = [];
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
      <div css={containerStyle}>
        <Editor
          height="100%"
          language={getLanguageFromPath(filePath)}
          theme={CONFLICT_RESULT_THEME}
          onMount={handleEditorDidMount}
          options={EDITOR_OPTIONS}
        />
      </div>
    );
  }
);
