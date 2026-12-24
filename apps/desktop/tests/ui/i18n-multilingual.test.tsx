// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { resetLocaleForTests, setLocaleMode } from "../../src/ui/lib/i18n.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { AppSettingsView, LocaleMode } from "../../src/ui/lib/types.js";
import {
  SUMMARY_FIXTURE,
  installDesktopStub,
  mediaBody,
  okBody,
  overviewBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeSettings(overrides: Partial<AppSettingsView> = {}): AppSettingsView {
  return {
    writeMode: {
      value: "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "审批档",
    },
    themeMode: "dark",
    localeMode: "system",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    ...overrides,
  };
}

function setNavigatorLanguage(lang: string): void {
  Object.defineProperty(navigator, "language", { value: lang, configurable: true, writable: true });
  Object.defineProperty(navigator, "languages", { value: [lang], configurable: true, writable: true });
}

beforeEach(() => {
  setNavigatorLanguage("zh-CN");
  resetLocaleForTests();
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    setNavigatorLanguage("zh-CN");
    resetLocaleForTests();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("CraneFilm Desktop 6-Language Live UI Switching (zh-CN / zh-TW / en / ja / fr / es)", () => {
  it("auto-detects Traditional Chinese, Japanese, French, and Spanish OS locales cleanly on Start page", async () => {
    const cases: Array<{ osLang: string; expectedLang: string; expectedOpenBtn: RegExp }> = [
      { osLang: "zh-TW", expectedLang: "zh-TW", expectedOpenBtn: /開啟專案/u },
      { osLang: "zh-HK", expectedLang: "zh-TW", expectedOpenBtn: /開啟專案/u },
      { osLang: "ja-JP", expectedLang: "ja", expectedOpenBtn: /プロジェクトを開く/u },
      { osLang: "fr-FR", expectedLang: "fr", expectedOpenBtn: /Ouvrir un projet/u },
      { osLang: "es-ES", expectedLang: "es", expectedOpenBtn: /Abrir proyecto/u },
    ];

    for (const tc of cases) {
      cleanup();
      setNavigatorLanguage(tc.osLang);
      resetLocaleForTests();
      installDesktopStub({
        apiRequest: routingApiRequest([
          { method: "GET", path: "/api/settings", respond: () => okBody(makeSettings({ localeMode: "system" })) },
        ]),
      });

      window.location.hash = "#/open";
      render(<App />);

      await waitFor(() => expect(document.documentElement.lang).toBe(tc.expectedLang));
      expect(await screen.findByTestId("open-existing-button")).toHaveTextContent(tc.expectedOpenBtn);
      if (tc.expectedLang === "fr" || tc.expectedLang === "es") {
        const text = screen.getByTestId("start-stage").textContent ?? "";
        expect(text).not.toMatch(/[\u4e00-\u9fff]/u);
      }
    }
  });

  it("switches directly across all 6 locales (en -> zh-TW -> ja -> fr -> es -> zh-CN) via titlebar picker with zero stale remnants", async () => {
    let currentLocale: LocaleMode = "en";
    const saved: LocaleMode[] = [];

    setLocaleMode("en");
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettings({ localeMode: currentLocale })) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: (_m, _p, body) => {
            const patch = body as { localeMode?: LocaleMode };
            if (patch.localeMode) {
              currentLocale = patch.localeMode;
              saved.push(patch.localeMode);
            }
            return okBody(makeSettings({ localeMode: currentLocale }));
          },
        },
      ]),
    });

    window.location.hash = "#/open";
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("open-existing-button")).toHaveTextContent("Open Project"));

    const sequence: Array<{ option: LocaleMode; lang: string; openBtn: string; checkNoCjk?: boolean }> = [
      { option: "zh-TW", lang: "zh-TW", openBtn: "開啟專案" },
      { option: "ja", lang: "ja", openBtn: "プロジェクトを開く" },
      { option: "fr", lang: "fr", openBtn: "Ouvrir un projet", checkNoCjk: true },
      { option: "es", lang: "es", openBtn: "Abrir proyecto", checkNoCjk: true },
      { option: "zh-CN", lang: "zh-CN", openBtn: "打开项目" },
    ];

    for (const step of sequence) {
      fireEvent.click(screen.getByTestId("titlebar-locale-toggle"));
      const menu = await screen.findByTestId("titlebar-locale-toggle-menu");
      const item = menu.querySelector<HTMLButtonElement>(`[data-locale-option="${step.option}"]`);
      expect(item).not.toBeNull();
      fireEvent.click(item!);

      await waitFor(() => expect(document.documentElement.lang).toBe(step.lang));
      await waitFor(() => expect(screen.getByTestId("open-existing-button")).toHaveTextContent(step.openBtn));
      if (step.checkNoCjk) {
        expect(screen.getByTestId("start-stage").textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/u);
      }
    }

    expect(saved).toEqual(["zh-TW", "ja", "fr", "es", "zh-CN"]);
  });

  it("translates project workbench shell across all 6 languages including idiomatic zh-TW while preserving user project name and native autonyms", async () => {
    let currentSettings = makeSettings({ localeMode: "zh-CN" });

    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(currentSettings) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: (_m, _p, body) => {
            currentSettings = { ...currentSettings, ...(body as Partial<AppSettingsView>) };
            return okBody(currentSettings);
          },
        },
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
        { method: "GET", path: /^\/api\/proposals/u, respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      ]),
    });

    render(<App />);
    await screen.findByTestId("overview-page");

    // Open Settings and verify all 6 native autonyms + System Default exist
    fireEvent.click(screen.getByTestId("sidebar-settings"));
    const localeGroup = await screen.findByTestId("settings-locale-mode");
    expect(localeGroup).toHaveTextContent("简体中文");
    expect(localeGroup).toHaveTextContent("繁體中文");
    expect(localeGroup).toHaveTextContent("English");
    expect(localeGroup).toHaveTextContent("日本語");
    expect(localeGroup).toHaveTextContent("Français");
    expect(localeGroup).toHaveTextContent("Español");

    // Switch to Traditional Chinese in Settings -> autonyms stay untouched and shell uses idiomatic Taiwan Traditional Chinese!
    fireEvent.click(within(localeGroup).getByRole("radio", { name: /繁體中文/u }));
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-TW"));
    expect(localeGroup).toHaveTextContent("简体中文");
    expect(localeGroup).toHaveTextContent("繁體中文");

    fireEvent.click(screen.getByTestId("settings-close"));
    await waitFor(() => expect(screen.queryByTestId("settings-page")).not.toBeInTheDocument());
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("專案總覽");
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("夹具项目");

    const stepbar = screen.getByTestId("workflow-stepbar");
    expect(stepbar.querySelector('[data-step="images"]')).toHaveAttribute("aria-label", "關鍵影格生成");
    expect(stepbar.querySelector('[data-step="videos"]')).toHaveAttribute("aria-label", "影片生成");

    // Switch via Sidebar picker directly to French, Japanese, Spanish
    fireEvent.click(screen.getByTestId("sidebar-locale-toggle"));
    const frBtn = (await screen.findByTestId("sidebar-locale-toggle-menu")).querySelector<HTMLButtonElement>('[data-locale-option="fr"]');
    fireEvent.click(frBtn!);
    await waitFor(() => expect(document.documentElement.lang).toBe("fr"));
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("夹具项目");

    fireEvent.click(screen.getByTestId("sidebar-locale-toggle"));
    const jaBtn = (await screen.findByTestId("sidebar-locale-toggle-menu")).querySelector<HTMLButtonElement>('[data-locale-option="ja"]');
    fireEvent.click(jaBtn!);
    await waitFor(() => expect(document.documentElement.lang).toBe("ja"));
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("夹具项目");

    fireEvent.click(screen.getByTestId("sidebar-locale-toggle"));
    const esBtn = (await screen.findByTestId("sidebar-locale-toggle-menu")).querySelector<HTMLButtonElement>('[data-locale-option="es"]');
    fireEvent.click(esBtn!);
    await waitFor(() => expect(document.documentElement.lang).toBe("es"));
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("夹具项目");
  });
});
