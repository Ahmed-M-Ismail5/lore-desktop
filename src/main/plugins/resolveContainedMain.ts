// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { realpathSync } from "fs";
import path from "path";

import {
  isPathInside,
  isRealPathInside,
} from "../utils/resolveInsideDirectory";

// Two layers, both before require(): lexical containment, because
// path.resolve() does not enforce it, then containment of the file require
// will actually read. The second is judged on require.resolve's answer rather
// than the manifest path: an extensionless entry ("dist/main") loads
// dist/main.js, and an intermediate symlink ("dist" -> elsewhere) leaves the
// manifest path lexically inside while the module itself is not. On escape,
// `outside` names the path that left the folder: the lexical one when that is
// what escaped, else the real target, since the lexical path is inside and
// would contradict the error. A missing entry throws out of require.resolve
// exactly as it used to throw out of require.
export function resolveContainedMain(
  pluginPath: string,
  mainFile: string
): { ok: true; file: string } | { ok: false; outside: string } {
  if (!isPathInside(path.resolve(pluginPath), mainFile)) {
    return { ok: false, outside: mainFile };
  }
  const resolved = require.resolve(mainFile);
  if (isRealPathInside(pluginPath, resolved)) {
    return { ok: true, file: resolved };
  }
  return { ok: false, outside: realpathOrSelf(resolved) };
}

// Only for the error message; the containment verdict is already made.
function realpathOrSelf(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return target;
  }
}
