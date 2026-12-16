// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { KnipConfig } from "knip";

// Knip configuration for lore-desktop.
//
// Knip finds unused files, dependencies, and exports. This is an electron-vite
// app with three build targets (main, preload, renderer), so each target's
// entry point is declared explicitly rather than relying on the package.json
// `main` field (which points at the build output in out/, not source).
const config: KnipConfig = {
  entry: [
    // Electron main process (electron-vite `main` target).
    "src/main/index.ts",
    // Preload bridge between main and renderer (electron-vite `preload` target).
    "src/preload/index.ts",
    // Renderer SPA entry points, referenced from index.html / console.html.
    "src/renderer/src/main.tsx",
    "src/renderer/src/console-main.tsx",
    // Ambient declaration files consumed implicitly by the compiler, not imported.
    "src/preload/index.d.ts",
    "src/renderer/src/env.d.ts",
    "scripts/pluginExternals.d.mts",
    // Build & tooling scripts invoked via package.json and electron-builder.
    "scripts/**/*.{js,mjs}",
    "electron-builder.config.cjs",
  ],

  // Files knip should consider part of the project when looking for unused code.
  project: ["src/**/*.{ts,tsx}", "scripts/**/*.{js,mjs,ts,mts,cts}"],

  // The package.json `main` field points into out/ (the electron-vite build
  // output), which would otherwise drag stale compiled bundles into the scan.
  // hostContract.ts files are compile-time type-assertion modules with no
  // runtime imports — they exist solely to fail tsc when domain registrations
  // drift from the SDK contract.
  ignore: ["out/**", "src/**/hostContract.ts"],

  // Type-only exports are part of the public surface for IPC / shared types.
  // Don't report them as unused just because they're consumed in the same file.
  ignoreExportsUsedInFile: {
    interface: true,
    type: true,
  },

  // electron-vite config (main/preload/renderer targets live here).
  vite: {
    config: ["electron.vite.config.ts"],
  },

  eslint: {
    config: ["eslint.config.mjs"],
  },

  vitest: {
    config: ["vitest.config.ts"],
  },

  // Dependencies knip can't trace to a static import. Keep this list tight and
  // commented so it stays auditable.
  ignoreDependencies: [
    // Referenced only as a string in electron.vite.config.ts's babel plugins
    // list; knip's vite plugin doesn't follow string-named babel plugins.
    "@emotion/babel-plugin",
  ],

  // Per-issue-type severity. Unused exports/types/enum are expected noise in
  // this codebase (intended public API, barrel re-exports), so they're demoted
  // to "warn": still printed, but not counted toward the exit code — they won't
  // block the future CI gate. "warn" is preferred over "off" so the signal
  // stays visible rather than masking real dead code.
  // Actionable categories (files, dependencies, unlisted, binaries) keep the
  // default "error" severity and are what the gate will enforce.
  // https://knip.dev/features/rules-and-filters
  rules: {
    exports: "warn",
    nsExports: "warn",
    types: "warn",
    nsTypes: "warn",
    enumMembers: "warn",
  },
};

export default config;
