// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lstat, open, stat } from "node:fs/promises";
import path from "node:path";

import { protocol } from "electron";
import { vi } from "vitest";

import {
  realpathRootCached,
  realpathWithVfsFallback,
  resolveInsideDirectory,
} from "../../utils/resolveInsideDirectory";
import {
  initProtocolHandlers,
  MAX_CONCURRENT_IMAGE_READS,
  MAX_IMAGE_PREVIEW_BYTES,
  registerLoreFileScheme,
  shutdownProtocolHandlers,
  withImageReadSlot,
} from "../protocol";

import type * as ResolveInsideDirectoryModule from "../../utils/resolveInsideDirectory";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";

vi.mock("electron", () => ({
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
}));

vi.mock("node:fs/promises", () => ({
  lstat: vi.fn(),
  open: vi.fn(),
  stat: vi.fn(),
}));

// The metadata check and the open re-check resolve real paths through this
// module; identity realpaths keep them off the disk, where /repo does not exist.
vi.mock("../../utils/resolveInsideDirectory", async (importOriginal) => ({
  ...(await importOriginal<typeof ResolveInsideDirectoryModule>()),
  resolveInsideDirectory: vi.fn(),
  realpathWithVfsFallback: vi.fn(async (target: string) => target),
  realpathRootCached: vi.fn(async (root: string) => root),
}));

const REPO = path.resolve("/repo");
const repoPath = (rel: string) => path.join(REPO, rel);

type FakeFile = {
  content: Buffer;
  size?: number;
  mtimeMs?: number;
  isFile?: boolean;
  ino?: number;
};

// `size` is what fstat reports; `content` is what reads return, so the two can
// disagree the way a file that grows after the size check does.
const mockFile = ({
  content,
  size = content.byteLength,
  mtimeMs = 1234567890,
  isFile = true,
  ino = 1,
}: FakeFile) => {
  const handle = {
    stat: vi.fn(async () => ({
      size,
      mtimeMs,
      dev: 1,
      ino,
      isFile: () => isFile,
    })),
    read: vi.fn(
      async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number
      ) => ({
        bytesRead: content.copy(
          buffer,
          offset,
          position,
          Math.min(content.byteLength, position + length)
        ),
        buffer,
      })
    ),
    close: vi.fn(async () => undefined),
  };
  vi.mocked(open).mockResolvedValue(handle as unknown as FileHandle);
  vi.mocked(stat).mockResolvedValue({ dev: 1, ino: 1 } as Stats);
  return handle;
};

