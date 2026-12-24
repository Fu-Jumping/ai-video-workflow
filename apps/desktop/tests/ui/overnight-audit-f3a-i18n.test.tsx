// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import { LOCALE_CATALOGS, translateUiText } from "../../src/shared/i18n/engine.js";
import { formatDurationLocalized, formatMessage } from "../../src/shared/i18n/formatter.js";
import { matchLanguageTag, type ResolvedLocale } from "../../src/shared/i18n/locales.js";
import patternsData from "../../src/shared/i18n/patterns-data.json" with { type: "json" };
import { SHARED_PATTERN_RULES } from "../../src/shared/i18n/patterns.js";
import { LocaleBridge } from "../../src/ui/components/locale-bridge.js";
import { LocalePicker } from "../../src/ui/components/locale-picker.js";
import { resetLocaleForTests, setLocaleMode } from "../../src/ui/lib/i18n.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function synthesizePatternSample(source: string): string {
  let inner = source.replace(/^\^\(\?!\.\*\(\?:：\| · \)\)/u, "").replace(/^\^/u, "").replace(/\$$/u, "");
  let n = 0;
  inner = inner.replace(/\(\?:\\d\+\(\?:\\\.\\d\+\)\?\)|\(\\d\+\(\?:\\\.\\d\+\)\?\)|\(\\d\+\)/gu, "3");
  inner = inner.replace(/\(\\d\+\[a-z\]\*\)/gu, "001a");
  inner = inner.replace(/\(\[\^\\s×）\]\+\)|\(\\S\+\)/gu, "3");
  inner = inner.replace(/\(\(\?:\(\?!：\| · \)\.\)\+\??\)/gu, () => `TOK${++n}`);
  inner = inner.replace(/\(\?:([^()]*)\)\?/gu, "$1");
  inner = inner.replace(/\(\.\+\??\)/gu, () => `TOK${++n}`);
  inner = inner.replace(/\\n/gu, "\n");
  inner = inner.replace(/\\([.+*?^${}()|[\]\\/])/gu, "$1");
  return inner;
}

