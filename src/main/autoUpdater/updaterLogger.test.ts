// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createUpdaterLogger } from "./updaterLogger";

function fakeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

describe("createUpdaterLogger", () => {
  it("logs the differential download fallback as a warning, not an error", () => {
    const log = fakeLog();
    const message =
      "Cannot download differentially, fallback to full download: Error: Internal error, size mismatch";

    createUpdaterLogger(log).error(message);

    expect(log.warn).toHaveBeenCalledWith(message);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("keeps other errors at error level", () => {
    const log = fakeLog();
    const error = new Error("net::ERR_CONNECTION_REFUSED");

    createUpdaterLogger(log).error(error);

    expect(log.error).toHaveBeenCalledWith(error);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("passes info, warn and debug through unchanged", () => {
    const log = fakeLog();
    const logger = createUpdaterLogger(log);

    logger.info("i");
    logger.warn("w");
    logger.debug?.("d");

    expect(log.info).toHaveBeenCalledWith("i");
    expect(log.warn).toHaveBeenCalledWith("w");
    expect(log.debug).toHaveBeenCalledWith("d");
  });
});
