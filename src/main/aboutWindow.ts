// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readFileSync } from "fs";
import path from "path";

import config from "@shared/config";
import { app, BrowserWindow, nativeTheme } from "electron";

import { setWindowKind } from "./observability/windowKinds";
import { openHttpUrlExternally } from "./utils/openExternalLinks";

let aboutWindow: BrowserWindow | null = null;

function getIconDataUrl(): string {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "icon.png")
    : path.join(__dirname, "../../resources/icon.png");
  try {
    const buf = readFileSync(iconPath);
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    return "";
  }
}

export function showAboutWindow(): void {
  if (aboutWindow) {
    aboutWindow.focus();
    return;
  }

  const isDark = nativeTheme.shouldUseDarkColors;
  const bg = isDark ? "#2c2c2e" : "#ececec";
  const fg = isDark ? "#ffffff" : "#000000";
  const fgSub = isDark ? "#98989e" : "#6c6c70";
  const iconSrc = getIconDataUrl();
  const version = app.getVersion();

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    background: ${bg};
    color: ${fg};
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    height: 100vh;
    gap: 8px;
    user-select: none;
    -webkit-app-region: drag;
  }
  img {
    width: 80px;
    height: 80px;
    border-radius: 18px;
    box-shadow: 0 1px 4px rgba(0, 0, 0, ${isDark ? "0.25" : "0.10"});
    border: 1px solid rgba(${isDark ? "255,255,255,0.07" : "0,0,0,0.07"});
    margin-bottom: 6px;
  }
  h1 { font-size: 17px; font-weight: 600; letter-spacing: -0.2px; }
  .sub { font-size: 12px; color: ${fgSub}; }
  a {
    font-size: 13px;
    color: #3B8EF3;
    text-decoration: underline;
    -webkit-app-region: no-drag;
  }
</style>
</head>
<body>
  ${iconSrc ? `<img src="${iconSrc}" alt="">` : ""}
  <h1>Lore Desktop</h1>
  <p class="sub">Version ${version}</p>
  <a href="${config.urls.privacyPolicy}">Privacy Policy</a>
  <p class="sub">Copyright &copy; ${new Date().getFullYear()} epicgames.com</p>
</body>
</html>`;

  aboutWindow = new BrowserWindow({
    width: 340,
    height: 260,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: "About Lore Desktop",
    titleBarStyle: "hiddenInset",
    backgroundColor: bg,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  setWindowKind(aboutWindow, "about");

  aboutWindow.center();

  // Link clicks (and redirects) would navigate the data: page itself; open them externally instead.
  const guard = (event: { preventDefault: () => void }, url: string) => {
    event.preventDefault();
    openHttpUrlExternally(url);
  };
  aboutWindow.webContents.on("will-navigate", guard);
  aboutWindow.webContents.on("will-redirect", guard);

  void aboutWindow.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
  );

  aboutWindow.on("closed", () => {
    aboutWindow = null;
  });
}
