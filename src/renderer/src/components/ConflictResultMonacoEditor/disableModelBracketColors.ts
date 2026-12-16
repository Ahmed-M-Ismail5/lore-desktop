// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { editor as MonacoEditor, IDisposable } from "monaco-editor";

// The `bracketPairColorization` editor option does not reach a model created
// before the editor, so bracket colors are turned off on each model it shows.
export function disableModelBracketColors(
  editor: Pick<MonacoEditor.ICodeEditor, "getModel" | "onDidChangeModel">
): IDisposable {
  const apply = () =>
    editor.getModel()?.updateOptions({
      bracketColorizationOptions: {
        enabled: false,
        independentColorPoolPerBracketType: false,
      },
    });
  apply();
  return editor.onDidChangeModel(apply);
}
