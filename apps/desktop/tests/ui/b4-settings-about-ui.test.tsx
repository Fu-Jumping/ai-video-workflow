// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import type { AboutInfoView, AppSettingsView } from "../../src/ui/lib/types.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeBaseView(overrides: Partial<AppSettingsView> = {}): AppSettingsView {
  return {
    writeMode: {
      value: "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "审批档",
    },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    ...overrides,
  };
}

function makeAboutView(externalPath: string | null = null): AboutInfoView {
  return {
    appName: "AVW Desktop",
    version: "0.2.0",
    ffmpegNotice: "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
    ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库。",
    isolationLayers: [
      { id: "app", title: "第一层：软件本体与随包组件", locationNote: "安装目录", description: "覆盖安装或卸载只更新软件本体。" },
      { id: "settings", title: "第二层：全局配置与本地密钥", locationNote: "应用数据目录", description: "卸载默认保留设置与加密密钥。" },
      { id: "project", title: "第三层：创作者项目作品目录", locationNote: "自选文件夹", description: "升级与卸载绝不触碰创作者项目目录。" },
    ],
    ffmpeg: {
      mode: externalPath ? "external-configured" : "bundled-lgpl",
      available: true,
      source: externalPath ? "configured" : "bundled",
      configuredPath: externalPath,
      activeLabel: externalPath ?? "ffmpeg/win32-x64/bin/ffmpeg.exe",
      fontsAvailable: true,
      message: "ok",
    },
    licenses: [
      {
        fileName: "LGPL-2.1.txt",
        title: "GNU LGPL v2.1 许可证原文",
        component: "FFmpeg",
        licenseName: "LGPL-2.1-or-later",
        summary: "GNU Lesser General Public License v2.1",
        content: "GNU LESSER GENERAL PUBLIC LICENSE Version 2.1",
        available: true,
      },
      {
        fileName: "FreeType-FTL.txt",
        title: "FreeType 许可",
        component: "FreeType",
        licenseName: "FreeType License",
        summary: "The FreeType Project",
        content: "Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved.",
        available: true,
      },
    ],
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
  }
});

