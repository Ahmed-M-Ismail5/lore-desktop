// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  serverFormResolver,
  validateServerUrl,
} from "./remoteServerValidation";

describe("validateServerUrl", () => {
  it("accepts allowed schemes with a host and no path", () => {
    expect(validateServerUrl("lores://example.com")).toBeNull();
    expect(validateServerUrl("lore://127.0.0.1:41337")).toBeNull();
    expect(validateServerUrl("grpcs://10.0.0.1")).toBeNull();
    expect(validateServerUrl("grpc://example.com")).toBeNull();
    // A bare trailing slash is not a path.
    expect(validateServerUrl("lores://example.com/")).toBeNull();
  });

  it("trims surrounding whitespace before parsing", () => {
    expect(validateServerUrl("  lores://example.com  ")).toBeNull();
  });

  it("rejects unparseable input", () => {
    expect(validateServerUrl("not a url")).toBe(
      "addRemoteServer.error.urlInvalid"
    );
    expect(validateServerUrl("example.com")).toBe(
      "addRemoteServer.error.urlInvalid"
    );
  });

  it("rejects disallowed schemes, including legacy urc(s)", () => {
    expect(validateServerUrl("urcs://example.com")).toBe(
      "addRemoteServer.error.urlScheme"
    );
    expect(validateServerUrl("urc://example.com")).toBe(
      "addRemoteServer.error.urlScheme"
    );
    expect(validateServerUrl("http://example.com")).toBe(
      "addRemoteServer.error.urlScheme"
    );
    expect(validateServerUrl("javascript:alert(1)")).toBe(
      "addRemoteServer.error.urlScheme"
    );
  });

  it("rejects an opaque URL with no host", () => {
    expect(validateServerUrl("lore:foo")).toBe(
      "addRemoteServer.error.urlInvalid"
    );
  });

  it("rejects a path, query, or fragment", () => {
    expect(validateServerUrl("lores://example.com/org/repo")).toBe(
      "addRemoteServer.error.urlHasPath"
    );
    expect(validateServerUrl("lores://example.com?q=1")).toBe(
      "addRemoteServer.error.urlInvalid"
    );
    expect(validateServerUrl("lores://example.com#frag")).toBe(
      "addRemoteServer.error.urlInvalid"
    );
  });
});

describe("serverFormResolver", () => {
  const resolve = (name: string, url: string) =>
    // context/options are unused by the field + custom checks.
    serverFormResolver({ name, url }, {}, {
      shouldUseNativeValidation: false,
      fields: {},
    } as never);

  it("passes a valid name + url", async () => {
    const { values, errors } = await resolve(
      "My Server",
      "lores://example.com"
    );
    expect(errors).toEqual({});
    expect(values).toEqual({ name: "My Server", url: "lores://example.com" });
  });

  it("rejects a name that is a URL", async () => {
    const { errors } = await resolve("lores://evil", "lores://example.com");
    expect(errors.name?.message).toBe("addRemoteServer.error.nameIsUrl");
  });

  it("rejects a whitespace-only name", async () => {
    const { values, errors } = await resolve("   ", "lores://example.com");
    expect(errors.name?.message).toBe("addRemoteServer.error.nameBlank");
    expect(values).toEqual({});
  });

  it("surfaces the url validation error", async () => {
    const { errors } = await resolve("ok", "http://example.com");
    expect(errors.url?.message).toBe("addRemoteServer.error.urlScheme");
  });
});