beforeEach(() => {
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
    resetLocaleForTests();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("Overnight audit F3a — 6-locale i18n engine & catalogs", () => {
  it("D02_i18n_6locale-01: broad patterns do not hijack totals, compound labels, or colon labels", () => {
    expect(translateUiText("共 3 镜", "en")).toBe("3 shots");
    expect(translateUiText("共 1 镜", "en")).toBe("1 shot");
    expect(translateUiText("共 3 个", "en")).toBe("3 total");
    expect(translateUiText("已保存 · 1 张", "en")).toBe("Saved · 1 image");
    expect(translateUiText("草稿 · 1 个", "en")).toBe("Draft · 1 item");
    expect(translateUiText("新建自定义目录：请确认", "en")).toBe("New 自定义目录: 请确认");
    expect(translateUiText("新建自定义目录 · 草稿", "en")).toBe("New 自定义目录 · Draft");
    expect(translateUiText("删除自定义 · 草稿", "en")).toBe("Delete 自定义 · Draft");
    expect(translateUiText("关闭自定义 · 草稿", "en")).toBe("Close 自定义 · Draft");
    expect(translateUiText("2.5 秒", "en")).toBe("2.5 s");
    expect(translateUiText("1 处", "en")).toBe("1 change");
    expect(translateUiText("2 处", "en")).toBe("2 changes");
    expect(translateUiText("1 字", "en")).toBe("1 char");
    expect(translateUiText("2 字", "en")).toBe("2 chars");
  });

  it("D02_i18n_6locale-02: compileTuple preserves long numeric IDs and leading zeros while keeping plurals", () => {
    const taskMessage =
      "任务在提交平台后被取消跟踪（平台任务 7482910384756192837）。平台侧任务将继续运行，本端不再轮询与下载、不归档素材；如需结果请重新发起生成。";
    expect(translateUiText(taskMessage, "en")).toContain("7482910384756192837");
    expect(translateUiText("第 01 镜", "en")).toBe("Shot 01");
    expect(translateUiText("1 镜", "en")).toBe("1 shot");
    expect(translateUiText("2 镜", "en")).toBe("2 shots");
  });

  it("D02_i18n_6locale-03: all 5 target catalogs share identical keys and preserve Step 0 filenames verbatim", () => {
    const locales = ["zh-TW", "en", "ja", "fr", "es"] as const;
    const baselineKeys = Object.keys(LOCALE_CATALOGS.en).sort();
    const step0Filenames = [
      "00_研究总览.md",
      "01_资料索引.md",
      "02_摘录卡片.md",
      "03_主题归纳.md",
      "04_创作简报.md",
    ];
    for (const locale of locales) {
      const catalog = LOCALE_CATALOGS[locale];
      expect(Object.keys(catalog).sort()).toEqual(baselineKeys);
      for (const filename of step0Filenames) {
        expect(catalog[filename]).toBe(filename);
      }
    }
  });

  it("D02_i18n_6locale-04: LocalePicker scopes keys, respects modals, closes on Tab/focusout, and restores focus", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "PUT", path: "/api/settings", respond: () => okBody({}) },
      ]),
    });
    const externalEscape = vi.fn();

    render(
      <div onKeyDown={(e) => { if (e.key === "Escape") externalEscape(); }}>
        <LocalePicker placement="titlebar" testId="picker-test" />
        <textarea data-testid="other-textarea" />
      </div>,
    );

    const trigger = screen.getByTestId("picker-test");
    const textarea = screen.getByTestId("other-textarea");

    // 1. Open picker, leave via focusout to textarea -> closes, external ArrowDown/Escape unaffected
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByTestId("picker-test-menu")).toBeInTheDocument();

    fireEvent.focusOut(trigger, { relatedTarget: textarea });
    textarea.focus();
    await waitFor(() => expect(screen.queryByTestId("picker-test-menu")).not.toBeInTheDocument());

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(document.activeElement).toBe(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(externalEscape).toHaveBeenCalledTimes(1);

    // 2. Open picker and press Tab -> closes menu
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByTestId("picker-test-menu")).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "Tab" });
    await waitFor(() => expect(screen.queryByTestId("picker-test-menu")).not.toBeInTheDocument());

    // 3. When an unrelated modal dialog is open, Escape inside wrapper is not swallowed
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      externalEscape.mockClear();
      fireEvent.click(trigger);
      expect(screen.getByTestId("picker-test-menu")).toBeInTheDocument();
      fireEvent.keyDown(trigger, { key: "Escape" });
      expect(externalEscape).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("picker-test-menu")).toBeInTheDocument();
    } finally {
      modal.remove();
    }

    // 4. ArrowDown to English option and select -> menu closes and focus returns to trigger
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toHaveAttribute("data-locale-option", "en");
    fireEvent.click(document.activeElement!);

    await waitFor(() => expect(screen.queryByTestId("picker-test-menu")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(trigger);
  });

  it("D02_i18n_6locale-05: LocaleBridge updates split singular/plural counter suffixes on sibling changes", async () => {
    setLocaleMode("en");
    const { rerender } = render(
      <LocaleBridge>
        <span data-testid="counter">{2} 场</span>
        <span data-testid="wrapped-counter">
          <span>{2}</span> 场
        </span>
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("counter")).toHaveTextContent("2 scenes"));
    expect(screen.getByTestId("wrapped-counter")).toHaveTextContent("2 scenes");

    rerender(
      <LocaleBridge>
        <span data-testid="counter">{1} 场</span>
        <span data-testid="wrapped-counter">
          <span>{1}</span> 场
        </span>
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("counter")).toHaveTextContent("1 scene"));
    await waitFor(() => expect(screen.getByTestId("wrapped-counter")).toHaveTextContent("1 scene"));

    rerender(
      <LocaleBridge>
        <span data-testid="counter">{2} 场</span>
        <span data-testid="wrapped-counter">
          <span>{2}</span> 场
        </span>
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("counter")).toHaveTextContent("2 scenes"));

    cleanup();
    setLocaleMode("fr");
    const frView = render(
      <LocaleBridge>
        <span data-testid="fr-counter">{0} 场</span>
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("fr-counter")).toHaveTextContent("0 scène"));

    frView.rerender(
      <LocaleBridge>
        <span data-testid="fr-counter">{2} 场</span>
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("fr-counter")).toHaveTextContent("2 scènes"));
  });

  it("D02_i18n_6locale-06: LocaleBridge skips empty, plaintext-only, and uppercase contenteditable regions", async () => {
    setLocaleMode("en");
    const setCe = (value: string) => (el: HTMLDivElement | null): void => {
      if (el) el.setAttribute("contenteditable", value);
    };
    render(
      <LocaleBridge>
        <div data-testid="ce-empty" ref={setCe("")}>
          保存
        </div>
        <div data-testid="ce-plain" ref={setCe("plaintext-only")}>
          保存
        </div>
        <div data-testid="ce-upper" ref={setCe("TRUE")}>
          保存
        </div>
        <span data-testid="ce-normal">保存</span>
      </LocaleBridge>,
    );

    await waitFor(() => expect(screen.getByTestId("ce-normal")).toHaveTextContent("Save"));
    expect(screen.getByTestId("ce-empty")).toHaveAttribute("contenteditable", "");
    expect(screen.getByTestId("ce-plain")).toHaveAttribute("contenteditable", "plaintext-only");
    expect(screen.getByTestId("ce-upper")).toHaveAttribute("contenteditable", "TRUE");
    expect(screen.getByTestId("ce-empty")).toHaveTextContent("保存");
    expect(screen.getByTestId("ce-plain")).toHaveTextContent("保存");
    expect(screen.getByTestId("ce-upper")).toHaveTextContent("保存");
  });

  it("D02_i18n_6locale-07: resolvePluralBlocks avoids $ replacement expansion and empty/boolean/null coercion", () => {
    const enTpl = "prefix {n, plural, =0 {zero} =1 {exact-one} one {# shot} other {# shots}}";
    const frTpl = "préfixe {n, plural, =0 {aucun} one {# plan} other {# plans}}";

    expect(formatMessage(enTpl, { n: "$&" }, "en")).toBe("prefix $& shots");
    expect(formatMessage(enTpl, { n: "$`" }, "en")).toBe("prefix $` shots");
    expect(formatMessage(enTpl, { n: "$$" }, "en")).toBe("prefix $$ shots");
    expect(formatMessage(frTpl, { n: "$&" }, "fr")).toBe("préfixe $& plans");

    expect(formatMessage(enTpl, { n: "" }, "en")).toBe("prefix  shots");
    expect(formatMessage(enTpl, { n: "   " }, "en")).toBe("prefix     shots");
    expect(formatMessage(enTpl, { n: false }, "en")).toBe("prefix false shots");
    expect(formatMessage(enTpl, { n: true }, "en")).toBe("prefix true shots");
    expect(formatMessage(enTpl, { n: null }, "en")).toBe("prefix  shots");
    expect(formatMessage(frTpl, { n: "" }, "fr")).toBe("préfixe  plans");
    expect(formatMessage(frTpl, { n: "   " }, "fr")).toBe("préfixe     plans");
    expect(formatMessage(enTpl, { n: 0 }, "en")).toBe("prefix zero");
    expect(formatMessage(enTpl, { n: "1" }, "en")).toBe("prefix exact-one");
    expect(formatMessage(frTpl, { n: "0" }, "fr")).toBe("préfixe aucun");
  });

  it("D02_i18n_6locale-08: formatDurationLocalized localizes sub-second labels across all 6 locales", () => {
    const start = "2026-12-25T00:00:00.000Z";
    const end = "2026-12-25T00:00:00.500Z";
    const expected: Record<ResolvedLocale, string> = {
      "zh-CN": "< 1 秒",
      "zh-TW": "< 1 秒",
      en: "< 1s",
      ja: "< 1秒",
      fr: "< 1 s",
      es: "< 1 s",
    };
    for (const [locale, label] of Object.entries(expected) as Array<[ResolvedLocale, string]>) {
      expect(formatDurationLocalized(start, end, locale)).toBe(label);
    }
  });

  it("D02_i18n_6locale-09: pattern table has no shadowed data rules, preserves Shot IDs, and uses zh-TW 則", () => {
    const dataStart = SHARED_PATTERN_RULES.findIndex((r) => r.id.startsWith("pat-"));
    const dataCount = (patternsData as unknown as readonly (readonly unknown[])[]).length;
    expect(dataStart).toBeGreaterThan(0);

    for (let i = dataStart; i < dataStart + dataCount; i += 1) {
      const rule = SHARED_PATTERN_RULES[i]!;
      const sample = synthesizePatternSample(rule.pattern.source);
      expect(rule.pattern.test(sample), `sample ${JSON.stringify(sample)} should match ${rule.id}`).toBe(true);
      for (let j = 0; j < i; j += 1) {
        const earlier = SHARED_PATTERN_RULES[j]!;
        expect(
          earlier.pattern.test(sample),
          `${rule.id} (${rule.pattern.source}) shadowed by ${earlier.id} (${earlier.pattern.source})`,
        ).toBe(false);
      }
    }

    expect(translateUiText("镜头-01", "en")).toBe("Shot-01");
    expect(translateUiText("镜头-001", "zh-TW")).toBe("鏡頭-001");
    expect(translateUiText("镜头-001a", "en")).toBe("Shot-001a");
    expect(translateUiText("镜头-001a", "ja")).toBe("カット-001a");
    expect(translateUiText("镜头-001a", "fr")).toBe("Plan-001a");
    expect(translateUiText("镜头-001a", "es")).toBe("Plano-001a");
    expect(translateUiText("重新加载发布物料失败", "zh-TW")).toBe("重新載入發布素材失敗");
    expect(translateUiText("正在保存中，选择「不保存」将停止更新本地状态，但已发出的保存请求可能已写入磁盘。", "zh-TW")).toContain("磁碟");
    expect(translateUiText("授权快照指纹校验失败，请重新预览并授权。", "zh-TW")).toBe("授權快照指紋驗證失敗，請重新預覽並授權。");
    expect(translateUiText("已撤回", "zh-TW")).toBe("已撤銷");
    expect(translateUiText("迭代落盘失败：E_IO", "zh-TW")).toBe("迭代寫入失敗：E_IO");
    expect(translateUiText("3 条", "zh-TW")).toBe("3 則");
    expect(translateUiText(" 3 条", "zh-TW")).toBe(" 3 則");
    expect(translateUiText(" 条", "zh-TW")).toBe(" 則");
  });

  it("D02_i18n_6locale-10: matchLanguageTag prioritizes BCP-47 script subtags over region subtags", () => {
    expect(matchLanguageTag("zh-Hans-TW")).toBe("zh-CN");
    expect(matchLanguageTag("zh-Hans-HK")).toBe("zh-CN");
    expect(matchLanguageTag("zh-Hant-SG")).toBe("zh-TW");
    expect(matchLanguageTag("zh-Hant-CN")).toBe("zh-TW");
    expect(matchLanguageTag("zh-TW")).toBe("zh-TW");
    expect(matchLanguageTag("zh-CN")).toBe("zh-CN");
  });

  it("D02_i18n_6locale-11: LocalePicker emits isolated avw-locale-save-error events and ignores stale failures", async () => {
    const themeEvents: Array<string | null> = [];
    const localeEvents: Array<string | null> = [];
    const onTheme = (event: Event): void => {
      themeEvents.push((event as CustomEvent<{ message?: string | null }>).detail?.message ?? null);
    };
    const onLocale = (event: Event): void => {
      localeEvents.push((event as CustomEvent<{ message?: string | null }>).detail?.message ?? null);
    };
    window.addEventListener("avw-theme-save-error", onTheme);
    window.addEventListener("avw-locale-save-error", onLocale);

    let callCount = 0;
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: () => void;

    installDesktopStub({
      apiRequest: vi.fn((): Promise<ApiRequestResult> => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<ApiRequestResult>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        if (callCount === 2) {
          return new Promise<ApiRequestResult>((resolve) => {
            resolveSecond = () => resolve(okBody({}));
          });
        }
        return Promise.resolve<ApiRequestResult>({
          status: 500,
          body: { ok: false, error: { code: "E_DISK", message: "disk full" } },
        });
      }),
    });

    try {
      render(<LocalePicker placement="titlebar" testId="picker-err" />);

      // Start save #1 (will reject late after save #2 starts)
      fireEvent.click(screen.getByTestId("picker-err"));
      fireEvent.click(screen.getByTestId("picker-err-menu").querySelector<HTMLButtonElement>('[data-locale-option="en"]')!);

      // Start save #2 (succeeds)
      fireEvent.click(screen.getByTestId("picker-err"));
      fireEvent.click(screen.getByTestId("picker-err-menu").querySelector<HTMLButtonElement>('[data-locale-option="ja"]')!);

      // Late rejection of save #1 must be ignored
      rejectFirst(new Error("stale failure"));
      resolveSecond();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(themeEvents).toEqual([]);
      expect(localeEvents).toEqual([null, null]);

      // Save #3 fails cleanly -> emits only avw-locale-save-error
      fireEvent.click(screen.getByTestId("picker-err"));
      fireEvent.click(screen.getByTestId("picker-err-menu").querySelector<HTMLButtonElement>('[data-locale-option="fr"]')!);

      await waitFor(() => expect(localeEvents.length).toBe(4));
      expect(localeEvents[2]).toBeNull();
      expect(localeEvents[3]).toContain("语言设置未保存");
      expect(localeEvents[3]).toContain("disk full");
      expect(themeEvents).toEqual([]);
    } finally {
      window.removeEventListener("avw-theme-save-error", onTheme);
      window.removeEventListener("avw-locale-save-error", onLocale);
    }
  });
});