const encode = (s: string) =>
  Buffer.from(s, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const mockRequest = (relativePath: string, variant?: string) => {
  const encoded = encode(relativePath);
  const url = variant
    ? `lore-file://image/${encoded}?variant=${variant}`
    : `lore-file://image/${encoded}`;
  return { url } as unknown as Request;
};

describe("protocol", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(lstat).mockResolvedValue({
      isSymbolicLink: () => false,
    } as Awaited<ReturnType<typeof lstat>>);
  });

  describe("registerLoreFileScheme", () => {
    it("registers lore-file scheme as privileged", () => {
      registerLoreFileScheme();

      expect(protocol.registerSchemesAsPrivileged).toHaveBeenCalledWith([
        {
          scheme: "lore-file",
          privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: false,
            bypassCSP: false,
          },
        },
      ]);
    });
  });

  describe("initProtocolHandlers", () => {
    it("registers protocol handler for lore-file scheme", () => {
      const getRepositoryPath = vi.fn(() => REPO);

      initProtocolHandlers(getRepositoryPath);

      expect(protocol.handle).toHaveBeenCalledWith(
        "lore-file",
        expect.any(Function)
      );
    });

    it("returns 404 for a URL scoped to another repository", async () => {
      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("images/logo.png");
      const scoped = {
        url: `${request.url}?repo=${encodeURIComponent("/other")}`,
      } as unknown as Request;
      const response = await handler(scoped);
      expect(response.status).toBe(404);
      expect(open).not.toHaveBeenCalled();
    });

    it("returns 200 with correct MIME type and cache headers for valid image", async () => {
      const getRepositoryPath = vi.fn(() => REPO);
      const mockBuffer = Buffer.from("fake-image-data");

      vi.mocked(resolveInsideDirectory).mockResolvedValue(
        repoPath("images/logo.png")
      );
      mockFile({ content: mockBuffer });

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("images/logo.png");
      const response = await handler(request);

      expect(resolveInsideDirectory).toHaveBeenCalledWith(
        REPO,
        "images/logo.png",
        undefined
      );
      expect(open).toHaveBeenCalledWith(
        repoPath("images/logo.png"),
        expect.any(Number)
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Content-Length")).toBe("15");
      expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
      expect(response.headers.get("ETag")).toBeTruthy();
    });

    it("appends ~theirs suffix for conflict variant", async () => {
      const getRepositoryPath = vi.fn(() => REPO);
      const mockBuffer = Buffer.from("test image data");

      // First request
      vi.mocked(resolveInsideDirectory).mockResolvedValue(
        repoPath("images/logo.png")
      );
      mockFile({ content: mockBuffer });

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("file.png", "mine");
      const response = await handler(request);

      expect(resolveInsideDirectory).toHaveBeenCalledWith(
        REPO,
        "file.png~mine",
        undefined
      );
      expect(response.status).toBe(200);
    });

    it("appends ~base suffix for base variant", async () => {
      const getRepositoryPath = vi.fn(() => REPO);
      const mockBuffer = Buffer.from("conflict-image");

      vi.mocked(resolveInsideDirectory).mockResolvedValue(
        repoPath("file.png~base")
      );
      mockFile({ content: mockBuffer });

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("file.png", "base");
      const response = await handler(request);

      expect(resolveInsideDirectory).toHaveBeenCalledWith(
        REPO,
        "file.png~base",
        undefined
      );
      expect(response.status).toBe(200);
    });

    // ref 26435: lore-file must not serve repository metadata.
    it("returns 404 for a path inside repository metadata", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(
        repoPath(".lore/config")
      );

      initProtocolHandlers(vi.fn(() => REPO));

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest(".lore/config"));

      expect(response.status).toBe(404);
      expect(open).not.toHaveBeenCalled();
    });

    it("returns 404 when the target becomes metadata after the checks", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("late.png"));
      const handle = mockFile({ content: Buffer.from("image") });
      vi.mocked(realpathWithVfsFallback)
        .mockResolvedValueOnce(repoPath("late.png"))
        .mockResolvedValueOnce(repoPath(".lore/secret.png"));

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("late.png"));

      expect(response.status).toBe(404);
      expect(handle.read).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalled();
    });

    it("returns 404 without resolving or opening when link inspection fails on Windows", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        vi.mocked(resolveInsideDirectory).mockResolvedValue(
          repoPath("a/b.png")
        );
        vi.mocked(lstat).mockRejectedValueOnce(new Error("EPERM"));

        initProtocolHandlers(vi.fn(() => REPO));
        const handler = vi.mocked(protocol.handle).mock.calls[0][1];
        const response = await handler(mockRequest("a/b.png"));

        expect(response.status).toBe(404);
        expect(realpathWithVfsFallback).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("returns 404 when real paths cannot be reconciled after opening", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("odd.png"));
      const handle = mockFile({ content: Buffer.from("image") });
      vi.mocked(realpathRootCached)
        .mockResolvedValueOnce(REPO)
        .mockResolvedValueOnce("/elsewhere");

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("odd.png"));

      expect(response.status).toBe(404);
      expect(handle.read).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalled();
    });

    it("returns 413 without reading a file over the byte limit", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("huge.png"));
      const handle = mockFile({
        content: Buffer.alloc(0),
        size: MAX_IMAGE_PREVIEW_BYTES + 1,
      });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("huge.png"));

      expect(response.status).toBe(413);
      expect(handle.read).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalled();
    });

    it("returns 413 when the file grows after the size check", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("grow.png"));
      const handle = mockFile({ content: Buffer.alloc(64), size: 16 });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("grow.png"));

      expect(response.status).toBe(413);
      const requested = handle.read.mock.calls.reduce(
        (sum, call) => sum + call[2],
        0
      );
      expect(requested).toBeLessThanOrEqual(17);
      expect(handle.close).toHaveBeenCalled();
    });

    it("returns 404 when the opened file is not the one that was checked", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("swap.png"));
      const handle = mockFile({ content: Buffer.from("image"), ino: 2 });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("swap.png"));

      expect(response.status).toBe(404);
      expect(handle.read).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalled();
    });

    it("returns 404 for something other than a regular file", async () => {
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("dir.png"));
      const handle = mockFile({ content: Buffer.alloc(0), isFile: false });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("dir.png"));

      expect(response.status).toBe(404);
      expect(handle.close).toHaveBeenCalled();
    });

    it("previews an 8192x8192 image", async () => {
      const png = Buffer.alloc(33);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      png.write("IHDR", 12, "ascii");
      png.writeUInt32BE(8192, 16);
      png.writeUInt32BE(8192, 20);
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("8k.png"));
      mockFile({ content: png });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("8k.png"));

      expect(response.status).toBe(200);
    });

    it("returns 413 for an image that declares too many pixels", async () => {
      const bomb = Buffer.alloc(33);
      bomb.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      bomb.write("IHDR", 12, "ascii");
      bomb.writeUInt32BE(65535, 16);
      bomb.writeUInt32BE(65535, 20);
      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("bomb.png"));
      mockFile({ content: bomb });

      initProtocolHandlers(vi.fn(() => REPO));
      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const response = await handler(mockRequest("bomb.png"));

      expect(response.status).toBe(413);
    });

    it("ignores invalid variant", async () => {
      const getRepositoryPath = vi.fn(() => REPO);
      const mockBuffer = Buffer.from("image");

      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("file.png"));
      mockFile({ content: mockBuffer });

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("file.png", "invalid");
      const response = await handler(request);

      expect(resolveInsideDirectory).toHaveBeenCalledWith(
        REPO,
        "file.png",
        undefined
      );
      expect(response.status).toBe(200);
    });

    it("returns 404 for path traversal attempt", async () => {
      const getRepositoryPath = vi.fn(() => REPO);

      vi.mocked(resolveInsideDirectory).mockImplementation(() => {
        throw new Error("Path escapes root directory");
      });

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("../../etc/passwd");
      const response = await handler(request);

      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
    });

    it("returns 404 for missing file", async () => {
      const getRepositoryPath = vi.fn(() => REPO);

      vi.mocked(resolveInsideDirectory).mockResolvedValue(
        repoPath("missing/file.png")
      );
      vi.mocked(open).mockRejectedValue(
        Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
      );

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("missing/file.png");
      const response = await handler(request);

      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
    });

    it("returns 503 when no repository loaded", async () => {
      const getRepositoryPath = vi.fn(() => "");

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("file.png");
      const response = await handler(request);

      expect(response.status).toBe(503);
      expect(await response.text()).toBe("No repository loaded");
    });

    it("returns 400 for empty path", async () => {
      const getRepositoryPath = vi.fn(() => REPO);

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = { url: "lore-file://image/" } as unknown as Request;
      const response = await handler(request);

      expect(response.status).toBe(400);
      expect(await response.text()).toBe("Bad Request: missing path");
    });

    it("returns 500 for unexpected errors", async () => {
      const getRepositoryPath = vi.fn(() => REPO);

      vi.mocked(resolveInsideDirectory).mockResolvedValue(repoPath("file.png"));
      vi.mocked(open).mockRejectedValue(new Error("Disk failure"));

      initProtocolHandlers(getRepositoryPath);

      const handler = vi.mocked(protocol.handle).mock.calls[0][1];
      const request = mockRequest("file.png");
      const response = await handler(request);

      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
    });

    it("handles different image MIME types", async () => {
      const getRepositoryPath = vi.fn(() => REPO);
      const mockBuffer = Buffer.from("image");

      const testCases = [
        { ext: "jpg", mime: "image/jpeg" },
        { ext: "jpeg", mime: "image/jpeg" },
        { ext: "gif", mime: "image/gif" },
        { ext: "svg", mime: "image/svg+xml" },
        { ext: "webp", mime: "image/webp" },
        { ext: "bmp", mime: "image/bmp" },
        { ext: "ico", mime: "image/x-icon" },
        { ext: "unknown", mime: "application/octet-stream" },
      ];

      for (const { ext, mime } of testCases) {
        vi.clearAllMocks();
        vi.mocked(resolveInsideDirectory).mockResolvedValue(
          repoPath(`file.${ext}`)
        );
        mockFile({ content: mockBuffer });

        initProtocolHandlers(getRepositoryPath);

        const handler = vi.mocked(protocol.handle).mock.calls[0][1];
        const request = mockRequest(`file.${ext}`);
        const response = await handler(request);

        expect(response.headers.get("Content-Type")).toBe(mime);
      }
    });
  });

  describe("shutdownProtocolHandlers", () => {
    it("is a no-op", () => {
      expect(() => shutdownProtocolHandlers()).not.toThrow();
    });
  });

  describe("withImageReadSlot", () => {
    it("never runs more than the cap at once and drains the queue", async () => {
      let active = 0;
      let peak = 0;
      const release: Array<() => void> = [];
      const run = () =>
        withImageReadSlot(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((r) => release.push(r));
          active--;
        });
      const total = MAX_CONCURRENT_IMAGE_READS + 3;
      const all = Array.from({ length: total }, run);
      await vi.waitFor(() =>
        expect(release.length).toBe(MAX_CONCURRENT_IMAGE_READS)
      );
      let done = 0;
      while (done < total) {
        await vi.waitFor(() => expect(release.length).toBeGreaterThan(done));
        release[done++]();
      }
      await Promise.all(all);
      expect(peak).toBe(MAX_CONCURRENT_IMAGE_READS);
      expect(active).toBe(0);
    });

    it("skips the task when the request was canceled while queued", async () => {
      const task = vi.fn(async () => 1);
      const controller = new AbortController();
      controller.abort();
      await expect(
        withImageReadSlot(task, controller.signal)
      ).resolves.toBeNull();
      expect(task).not.toHaveBeenCalled();
    });
  });
});
