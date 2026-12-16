// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { spacing } from "@renderer/theme/spacing";
import { markdownContentStyle } from "@renderer/theme/styles";
import { MAX_HIGHLIGHT_CHARS } from "@renderer/utils/highlight/highlightToHastLines";
import { isRegistered, lowlight } from "@renderer/utils/highlight/lowlight";
import { darkerGreen, darkerRed } from "@renderer/utils/highlight/theme";
import {
  getMarkdownImageGeneration,
  subscribeMarkdownImageGeneration,
} from "@renderer/utils/markdownImageGeneration";
import {
  resolveRepositoryImagePath,
  resolveRepositoryImageSrc,
} from "@renderer/utils/resolveMarkdownImageSrc";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import {
  Children,
  createContext,
  useContext,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
  isValidElement,
  memo,
  useMemo,
  useSyncExternalStore,
} from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { MARKDOWN_ROOT_ATTR, MarkdownLink } from "../MarkdownLink";
import { SafeMarkdownImage } from "../RevisionHistoryItem/safeMarkdownLink";

import type { CssProps } from "@renderer/theme/styles";
import type { Components, ExtraProps } from "react-markdown";

const rootStyle: CssProps = {
  padding: spacing(8),
  overflowY: "auto",
  height: "100%",
  scrollBehavior: "smooth",
  "& :is(h1, h2, h3, h4, h5, h6)": {
    scrollMarginTop: spacing(4),
  },
};

type PluginList = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;
const remarkPlugins: PluginList = [remarkGfm];

// Custom <pre> adapter — react-markdown only emits <pre> for fenced code
// blocks, so this is a safe place to apply syntax highlighting without
// touching inline `code` spans. Runs the block through the project's
// existing lowlight instance so markdown and the diff viewer share the
// same language set (including the custom `verse` language) and emit the
// same hljs-* class names that the global github-dark CSS styles.
// highlightAuto runs every grammar synchronously, so large unlabelled code
// (generated output pasted into a README) freezes the window. The cap is on the
// whole document, not per block, since many blocks under a per-block cap add
// up; past it unlabelled blocks are shown plain. A labelled block runs one
// grammar.
export const MAX_AUTO_HIGHLIGHT_CHARS = 20_000;

const renderPreBlock = (
  { children, ...rest }: ComponentPropsWithoutRef<"pre">,
  allowAutoDetect: boolean
) => {
  const child = Children.toArray(children)[0];

  if (
    !isValidElement(child) ||
    (child as ReactElement<{ children?: unknown }>).type !== "code"
  ) {
    return <pre {...rest}>{children}</pre>;
  }

  const codeEl = child as ReactElement<{
    className?: string;
    children?: unknown;
  }>;
  const { className, children: codeChildren } = codeEl.props;
  const langMatch = /language-([\w-]+)/.exec(className ?? "");
  const requestedLang = langMatch?.[1];

  const code = String(codeChildren ?? "").replace(/\n$/, "");
  const tree =
    code.length > MAX_HIGHLIGHT_CHARS
      ? null
      : isRegistered(requestedLang)
        ? lowlight.highlight(requestedLang, code)
        : allowAutoDetect
          ? lowlight.highlightAuto(code)
          : null;
  if (!tree) {
    return (
      <pre {...rest}>
        <code className={requestedLang ? `language-${requestedLang}` : ""}>
          {code}
        </code>
      </pre>
    );
  }
  const detectedLang = tree.data?.language ?? requestedLang;

  return (
    <pre {...rest}>
      <code className={detectedLang ? `hljs language-${detectedLang}` : "hljs"}>
        {toJsxRuntime(tree, { Fragment, jsx, jsxs })}
      </code>
    </pre>
  );
};

const makePreBlock = (allowAutoDetect: boolean) => {
  const PreBlock = (props: ComponentPropsWithoutRef<"pre">) =>
    renderPreBlock(props, allowAutoDetect);
  PreBlock.displayName = allowAutoDetect
    ? "Markdown_pre"
    : "Markdown_pre_noAutoDetect";
  return PreBlock;
};

// Plain text of a heading's (possibly nested) children, for slug generation.
const nodeText = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(nodeText).join("");
  }
  if (isValidElement(node)) {
    return nodeText((node.props as { children?: ReactNode }).children);
  }
  return "";
};

// Slug rules matching common renderers so in-file anchors like `[Setup](#setup)`
// resolve to a heading id.
const slugify = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");

type HeadingTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

// react-markdown emits headings without ids; add slugged ids so anchors resolve.
const makeHeading = (Tag: HeadingTag) => {
  const Heading = ({
    node: _node,
    children,
    ...rest
  }: ComponentPropsWithoutRef<HeadingTag> & ExtraProps) => (
    <Tag id={slugify(nodeText(children))} {...rest}>
      {children}
    </Tag>
  );
  Heading.displayName = `Markdown_${Tag}`;
  return Heading;
};

// Distinct repository images one preview may load; the rest show alt text.
export const MAX_MARKDOWN_PREVIEW_IMAGES = 50;

