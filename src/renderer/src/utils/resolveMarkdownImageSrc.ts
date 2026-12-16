// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { buildImageProtocolUrl } from "./buildImageProtocolUrl";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\\\u0000-\u001f\u007f]/;

// Resolves a markdown image src to a repo-confined `lore-file://` URL.
// Returns null for anything but a plain relative or repo-root path:
// protocol-relative (`//host`), schemes, backslashes and `..` past the root.
export const resolveRepositoryImagePath = (
  src: string,
  markdownFilePath: string
): string | null => {
  const raw = src.trim();
  if (
    !raw ||
    raw.startsWith("//") ||
    SCHEME.test(raw) ||
    UNSAFE_CHARS.test(raw)
  )
    return null;

  const pathOnly = raw.split(/[?#]/, 1)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return null;
  }
  if (
    !decoded ||
    UNSAFE_CHARS.test(decoded) ||
    decoded.startsWith("//") ||
    SCHEME.test(decoded)
  )
    return null;

  const baseDir = markdownFilePath.split("/").filter(Boolean).slice(0, -1);
  const segments = decoded.startsWith("/") ? [] : baseDir;
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (segments.length === 0) return null;
  return segments.join("/");
};

// `generation` busts Chromium's cached response when the file changes.
export const resolveRepositoryImageSrc = (
  src: string,
  markdownFilePath: string,
  repositoryPath: string,
  generation?: string
): string | null => {
  const path = resolveRepositoryImagePath(src, markdownFilePath);
  if (path === null) return null;
  try {
    return buildImageProtocolUrl(
      "",
      path,
      undefined,
      undefined,
      repositoryPath,
      generation
    );
  } catch {
    return null;
  }
};
