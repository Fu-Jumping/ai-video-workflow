// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { LocaleBridge } from "../../src/ui/components/locale-bridge.js";
import { ErrorBoundary } from "../../src/ui/components/ui/error-boundary.js";
import {
  applyDocumentLocale,
  getLocaleMode,
  resetLocaleForTests,
  setLocaleMode,
  translateText,
} from "../../src/ui/lib/i18n.js";
import type { StructureReceipt } from "../../src/ui/lib/workbench-contracts.js";
import { StructureReceiptView } from "../../src/ui/pages/workbench/structure-edit/structure-receipt.js";
import type { StructureEditorController } from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import { errorBody, installDesktopStub, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, "../..");

function setNavigatorLanguage(lang: string, langs?: string[]): void {
  Object.defineProperty(navigator, "language", { value: lang, configurable: true, writable: true });
  Object.defineProperty(navigator, "languages", { value: langs ?? [lang], configurable: true, writable: true });
}

function ThrowingChild({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error("boom-i18n-runtime");
  }
  return <div data-testid="healthy-child">ok</div>;
}

function makeRestoreReceipt(): StructureReceipt {
  const digest = "a".repeat(64);
  return {
    schemaVersion: 1,
    id: "11111111-1111-4111-8111-111111111111",
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:01:00.000Z",
    fingerprint: digest,
    confirmationScope: ["02_分镜脚本/EP01/Shot-01.md"],
    backupDirectory: ".avw/backups/11111111",
    status: "rolled-back",
    files: [
      {
        relPath: "02_分镜脚本/EP01/Shot-01.md",
        action: "update",
        beforeSha256: digest,
        afterSha256: digest,
        status: "written",
      },
    ],
    restore: {
      at: "2026-12-26T00:02:00.000Z",
      status: "success",
      files: [
        {
          relPath: "02_分镜脚本/EP01/Shot-01.md",
          status: "restored",
        },
      ],
    },
    impact: {
      affectedNodes: ["shot:EP01/Shot-01"],
      needsRecheck: [],
    },
  };
}

