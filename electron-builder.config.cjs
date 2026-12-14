// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

const path = require("path");

const { cliOnlyPackages } = require("./scripts/cliOnlyDeps.cjs");

const BUILD_TYPE = process.env.BUILD_TYPE;
const REVISION = process.env.LORE_REVISION_NUMBER;
const ARCH = process.arch === "x64" ? "x86_64" : process.arch;

// ENABLE_FLATPAK=true builds ONLY the flatpak Linux target. Kept separate from
// the regular Linux target list because the two toolchains never coexist: CI's
// flatpak-builder image lacks snapcraft, and the regular Linux runner lacks
// flatpak/flatpak-builder and the freedesktop runtimes.
const ENABLE_FLATPAK = process.env.ENABLE_FLATPAK === "true";

// koffi build dir to keep (`<platform>_<arch>`); the ~18 others (~1.5MB each)
// are pruned below. Builds are native (host === target).
const KOFFI_KEEP = `${process.platform}_${process.arch}`;
// Same for better-sqlite3's bundled N-API prebuilds (`<platform>-<arch>.node`,
// ~2MB each); the Linux packages are glibc, so the linuxmusl ones go too.
const SQLITE_PREBUILD_KEEP = `${process.platform}-${process.arch}.node`;

// Installed Electron's dist/ (Electron.app plus its LICENSE files). Since
// Electron 42 the package no longer downloads it on install; our postinstall
// runs `install-electron` so it exists in CI.
const ELECTRON_DIST = path.join(
  path.dirname(require.resolve("electron/package.json")),
  "dist"
);

// On Windows and Linux Electron's own license files sit next to the
// executable, so the project LICENSE and THIRD_PARTY_LICENSES.txt are copied
// there too, beside each other per the unpackaged-root convention. The copies
// in the resources dir stay, because the app reads them from there. On macOS
// the Resources dir (via extraResources below) already is the unpackaged
// root, so no extra copy is needed there.
const LICENSE_FILES_NEXT_TO_EXECUTABLE = [
  { from: "LICENSE", to: "LICENSE" },
  {
    from: "resources/THIRD_PARTY_LICENSES.txt",
    to: "THIRD_PARTY_LICENSES.txt",
  },
];

if (BUILD_TYPE === "nightly" && !REVISION) {
  throw new Error(
    "LORE_REVISION_NUMBER environment variable is required when BUILD_TYPE is nightly"
  );
}

function artifactName(platform) {
  switch (BUILD_TYPE) {
    case "release":
      return `\${name}-v\${version}-${platform}-${ARCH}.\${ext}`;
    case "nightly":
      return `\${name}-v${pkg.version}-nightly-${REVISION}-${platform}-${ARCH}.\${ext}`;
    case "rev":
      return `\${name}-${platform}-${ARCH}.\${ext}`;
    default:
      return `\${name}-\${version}.\${ext}`;
  }
}

const pkg = require("./package.json");

const UPDATE_PATH = process.env.UPDATE_CHANNEL || "stable";
// URL path (stable/nightly) differs from the manifest filename channel (latest/nightly).
const publishChannel = UPDATE_PATH === "stable" ? "latest" : UPDATE_PATH;

const UPDATE_URL = `https://releases.lore.org/desktop/updates/${UPDATE_PATH}/`;

const extraMetadata =
  BUILD_TYPE === "nightly"
    ? { version: `${pkg.version}-nightly.${REVISION}` }
    : undefined;