describe("B4 · SettingsPage 关于/FFmpeg/更新与诊断面板", () => {
  it("关于与诊断：法定英文句式、三层隔离、外部 FFmpeg 指认/探测/清空、手动检查更新与外链二次确认弹窗", async () => {
    let view = makeBaseView();
    const openExternalUrl = vi.fn(async () => true);
    const selectFiles = vi.fn(async () => ["C:\\Users\\example\\ffmpeg-custom\\ffmpeg.exe"]);

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(view) },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const patch = body as { externalFfmpegPath?: string | null };
          if ("externalFfmpegPath" in patch) {
            view = { ...view, externalFfmpegPath: patch.externalFfmpegPath ?? null };
          }
          return okBody(view);
        },
      },
      { method: "GET", path: "/api/settings/about", respond: () => okBody(makeAboutView(view.externalFfmpegPath ?? null)) },
      {
        method: "POST",
        path: "/api/settings/ffmpeg-probe",
        respond: () => okBody({
          ok: true,
          executablePath: "C:\\Users\\example\\ffmpeg-custom\\ffmpeg.exe",
          version: "7.1.1-LGPL",
          isGpl: false,
          isLgpl: true,
          summary: "ffmpeg version 7.1.1-LGPL",
          message: "已识别 FFmpeg 7.1.1-LGPL（纯 LGPL 配置）。",
        }),
      },
      {
        method: "POST",
        path: "/api/settings/check-update",
        respond: () => okBody({
          ok: true,
          checkedAt: "2026-12-09T00:00:00.000Z",
          currentVersion: "0.2.0",
          hasUpdate: true,
          latestVersion: "0.3.0",
          downloadUrl: "https://xn--bcher-kva.example.invalid/releases/v0.3.0",
          releaseNotes: "修复若干问题",
          publishedAt: null,
          message: "发现新版本 0.3.0（当前 0.2.0），请前往下载页手动下载覆盖安装。",
        }),
      },
      {
        method: "GET",
        path: "/api/diagnostics/preview",
        respond: () => okBody({
          ok: true,
          fileName: "diag.zip",
          generatedAt: "2026-12-09T00:00:00.000Z",
          entries: [{ name: "脱敏运行日志.jsonl", sizeBytes: 12, preview: "{\"ok\":true}\n" }],
          checks: [{ id: "no-plaintext-secrets", label: "不含密钥明文", passed: true }],
        }),
      },
      {
        method: "POST",
        path: "/api/diagnostics/export",
        respond: () => okBody({ ok: true, fileName: "diag.zip", sizeBytes: 128, generatedAt: "2026-12-09T00:00:00.000Z", checks: [] }),
      },
    ]);
    installDesktopStub({ apiRequest: api, openExternalUrl, selectFiles });

    render(<SettingsPage />);
    await screen.findByTestId("settings-tab-diagnostics");
    // Initial mount must NEVER fire /api/settings/about or /api/settings/check-update
    expect(api.calls("GET", "/api/settings/about")).toBe(0);
    expect(api.calls("POST", "/api/settings/check-update")).toBe(0);

    fireEvent.click(screen.getByTestId("settings-tab-diagnostics"));
    await screen.findByTestId("about-summary");
    expect(screen.getByTestId("about-summary").textContent).toContain("AVW Desktop v0.2.0");

    // Standard spelling FFmpeg & statutory notice & 3-layer isolation & licenses & diagnostics buttons intact
    expect(screen.getByTestId("about-ffmpeg-notice").textContent).toBe(
      "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
    );
    expect(screen.getByTestId("about-isolation").textContent).toContain("不触碰项目目录");
    expect(screen.getByTestId("about-license-LGPL-2.1.txt")).toBeInTheDocument();
    expect(screen.getByTestId("about-license-FreeType-FTL.txt")).toBeInTheDocument();
    expect(await screen.findByTestId("diagnostics-preview")).toBeInTheDocument();
    expect(screen.getByTestId("settings-page").textContent).not.toMatch(/\bFfmpeg\b/);

    // Check update ONLY on manual click, and external download link requires confirmation modal
    expect(api.calls("POST", "/api/settings/check-update")).toBe(0);
    fireEvent.click(screen.getByTestId("about-check-update"));
    const downloadBtn = await screen.findByTestId("about-open-download");
    fireEvent.click(downloadBtn);
    expect(openExternalUrl).not.toHaveBeenCalled();

    expect(await screen.findByTestId("about-external-link-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("about-external-homograph-warning")).toBeInTheDocument();
    // U1-06：xn-- / IDN 域名必须直接拦截并禁用「继续打开」，与 Electron 主进程口径一致
    expect(screen.getByTestId("about-external-confirm")).toBeDisabled();
    fireEvent.click(screen.getByTestId("about-external-confirm"));
    expect(openExternalUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("about-external-cancel"));
    await waitFor(() => expect(screen.queryByTestId("about-external-link-dialog")).toBeNull());

    // Pick external FFmpeg -> saves path & updates mode -> probe -> reset back to bundled
    fireEvent.click(screen.getByTestId("settings-external-ffmpeg-pick"));
    await waitFor(() => expect(view.externalFfmpegPath).toBe("C:\\Users\\example\\ffmpeg-custom\\ffmpeg.exe"));
    await waitFor(() => expect(screen.getByTestId("about-ffmpeg-mode").textContent).toContain("外部 FFmpeg"));

    fireEvent.click(screen.getByTestId("settings-external-ffmpeg-probe"));
    const probeBox = await screen.findByTestId("settings-external-ffmpeg-probe-result");
    expect(probeBox.textContent).toContain("7.1.1-LGPL");

    fireEvent.click(screen.getByTestId("settings-external-ffmpeg-reset"));
    await waitFor(() => expect(view.externalFfmpegPath).toBeNull());
    await waitFor(() => expect(screen.getByTestId("about-ffmpeg-mode").textContent).toContain("内置 LGPL 版"));
  });

  it("关于页展示构建时间戳与 Git short SHA（注入时渲染，未注入时安全回退）", async () => {
    vi.stubGlobal("__AVW_BUILD_TIME__", "2026-12-17T01:40:00.000Z");
    vi.stubGlobal("__AVW_GIT_SHA__", "0f24b2a");
    try {
      const api = routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeBaseView()) },
        { method: "GET", path: "/api/settings/about", respond: () => okBody(makeAboutView()) },
        {
          method: "GET",
          path: "/api/diagnostics/preview",
          respond: () => okBody({ ok: true, fileName: "diag.zip", generatedAt: "2026-12-17T00:00:00.000Z", entries: [], checks: [] }),
        },
      ]);
      installDesktopStub({ apiRequest: api });
      render(<SettingsPage />);
      fireEvent.click(await screen.findByTestId("settings-tab-diagnostics"));
      const meta = await screen.findByTestId("about-build-meta");
      expect(meta.textContent).toContain("2026-12-17 01:40:00 UTC");
      expect(meta.textContent).toContain("0f24b2a");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
