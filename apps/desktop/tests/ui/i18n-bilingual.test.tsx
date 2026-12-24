// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { resetLocaleForTests, resolveEffectiveLocale, setLocaleMode } from "../../src/ui/lib/i18n.js";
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

function setNavigatorLanguage(lang: string, langs?: string[]): void {
  Object.defineProperty(navigator, "language", { value: lang, configurable: true, writable: true });
  Object.defineProperty(navigator, "languages", { value: langs ?? [lang], configurable: true, writable: true });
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

describe("CraneFilm Desktop Multilingual UI (EN/ZH baseline + 6-locale resolution)", () => {
  it("resolves system locale from BCP-47 language tags and preference arrays cleanly", () => {
    expect(resolveEffectiveLocale("system", "en-US")).toBe("en");
    expect(resolveEffectiveLocale("system", "en-GB")).toBe("en");
    expect(resolveEffectiveLocale("system", "ja-JP")).toBe("ja");
    expect(resolveEffectiveLocale("system", "fr-FR")).toBe("fr");
    expect(resolveEffectiveLocale("system", "fr-CA")).toBe("fr");
    expect(resolveEffectiveLocale("system", "es-ES")).toBe("es");
    expect(resolveEffectiveLocale("system", "es-419")).toBe("es");
    expect(resolveEffectiveLocale("system", "zh-CN")).toBe("zh-CN");
    expect(resolveEffectiveLocale("system", "zh-SG")).toBe("zh-CN");
    expect(resolveEffectiveLocale("system", "zh-Hans")).toBe("zh-CN");
    expect(resolveEffectiveLocale("system", "zh-TW")).toBe("zh-TW");
    expect(resolveEffectiveLocale("system", "zh-HK")).toBe("zh-TW");
    expect(resolveEffectiveLocale("system", "zh-Hant")).toBe("zh-TW");
    expect(resolveEffectiveLocale("system", "de-DE")).toBe("en");
    expect(resolveEffectiveLocale("system", ["de-DE", "ja-JP", "en-US"])).toBe("ja");
    expect(resolveEffectiveLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveEffectiveLocale("zh-TW", "en-US")).toBe("zh-TW");
    expect(resolveEffectiveLocale("en", "zh-CN")).toBe("en");
    expect(resolveEffectiveLocale("fr", "zh-CN")).toBe("fr");
  });

  it("auto-follows non-Chinese OS locale on Start page and switches live via titlebar picker", async () => {
    setNavigatorLanguage("en-US");
    resetLocaleForTests();

    const savedPayloads: Array<Record<string, unknown>> = [];
    let currentLocale: LocaleMode = "system";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettings({ localeMode: currentLocale })) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: (_m, _p, body) => {
            const patch = body as { localeMode?: LocaleMode };
            savedPayloads.push(patch);
            if (patch.localeMode) currentLocale = patch.localeMode;
            return okBody(makeSettings({ localeMode: currentLocale }));
          },
        },
      ]),
    });

    window.location.hash = "#/open";
    render(<App />);

    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    expect(await screen.findByTestId("open-create-modal")).toHaveTextContent("New Project");
    expect(screen.getByTestId("open-existing-button")).toHaveTextContent("Open Project");
    expect(screen.getByTestId("recent-projects")).toHaveTextContent("Recent Projects");

    // Open language menu in titlebar and select Simplified Chinese
    fireEvent.click(screen.getByTestId("titlebar-locale-toggle"));
    const menu = await screen.findByTestId("titlebar-locale-toggle-menu");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /简体中文/u }));
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
    await waitFor(() => expect(screen.getByTestId("open-create-modal")).toHaveTextContent("新建项目"));
    expect(screen.getByTestId("open-existing-button")).toHaveTextContent("打开项目");
    expect(savedPayloads.some((p) => p.localeMode === "zh-CN")).toBe(true);
  });

  it("switches language in Settings General tab and translates project shell while preserving user project name", async () => {
    let currentSettings = makeSettings({ localeMode: "zh-CN" });
    const savedPayloads: Array<Record<string, unknown>> = [];

    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(currentSettings) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: (_m, _p, body) => {
            const patch = body as Partial<AppSettingsView>;
            savedPayloads.push(patch as Record<string, unknown>);
            currentSettings = { ...currentSettings, ...patch };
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
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览");

    // Open Settings via sidebar and switch to English
    fireEvent.click(screen.getByTestId("sidebar-settings"));
    const localeGroup = await screen.findByTestId("settings-locale-mode");
    const enRadio = within(localeGroup).getByRole("radio", { name: /English/u });
    fireEvent.click(enRadio);

    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    await waitFor(() => expect(savedPayloads.some((p) => p.localeMode === "en")).toBe(true));

    // Close settings and verify project shell + navigation translated while user project name stays untouched
    fireEvent.click(screen.getByTestId("settings-close"));
    await waitFor(() => expect(screen.queryByTestId("settings-page")).not.toBeInTheDocument());

    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("Overview");
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("夹具项目");

    const sidebar = screen.getByTestId("project-sidebar");
    expect(sidebar.querySelector('[data-nav="overview"]')).toHaveAttribute("aria-label", "Overview");
    expect(sidebar.querySelector('[data-nav="review"]')).toHaveAttribute("aria-label", "Review Queue");
    expect(sidebar.querySelector('[data-nav="generation"]')).toHaveAttribute("aria-label", "Darkroom");
    expect(sidebar.querySelector('[data-nav="library"]')).toHaveAttribute("aria-label", "Asset Library");

    const stepbar = screen.getByTestId("workflow-stepbar");
    expect(stepbar.querySelector('[data-step="planning"]')).toHaveAttribute("aria-label", "Concept & Script");
    expect(stepbar.querySelector('[data-step="storyboard"]')).toHaveAttribute("aria-label", "Storyboard & Shots");
    expect(stepbar.querySelector('[data-step="production"]')).toHaveAttribute("aria-label", "Sequence & Export");

    // Sidebar picker restores Simplified Chinese cleanly
    fireEvent.click(screen.getByTestId("sidebar-locale-toggle"));
    const sideMenu = await screen.findByTestId("sidebar-locale-toggle-menu");
    fireEvent.click(within(sideMenu).getByRole("menuitemradio", { name: /简体中文/u }));
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
    await waitFor(() => expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览"));
    expect(sidebar.querySelector('[data-nav="overview"]')).toHaveAttribute("aria-label", "项目总览");
  });

  it("sets language synchronously via setLocaleMode without leaving stray Chinese chrome on Start page", async () => {
    setLocaleMode("en");
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettings({ localeMode: "en" })) },
      ]),
    });
    window.location.hash = "#/open";
    render(<App />);

    await screen.findByTestId("start-stage");
    await waitFor(() => expect(screen.getByTestId("open-create-modal")).toHaveTextContent("New Project"));
    const stageText = screen.getByTestId("start-stage").textContent ?? "";
    expect(stageText).not.toMatch(/[\u4e00-\u9fff]/u);
  });
});