interface IMarkdownImageContext {
  filePath: string;
  repositoryPath: string;
  loaded: Set<string>;
}

const MarkdownFilePathContext = createContext<
  IMarkdownImageContext | undefined
>(undefined);

const AdmittedImage = ({
  imagePath,
  src,
  filePath,
  repositoryPath,
  alt,
  rest,
}: {
  imagePath: string;
  src: string;
  filePath: string;
  repositoryPath: string;
  alt: string | undefined;
  rest: ComponentPropsWithoutRef<"img">;
}) => {
  const generation = useSyncExternalStore(
    subscribeMarkdownImageGeneration,
    () => getMarkdownImageGeneration(repositoryPath, imagePath),
    () => ""
  );
  const resolved = resolveRepositoryImageSrc(
    src,
    filePath,
    repositoryPath,
    generation
  );
  if (!resolved) return <SafeMarkdownImage {...rest} src={src} alt={alt} />;
  return <img {...rest} src={resolved} alt={alt} loading="lazy" />;
};

const MarkdownImage = (props: ComponentPropsWithoutRef<"img"> & ExtraProps) => {
  const imageContext = useContext(MarkdownFilePathContext);
  const { src, alt, node: _node, ...rest } = props;
  const imagePath =
    imageContext && typeof src === "string"
      ? resolveRepositoryImagePath(src, imageContext.filePath)
      : null;
  // Budget by path: a generation bump must not count as a new image.
  const withinBudget =
    imageContext &&
    imagePath !== null &&
    (imageContext.loaded.has(imagePath) ||
      imageContext.loaded.size < MAX_MARKDOWN_PREVIEW_IMAGES);
  if (
    imageContext &&
    typeof src === "string" &&
    imagePath !== null &&
    withinBudget
  ) {
    imageContext.loaded.add(imagePath);
    return (
      <AdmittedImage
        imagePath={imagePath}
        src={src}
        filePath={imageContext.filePath}
        repositoryPath={imageContext.repositoryPath}
        alt={alt}
        rest={rest}
      />
    );
  }
  return <SafeMarkdownImage {...props} />;
};

const components: Components = {
  pre: makePreBlock(true),
  a: MarkdownLink,
  // Repository markdown is untrusted. The packaged app runs on a file: page,
  // where an image like `//host/share/a.png` loads from a network share as soon
  // as the file is previewed, which on Windows sends the user's NTLM hash.
  img: MarkdownImage,
  h1: makeHeading("h1"),
  h2: makeHeading("h2"),
  h3: makeHeading("h3"),
  h4: makeHeading("h4"),
  h5: makeHeading("h5"),
  h6: makeHeading("h6"),
};

const componentsWithoutAutoDetect: Components = {
  ...components,
  pre: makePreBlock(false),
};

const decoder = new TextDecoder();

const highlightBackground: Record<"added" | "deleted", string> = {
  added: darkerGreen,
  deleted: darkerRed,
};

export interface IFilesTreeMarkdownFileProps {
  content: ArrayBuffer | string;
  // Whole-container tint for added/deleted files.
  highlight?: "added" | "deleted";
  // Repo-relative path of the file; enables loading its relative images.
  filePath?: string;
  // Scopes image URLs so a repository switch cannot reuse cached images.
  repositoryPath?: string;
}

// Parsing and rendering run synchronously on the UI thread, and a repository's
// README is opened automatically, so a huge one would freeze the app with no
// user action. Same bound as the code view's highlighting.
export const MAX_MARKDOWN_PREVIEW_CHARS = MAX_HIGHLIGHT_CHARS;

export const FilesTreeMarkdownFile = memo(function FilesTreeMarkdownFile({
  content,
  highlight,
  filePath,
  repositoryPath = "",
}: IFilesTreeMarkdownFileProps) {
  const { t } = useTranslation();
  const markdown = useMemo(
    () => (typeof content === "string" ? content : decoder.decode(content)),
    [content]
  );
  const imageContext = useMemo(
    () =>
      filePath === undefined
        ? undefined
        : { filePath, repositoryPath, loaded: new Set<string>() },
    // New content starts a fresh budget.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filePath, repositoryPath, markdown]
  );
  const tooLarge = markdown.length > MAX_MARKDOWN_PREVIEW_CHARS;

  return (
    <div
      css={rootStyle}
      style={
        highlight ? { background: highlightBackground[highlight] } : undefined
      }
      {...{ [MARKDOWN_ROOT_ATTR]: "" }}
    >
      <div css={markdownContentStyle}>
        {tooLarge ? (
          <p role="status">{t("filesTree.files.markdownTooLarge")}</p>
        ) : (
          <MarkdownFilePathContext.Provider value={imageContext}>
            <ReactMarkdown
              remarkPlugins={remarkPlugins}
              components={
                markdown.length > MAX_AUTO_HIGHLIGHT_CHARS
                  ? componentsWithoutAutoDetect
                  : components
              }
            >
              {markdown}
            </ReactMarkdown>
          </MarkdownFilePathContext.Provider>
        )}
      </div>
    </div>
  );
});