module.exports = {
  appId: "com.epicgames.lore-desktop",
  extraMetadata,
  productName: "Lore Desktop",
  directories: {
    buildResources: "build",
  },
  // English-only UI (i18next has no other locales); drop ~44MB of Chromium
  // locale files for other languages. Locale file names differ per platform:
  // Windows/Linux use `.pak` files named `en-US`/`en-GB` (there is NO bare
  // `en.pak`), while macOS uses `.lproj` folders whose base English is
  // `en.lproj`. The previous value `["en"]` matched none of the Windows/Linux
  // paks, so electron-builder stripped EVERY pak there, leaving the app with
  // no resolvable locale — which crashes `new Intl.Locale("")` in DevTools'
  // i18n and in the EDS/react-aria form-validation path. List all three so
  // each platform keeps its English locale: `en` (macOS en.lproj), `en-US`
  // and `en-GB` (Windows/Linux paks).
  electronLanguages: ["en", "en-US", "en-GB"],
  // Allowlist; prod node_modules are auto-included. Negations prune dead weight:
  //   1. koffi and better-sqlite3 binaries for every platform but the build
  //      target (~24MB and ~14MB).
  //   2. The duplicate lorelib-*.dylib (~31MB) pnpm nests under @lore-vcs/desktop-plugins-sdk,
  //      which imports only @lore-vcs/sdk *types*, never the native lib. The
  //      copy the main process loads is the top-level @lore-vcs/sdk-* and is kept.
  //   3. Packages only CLIs use: the plugin SDK's `lore-plugin` prompts and
  //      esbuild with its platform binary (~10MB), and js-yaml's argparse
  //      (see scripts/cliOnlyDeps.cjs).
  //   4. node-addon-api: C++ headers compiled into better-sqlite3's binary.
  //      Unlike 3 it stays in the license notice, since its code ships there.
  files: [
    "out/**",
    "resources/icon.png",
    "package.json",
    `!node_modules/koffi/build/koffi/!(${KOFFI_KEEP})/**`,
    `!node_modules/better-sqlite3/prebuilds/!(${SQLITE_PREBUILD_KEEP})`,
    "!node_modules/@lore-vcs/desktop-plugins-sdk/node_modules/@lore-vcs/**",
    ...cliOnlyPackages(__dirname).map((name) => `!**/node_modules/${name}/**`),
    "!**/node_modules/node-addon-api/**",
  ],
  asarUnpack: ["resources/**"],
  // Ship the licenses bundle into the platform resources dir (read at runtime
  // via process.resourcesPath), independent of the asar and the `files` glob.
  extraResources: [
    { from: "resources/icon.png", to: "icon.png" },
    {
      from: "resources/THIRD_PARTY_LICENSES.txt",
      to: "THIRD_PARTY_LICENSES.txt",
    },
    // NOTICE.md tells the user the MIT text is in the LICENSE file of their
    // installation, so both ship.
    { from: "NOTICE.md", to: "NOTICE.md" },
    { from: "LICENSE", to: "LICENSE" },
    { from: "resources/CHANGELOG.json", to: "CHANGELOG.json" },
    // Ship built first-party plugins into <resources>/plugins, the location
    // pluginDiscovery.ts scans when app.isPackaged. `build:plugins` produces
    // each plugin's dist/ before electron-builder runs; we copy only the
    // package.json (plugin manifest) and dist/** (compiled main, pages,
    // staged vendor bundle), preserving the @scope/name layout.
    // src/, node_modules/, and tsconfig.json are intentionally excluded.
    // Sourcemaps and compiled test files are excluded: maps would more than
    // triple the shipped plugin payload, and a dist/ last built by the old
    // per-file tsc main build still holds its compiled `__tests__`, which have
    // no business in a public binary. Both patterns are deliberately
    // plugin-agnostic so future plugins inherit the exclusion without touching
    // this list.
    {
      from: "packages/plugins",
      to: "plugins",
      filter: [
        "**/package.json",
        "**/dist/**",
        "**/README.md",
        "!**/*.map",
        "!**/__tests__/**",
      ],
    },
  ],
  win: {
    executableName: "lore-desktop",
    extraFiles: LICENSE_FILES_NEXT_TO_EXECUTABLE,
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    installerSidebar: "build/installerSidebar.bmp",
    artifactName: artifactName("win"),
    shortcutName: "${productName}",
    uninstallDisplayName: "${productName}",
    createDesktopShortcut: "always",
    warningsAsErrors: false,
    include: "build/installer.nsh",
  },
  mac: {
    artifactName: artifactName("darwin"),
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    extendInfo: [
      {
        NSCameraUsageDescription:
          "Application requests access to the device's camera.",
      },
      {
        NSMicrophoneUsageDescription:
          "Application requests access to the device's microphone.",
      },
      {
        NSDocumentsFolderUsageDescription:
          "Application requests access to the user's Documents folder.",
      },
      {
        NSDownloadsFolderUsageDescription:
          "Application requests access to the user's Downloads folder.",
      },
    ],
    // electron-builder places Electron's own license files next to the exe on
    // Windows and Linux but drops them on macOS (electron-builder#9407). Copy
    // them from the installed Electron, under the names Windows uses.
    extraResources: [
      { from: `${ELECTRON_DIST}/LICENSE`, to: "LICENSE.electron.txt" },
      {
        from: `${ELECTRON_DIST}/LICENSES.chromium.html`,
        to: "LICENSES.chromium.html",
      },
    ],
  },
  dmg: {
    artifactName: artifactName("darwin"),
  },
  linux: {
    icon: "build/icons",
    target: ENABLE_FLATPAK ? ["flatpak"] : ["AppImage", "snap", "deb"],
    maintainer: "epicgames.com",
    category: "Utility",
    desktop: {
      entry: {
        StartupWMClass: "Lore Desktop",
      },
    },
    extraFiles: LICENSE_FILES_NEXT_TO_EXECUTABLE,
  },
  appImage: {
    artifactName: artifactName("linux"),
  },
  snap: {
    artifactName: artifactName("linux"),
  },
  deb: {
    artifactName: artifactName("linux"),
    compression: "gz",
  },
  // Runtime/base 24.08 must match what the CI flatpak-builder image has
  // preinstalled (electron-builder's defaults are the EOL 20.08). publish: null
  // disables electron-builder publishing for this target even under
  // --publish=always — electron-builder has no Flathub provider, and CI stages
  // the .flatpak to its own artifact storage itself.
  flatpak: {
    artifactName: artifactName("linux"),
    runtimeVersion: "24.08",
    baseVersion: "24.08",
    publish: null,
  },
  beforePack: "scripts/beforePack.js",
  afterPack: "scripts/afterPack.js",
  // Flipped after afterPack and before signing. The app never runs its binary
  // as Node (workers use utilityProcess and worker_threads), never relies on
  // NODE_OPTIONS or NODE_EXTRA_CA_CERTS (Lore traffic goes through the native
  // SDK, updates through Chromium's net stack), and ships its code in app.asar.
  // Electron validates app.asar against an embedded hash only on macOS and
  // Windows, and electron-builder embeds it only there; on Linux the fuse would
  // claim a protection the build lacks. Packaging targets the build platform.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: process.platform !== "linux",
    onlyLoadAppFromAsar: true,
    // Re-signs an unsigned macOS build ad hoc so it launches on Apple silicon.
    resetAdHocDarwinSignature: true,
  },
  npmRebuild: false,
  publish: {
    provider: "generic",
    url: UPDATE_URL,
    channel: publishChannel,
  },
};
