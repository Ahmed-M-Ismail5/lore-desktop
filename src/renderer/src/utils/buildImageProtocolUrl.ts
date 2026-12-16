// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Builds a `lore-file://` protocol URL for serving images directly
// from the main process, bypassing IPC/Redux.
// URL format: lore-file://image/<base64url-encoded-relative-path>?variant=theirs&byteLength=<fileByteLength>
export const buildImageProtocolUrl = (
  _repositoryPath: string,
  filePath: string,
  variant?: "theirs" | "mine" | "base",
  byteLength?: number,
  scopeToRepositoryPath?: string,
  generation?: string
) => {
  // filePath is relative like "/src/image.png", combine with repo path
  const relativePath = filePath.startsWith("/") ? filePath : `/${filePath}`;
  const bytes = new TextEncoder().encode(relativePath);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const base = `lore-file://image/${encoded}`;
  const parts: string[] = [];
  if (variant) parts.push(`variant=${variant}`);
  if (byteLength !== undefined) parts.push(`byteLength=${byteLength}`);
  if (scopeToRepositoryPath)
    parts.push(`repo=${encodeURIComponent(scopeToRepositoryPath)}`);
  if (generation) parts.push(`gen=${encodeURIComponent(generation)}`);
  return parts.length ? `${base}?${parts.join("&")}` : base;
};
