// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useSetTimeout } from "@renderer/hooks/useSetTimeout";
import { useCallback, useEffect, useState } from "react";

// searchValue tracks keystrokes so the input never lags; searchQuery is the
// debounced, trimmed value lists are filtered on. Changing resetKey drops both.
export function useDebouncedSearch(delayMs: number, resetKey?: string) {
  const [searchValue, setSearchValue] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const { startTimeout, stopTimeout } = useSetTimeout(setSearchQuery, delayMs);

  const handleSearchClear = useCallback(() => {
    stopTimeout();
    setSearchValue("");
    setSearchQuery("");
  }, [stopTimeout]);

  useEffect(() => {
    handleSearchClear();
  }, [resetKey, handleSearchClear]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchValue(next);
      startTimeout(next.trim());
    },
    [startTimeout]
  );

  return { searchValue, searchQuery, handleSearchChange, handleSearchClear };
}