function makeReceiptController(receipt: StructureReceipt): StructureEditorController {
  return {
    shotId: "Shot-01",
    shotLabel: "Shot-01",
    open: true,
    readOnly: false,
    toggleOpen: () => undefined,
    stage: "success",
    tone: "success",
    statusText: "已恢复",
    statusDetail: "",
    snapshot: null,
    draft: null,
    draftAvailable: false,
    preview: null,
    receipt,
    form: {
      action: "rename",
      targetId: "",
      name: "",
      settings: "",
      context: "",
      content: "",
      targetShotId: "",
      position: 1,
    },
    updateForm: () => undefined,
    setAction: () => undefined,
    setTargetId: () => undefined,
    shotNode: null,
    targets: [],
    boards: [],
    moveTargets: [],
    nodesById: new Map(),
    canPreview: false,
    canWrite: false,
    canRestore: false,
    restorable: false,
    busy: false,
    error: null,
    loadError: null,
    confirmed: false,
    setConfirmed: () => undefined,
    restoreConfirmed: false,
    setRestoreConfirmed: () => undefined,
    previewOperation: async () => undefined,
    applyPreview: async () => undefined,
    restoreReceipt: async () => undefined,
    recoverDraft: async () => undefined,
    retryLoad: () => undefined,
  };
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

describe("Stage 3 P2 i18n runtime fixes (U-172, U-173)", () => {
  it("U-172: applies initial document locale before render and aligns Electron empty-OS fallback to en", () => {
    setNavigatorLanguage("en-US");
    document.documentElement.lang = "zh-CN";
    document.documentElement.dataset.locale = "zh-CN";

    expect(getLocaleMode()).toBe("system");
    const effective = applyDocumentLocale(getLocaleMode());
    expect(effective).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dataset.locale).toBe("en");

    const mainSource = readFileSync(path.join(DESKTOP_ROOT, "src/ui/main.tsx"), "utf8");
    const applyIdx = mainSource.indexOf("applyDocumentLocale(getLocaleMode())");
    const renderIdx = mainSource.indexOf("createRoot(container).render(");
    expect(applyIdx).toBeGreaterThan(-1);
    expect(renderIdx).toBeGreaterThan(applyIdx);

    const electronAppSource = readFileSync(path.join(DESKTOP_ROOT, "electron/app.ts"), "utf8");
    const fnMatch = electronAppSource.match(/function readElectronPreferredLanguages\(\): string\[\] \{[\s\S]*?\n\}/u);
    expect(fnMatch?.[0]).toBeDefined();
    expect(fnMatch?.[0]).toContain('langs.length > 0 ? langs : ["en"]');
    expect(fnMatch?.[0]).not.toContain('["zh-CN"]');
  });

  it("U-172: binds languagechange listener and applies OS locale even when GET /api/settings fails", async () => {
    setNavigatorLanguage("en-US");
    document.documentElement.lang = "zh-CN";

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/settings",
          respond: () => ({ status: 500, body: errorBody("SETTINGS_UNAVAILABLE", "settings offline") }),
        },
      ]),
    });

    window.location.hash = "#/open";
    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(document.documentElement.dataset.locale).toBe("en");
    });

    // OS language switches dynamically while in fallback system mode
    act(() => {
      setNavigatorLanguage("ja-JP");
      window.dispatchEvent(new Event("languagechange"));
    });

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("ja");
      expect(document.documentElement.dataset.locale).toBe("ja");
    });

    // Unmounting must detach the languagechange listener
    unmount();
    act(() => {
      setNavigatorLanguage("fr-FR");
      window.dispatchEvent(new Event("languagechange"));
    });
    expect(document.documentElement.lang).toBe("ja");
  });

  it("U-172: late GET /api/settings failure does not clobber a manual locale selection made while loading", async () => {
    setNavigatorLanguage("en-US");

    let rejectSettings!: (reason?: unknown) => void;
    const deferredSettings = new Promise<never>((_resolve, reject) => {
      rejectSettings = reject;
    });

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath === "/api/settings") {
          return deferredSettings;
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
    });

    window.location.hash = "#/open";
    render(<App />);

    act(() => {
      setLocaleMode("fr");
    });
    await waitFor(() => expect(document.documentElement.lang).toBe("fr"));

    await act(async () => {
      rejectSettings(new Error("settings fetch failed"));
      await Promise.resolve();
    });

    expect(document.documentElement.lang).toBe("fr");
    expect(document.documentElement.dataset.locale).toBe("fr");
  });

  it("U-173: ErrorBoundary re-renders fallback copy live on locale changes and cleans up on unmount", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setLocaleMode("zh-CN");

    const { unmount } = render(
      <LocaleBridge>
        <ErrorBoundary onGoHome={() => undefined}>
          <ThrowingChild shouldThrow />
        </ErrorBoundary>
      </LocaleBridge>,
    );

    const fallback = screen.getByTestId("error-boundary-fallback");
    expect(fallback).toHaveAttribute("data-i18n-skip", "true");
    expect(fallback).toHaveTextContent("页面显示出现异常");
    expect(screen.getByTestId("error-boundary-retry")).toHaveTextContent("重试");
    expect(screen.getByTestId("error-boundary-home")).toHaveTextContent("返回主页");
    expect(screen.getByTestId("error-boundary-details")).toHaveTextContent("查看详情");

    act(() => {
      setLocaleMode("en");
    });
    await waitFor(() => expect(screen.getByTestId("error-boundary-fallback")).toHaveTextContent("Page Display Error"));
    expect(screen.getByTestId("error-boundary-retry")).toHaveTextContent("Retry");
    expect(screen.getByTestId("error-boundary-home")).toHaveTextContent("Back to Home");
    expect(screen.getByTestId("error-boundary-details")).toHaveTextContent("Show Details");

    act(() => {
      setLocaleMode("ja");
    });
    await waitFor(() =>
      expect(screen.getByTestId("error-boundary-fallback")).toHaveTextContent("ページの表示でエラーが発生しました"),
    );
    expect(screen.getByTestId("error-boundary-retry")).toHaveTextContent("再試行");

    act(() => {
      setLocaleMode("zh-CN");
    });
    await waitFor(() => expect(screen.getByTestId("error-boundary-fallback")).toHaveTextContent("页面显示出现异常"));

    errorSpy.mockClear();
    unmount();
    act(() => {
      setLocaleMode("fr");
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("U-173: StructureReceiptView localizes restore action label without hardcoded English '· restore ·'", async () => {
    const controller = makeReceiptController(makeRestoreReceipt());
    setLocaleMode("zh-CN");

    const { container } = render(
      <LocaleBridge>
        <StructureReceiptView controller={controller} />
      </LocaleBridge>,
    );

    const techList = container.querySelector(".structure-edit__technical-list");
    expect(techList).not.toBeNull();
    expect(techList?.textContent).not.toContain("· restore ·");
    const restoreSpan = techList?.querySelector("span");
    expect(restoreSpan).not.toBeNull();
    expect(restoreSpan).toHaveTextContent("恢复");

    act(() => {
      setLocaleMode("en");
    });
    await waitFor(() => expect(restoreSpan).toHaveTextContent("Restore"));
    expect(techList?.textContent).not.toContain("· restore ·");

    for (const locale of ["ja", "fr", "es", "zh-TW"] as const) {
      const expected = translateText("恢复", locale);
      if (locale !== "zh-TW") {
        expect(expected).not.toBe("恢复");
      }
      act(() => {
        setLocaleMode(locale);
      });
      await waitFor(() => expect(restoreSpan).toHaveTextContent(expected));
      expect(techList?.textContent).not.toContain("· restore ·");
    }

    act(() => {
      setLocaleMode("zh-CN");
    });
    await waitFor(() => expect(restoreSpan).toHaveTextContent("恢复"));
  });
});
