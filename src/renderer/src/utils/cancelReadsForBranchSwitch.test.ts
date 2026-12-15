// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { branchListQueueKey } from "./branchListScope";
import { cancelReadsForBranchSwitch } from "./cancelReadsForBranchSwitch";
import { cancelReads, registerCancellableRead } from "./loreReadCancellation";

const REPO = "/repo";

const register = (
  domain: "repositoryStatus" | "revisionHistory" | "branchList",
  repositoryPath = REPO,
  queueKey = "k"
) => {
  const abort = vi.fn();
  registerCancellableRead(domain, { abort, repositoryPath, queueKey });
  return abort;
};

describe("cancelReadsForBranchSwitch", () => {
  const loreCancel = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    cancelReads("repositoryStatus");
    cancelReads("revisionHistory");
    cancelReads("branchList");
    window.api = { loreCancel } as unknown as typeof window.api;
  });

  it("cancels this repository's status reads and history reads, not another's", () => {
    const status = register("repositoryStatus");
    const history = register("revisionHistory");
    const otherStatus = register("repositoryStatus", "/other");

    cancelReadsForBranchSwitch({}, `${REPO}/`);

    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith("branchSwitch");
    expect(history).toHaveBeenCalledTimes(1);
    expect(otherStatus).not.toHaveBeenCalled();
  });

  it("cancels this repository's remote branch listing, not its local one or another repository's", () => {
    const remote = register(
      "branchList",
      REPO,
      branchListQueueKey("remote", "repo-id")
    );
    const local = register(
      "branchList",
      REPO,
      branchListQueueKey("local", "repo-id")
    );
    const otherRemote = register(
      "branchList",
      "/other",
      branchListQueueKey("remote", "other-id")
    );

    cancelReadsForBranchSwitch({}, REPO);

    expect(remote).toHaveBeenCalledTimes(1);
    expect(local).not.toHaveBeenCalled();
    expect(otherRemote).not.toHaveBeenCalled();
  });

  it("cancels a running scan of this repository, not another's", () => {
    cancelReadsForBranchSwitch(
      {
        a: { repositoryPath: REPO, scanCommandId: "scan-1" },
        b: { repositoryPath: "/other", scanCommandId: "scan-2" },
        c: { repositoryPath: REPO },
      },
      REPO
    );
    expect(loreCancel).toHaveBeenCalledTimes(1);
    expect(loreCancel).toHaveBeenCalledWith("scan-1");
  });

  it("unregisters cancelled reads so a second switch cancels nothing stale", () => {
    const status = register("repositoryStatus");
    cancelReadsForBranchSwitch({}, REPO);
    cancelReadsForBranchSwitch({}, REPO);
    expect(status).toHaveBeenCalledTimes(1);
  });
});

describe("two consecutive switches", () => {
  it("cancels the refresh started after the first switch before the second", () => {
    const refreshAfterFirst = register("repositoryStatus");
    cancelReadsForBranchSwitch({}, REPO);
    expect(refreshAfterFirst).toHaveBeenCalledTimes(1);
    const refreshAfterSecond = register("repositoryStatus");
    expect(refreshAfterSecond).not.toHaveBeenCalled();
    cancelReadsForBranchSwitch({}, REPO);
    expect(refreshAfterSecond).toHaveBeenCalledTimes(1);
  });
});
