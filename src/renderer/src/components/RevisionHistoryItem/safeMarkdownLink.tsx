// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ComponentPropsWithoutRef } from "react";
import type { Components, ExtraProps } from "react-markdown";

// Covers links and images in untrusted markdown (commit messages). Only
// absolute http(s) URLs pass: on a file: page, `//host/share` resolves to a
// UNC path, and a Windows image load would leak NTLM with no click.
// No base URL: relative, root-relative and protocol-relative (`//host/..`)
// inputs throw and are treated as unsafe.
export const isSafeMarkdownHref = (href: string | undefined): boolean => {
  if (!href) return false;
  try {
    const { protocol } = new URL(href);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

const SafeMarkdownLink = ({
  node: _node,
  href,
  children,
  ...rest
}: ComponentPropsWithoutRef<"a"> & ExtraProps) => {
  if (!isSafeMarkdownHref(href)) return <>{children}</>;
  return (
    <a {...rest} href={href} rel="noopener noreferrer">
      {children}
    </a>
  );
};

export const SafeMarkdownImage = ({
  node: _node,
  src,
  alt,
  ...rest
}: ComponentPropsWithoutRef<"img"> & ExtraProps) => {
  if (typeof src !== "string" || !isSafeMarkdownHref(src)) return <>{alt}</>;
  return <img {...rest} src={src} alt={alt} referrerPolicy="no-referrer" />;
};

export const safeMarkdownComponents: Components = {
  a: SafeMarkdownLink,
  img: SafeMarkdownImage,
};
