// @vitest-environment jsdom
// V6-M1 应用设置弹窗契约（桥桩 + 零外呼探针）：
// 1. 弹窗浮在应用之上：底层页面、标题栏、侧栏都不改动，也不重新挂载；
// 2. 宽高固定且不随 tab 切换改变（CSS 静态断言）+ 选中态只用配色、输入框聚焦无蓝框；
// 3. 主侧栏三项（「通用」「生成扩展」「关于与诊断」）各配图标，且不再渲染已退役的外部参考页签；
// 4. 写入档位 / 界面主题 / 默认创作目录均即改即存，失败如实展示；
// 5. 加载失败、关闭按钮 / Esc、无项目与已打开项目浮层行为保持完整。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";

import { App } from "../../src/ui/app.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { navigate } from "../../src/ui/lib/router.js";
import type { AppSettingsView, ThemeMode, WriteMode } from "../../src/ui/lib/types.js";
import {
  SUMMARY_FIXTURE, errorBody, installDesktopStub, mediaBody, okBody,
  overviewBody, resetUiState, routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

/** 哨兵：旧服务端可能带回设置目录绝对路径，页面任何位置都不能显示它。 */
const STORAGE_SENTINEL = path.join(tmpdir(), "avw-settings-ui-sentinel", "settings");

/** 设置样式块是 design/v5/views-settings.css（V5-P1/V6 应用设置样式的唯一来源），
    静态断言直接读它：守住「固定尺寸 / 无蓝框 / 无选中描边 / 无模糊遮罩」。 */
const cssPath = [
  path.resolve(process.cwd(), "src/ui/design/v5/views-settings.css"),
  path.resolve(process.cwd(), "apps/desktop/src/ui/design/v5/views-settings.css"),
].find((candidate) => existsSync(candidate));
if (cssPath === undefined) throw new Error("找不到 design/v5/views-settings.css，无法做设置样式静态断言");
const settingsCss = readFileSync(cssPath, "utf8");
const settingsBlock = settingsCss.slice(Math.max(0, settingsCss.indexOf("V5-P1 设置能力 —— 应用设置浮层")));
function ruleOf(selector: string): string {
  const at = settingsBlock.indexOf(selector);
  expect(at).toBeGreaterThan(0);
  return settingsBlock.slice(at, settingsBlock.indexOf("}", at) + 1);
}

type Route = Parameters<typeof routingApiRequest>[0][number];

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

function makeView(patch: {
  writeModeValue?: WriteMode;
  themeMode?: ThemeMode;
  externalFfmpegPath?: string | null;
  defaultWorkspaceDir?: string | null;
  notes?: string[];
} = {}): AppSettingsView {
  return {
    writeMode: {
      value: patch.writeModeValue ?? "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "来自默认值（审批档）：文件写入必须经提案确认。",
    },
    themeMode: patch.themeMode ?? "dark",
    externalFfmpegPath: patch.externalFfmpegPath ?? null,
    defaultWorkspaceDir: patch.defaultWorkspaceDir ?? null,
    savedAt: null,
    // 故意保留旧字段：模拟旧服务端仍带 directory，页面也必须忽略它。
    storage: { persistent: true, directory: STORAGE_SENTINEL } as unknown as AppSettingsView["storage"],
    notes: patch.notes ?? [],
  };
}

function baseRoutes(initial: AppSettingsView): Route[] {
  let current = initial;
  return [
    { method: "GET", path: "/api/settings", respond: () => okBody(current) },
    {
      method: "PUT",
      path: "/api/settings",
      respond: (_method, _path, body) => {
        const patch = body as {
          writeMode?: WriteMode;
          themeMode?: ThemeMode;
          externalFfmpegPath?: string | null;
          defaultWorkspaceDir?: string | null;
        };
        if (patch.writeMode !== undefined) {
          current = { ...current, writeMode: { ...current.writeMode, value: patch.writeMode, source: "settings" } };
        }
        if (patch.themeMode !== undefined) {
          current = { ...current, themeMode: patch.themeMode };
        }
        if (patch.externalFfmpegPath !== undefined) {
          current = { ...current, externalFfmpegPath: patch.externalFfmpegPath };
        }
        if (patch.defaultWorkspaceDir !== undefined) {
          current = { ...current, defaultWorkspaceDir: patch.defaultWorkspaceDir };
        }
        return okBody(current);
      },
    },
    {
      method: "GET",
      path: "/api/diagnostics/preview",
      respond: () => okBody({ ok: true, fileName: "diag.zip", generatedAt: "2026-12-16T00:00:00.000Z", entries: [], checks: [] }),
    },
  ];
}

function mountDialog(
  routes: Route[],
  opts: { onClose?: () => void; selectDirectory?: Mock } = {},
): ReturnType<typeof routingApiRequest> {
  const api = routingApiRequest(routes);
  installDesktopStub({
    apiRequest: api,
    ...(opts.selectDirectory ? { selectDirectory: opts.selectDirectory } : {}),
  });
  render(<SettingsPage {...(opts.onClose !== undefined ? { onClose: opts.onClose } : {})} />);
  return api;
}

describe("应用设置弹窗 · 信息架构与浮层样式", () => {
  it("弹窗 + 主侧栏三项（各配图标，不含已退役的外部参考页签）+ 不泄露内部存储路径哨兵", async () => {
    mountDialog(baseRoutes(makeView()));

    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    expect(screen.getByTestId("settings-overlay")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "应用设置" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "应用设置" })).toBeInTheDocument();
    await screen.findByTestId("settings-write-mode");

    const expectedTabs = ["general", "generation", "diagnostics"];
    for (const tab of expectedTabs) {
      expect(screen.getByTestId(`settings-tab-${tab}`)).toBeInTheDocument();
      expect(screen.getByTestId(`settings-tab-icon-${tab}`)).toBeInTheDocument();
    }
    const renderedNavTabs = Array.from(
      screen.getByTestId("settings-nav").querySelectorAll<HTMLButtonElement>(".settings-nav__item"),
    ).map((el) => el.dataset.testid);
    expect(renderedNavTabs).toEqual([
      "settings-tab-general",
      "settings-tab-generation",
      "settings-tab-diagnostics",
    ]);
    expect(screen.queryByTestId("settings-tab-extrefs")).toBeNull();
    expect(screen.getByTestId("settings-tab-generation")).toHaveTextContent("生成扩展");
    expect(screen.getByTestId("settings-tab-general")).toHaveAttribute("data-active", "true");
    expect(document.body.textContent ?? "").not.toContain(STORAGE_SENTINEL);
  });

  it("宽高固定放大、选中态不描边、输入框聚焦改灰阶（CSS 静态断言）", () => {
    const dialogRule = ruleOf(".settings-dialog {");
    expect(dialogRule).toMatch(/width:\s*min\(60rem/);
    expect(dialogRule).toMatch(/height:\s*min\(42rem/);
    expect(dialogRule).not.toContain("max-height");

    for (const selector of [
      '.settings-nav__item[data-active="true"]',
      '.settings-choice[data-checked="true"]',
    ]) {
      const rule = ruleOf(selector);
      expect(rule).not.toContain("border");
      expect(rule).not.toContain("outline");
    }
    expect(settingsBlock).not.toContain("--ec-focus-blue");
    expect(ruleOf(".settings-field input:focus,")).not.toContain("--ec-primary");
    expect(ruleOf(".settings-overlay {")).not.toContain("backdrop-filter");
    expect(settingsBlock).not.toContain(".settings-backdrop");
  });

  it("切换三个 tab 时弹窗节点与内联样式都不变（尺寸由 CSS 固定）", async () => {
    mountDialog(baseRoutes(makeView()));
    await screen.findByTestId("settings-write-mode");
    const dialog = screen.getByTestId("settings-page");
    expect(dialog).toHaveClass("settings-dialog");

    for (const tab of ["generation", "diagnostics", "general"]) {
      fireEvent.click(screen.getByTestId(`settings-tab-${tab}`));
      expect(screen.getByTestId("settings-page")).toBe(dialog);
      expect(dialog.getAttribute("style")).toBeNull();
    }
  });
});

describe("应用设置弹窗 · 写入档位、主题、默认创作目录与保存失败", () => {
  it("写入档位切到直写档即改即存并展示警示，切回只读档与界面主题同样即时保存", async () => {
    const api = mountDialog(baseRoutes(makeView()));
    await screen.findByTestId("settings-write-mode");

    expect(screen.getByRole("radio", { name: /审批档/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /直写档/ }));
    expect(screen.getByTestId("settings-write-mode-warning")).toBeInTheDocument();
    await waitFor(() => expect(api.calls("PUT", "/api/settings")).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole("radio", { name: /浅色/ }));
    await waitFor(() => expect(api.calls("PUT", "/api/settings")).toBeGreaterThanOrEqual(2));
  });

  it("默认创作目录支持选择目录与清除，且读写经由 /api/settings", async () => {
    const selectDirectory = vi.fn(async () => "D:\\Creations\\Workshop");
    const api = mountDialog(baseRoutes(makeView()), { selectDirectory });
    await screen.findByTestId("settings-default-workspace");

    expect(screen.getByTestId("settings-default-workspace-value")).toHaveTextContent("未设置");
    fireEvent.click(screen.getByTestId("settings-default-workspace-pick"));
    await waitFor(() => expect(screen.getByTestId("settings-default-workspace-value")).toHaveTextContent("D:\\Creations\\Workshop"));

    fireEvent.click(screen.getByTestId("settings-default-workspace-clear"));
    await waitFor(() => expect(screen.getByTestId("settings-default-workspace-value")).toHaveTextContent("未设置"));
    expect(api.calls("PUT", "/api/settings")).toBe(2);
  });

  it("保存失败时错误如实展示且不吞掉状态", async () => {
    const api = mountDialog([
      { method: "GET", path: "/api/settings", respond: () => okBody(makeView()) },
      { method: "PUT", path: "/api/settings", respond: () => errorBody("save-failed", "写入设置文件失败") },
    ]);
    await screen.findByTestId("settings-write-mode");
    fireEvent.click(screen.getByRole("radio", { name: /直写档/ }));
    const errEl = await screen.findByTestId("settings-error");
    expect(errEl).toHaveTextContent("写入设置文件失败");
    expect(api.calls("PUT", "/api/settings")).toBe(1);
  });
});

describe("应用设置弹窗 · 加载失败、关闭与浮层行为", () => {
  it("读取失败给出可处理提示与重新加载，重试成功后正常渲染", async () => {
    let attempt = 0;
    const api = mountDialog([
      {
        method: "GET",
        path: "/api/settings",
        respond: () => {
          attempt += 1;
          return attempt === 1 ? errorBody("service-unreachable", "本地服务不可达") : okBody(makeView());
        },
      },
    ]);

    await waitFor(() => expect(screen.getByTestId("settings-load-failed")).toHaveTextContent("本地服务不可达"));
    expect(screen.queryByTestId("settings-write-mode")).toBeNull();
    fireEvent.click(screen.getByTestId("settings-reload"));
    await screen.findByTestId("settings-write-mode");
    expect(api.calls("GET", "/api/settings")).toBe(2);
  });

  it("关闭按钮与 Esc 均可关闭设置浮层", async () => {
    const onClose = vi.fn();
    mountDialog(baseRoutes(makeView()), { onClose });
    await screen.findByTestId("settings-write-mode");
    fireEvent.click(screen.getByTestId("settings-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("无项目时也能以弹窗打开：底层仍是打开项目页，标题栏不切换到「设置」", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest(baseRoutes(makeView()), () => okBody({ tasks: [] })),
    });
    window.location.hash = "#/app-settings";
    render(<App />);

    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    await screen.findByTestId("settings-write-mode");
    expect(screen.getByRole("dialog", { name: "应用设置" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "项目导航" })).toBeNull();
    expect(screen.getByTestId("app-titlebar")).not.toHaveTextContent("设置");
    expect(screen.getByRole("heading", { name: "CraneFilm" })).toBeInTheDocument();
    expect(document.querySelector(".settings-backdrop")).toBeNull();
  });

  it("已打开项目时点设置：底层页面节点原样保留，弹窗是同级浮层而非主内容区内容", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";
    installDesktopStub({
      apiRequest: routingApiRequest([
        ...baseRoutes(makeView()),
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
        { method: "GET", path: /^\/api\/proposals/u, respond: () => okBody({ proposals: [] }) },
      ], () => okBody({ tasks: [] })),
    });
    render(<App />);

    const overviewEl = await screen.findByTestId("overview-page");
    await screen.findByTestId("overview-project-name");
    const main = screen.getByTestId("project-shell-page");
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览");

    navigate("app-settings");
    await waitFor(() => expect(screen.getByTestId("settings-page")).toBeInTheDocument(), { timeout: 3000 });

    expect(screen.getByTestId("overview-page")).toBe(overviewEl);
    expect(screen.getByTestId("project-shell-page")).toBe(main);
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览");
    expect(screen.getByTestId("app-titlebar")).not.toHaveTextContent("设置");
    const overlay = screen.getByTestId("settings-overlay");
    const shell = screen.getByTestId("project-shell");
    expect(main.contains(overlay)).toBe(false);
    expect(shell.contains(overlay)).toBe(false);
    expect(overlay.parentElement).toBe(shell.parentElement);
  });

  it("即梦画布列表含多个空标题或同名「未命名画布」时按归一化标题计数并附加区分后缀", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const viewWithDreamina: AppSettingsView = {
      ...makeView(),
      generationExtension: {
        enabled: true,
        provider: "dreamina",
        dreaminaCliPath: null,
        dreaminaProfile: "default",
        libtvAccountBaseUrl: "https://api2.liblib.art",
        libtvCanvasBaseUrl: "https://api.liblib.tv",
        libtvCanvasId: null,
        libtvAllowInsecureLocalHttp: false,
        libtvCredentialsConfigured: false,
      },
    };
    mountDialog([
      ...baseRoutes(viewWithDreamina),
      {
        method: "GET",
        path: "/api/extensions/generation/dreamina/auth",
        respond: () =>
          okBody({
            installed: true,
            cliAvailable: true,
            cliVersion: "1.0.0",
            version: "1.0.0",
            loggedIn: true,
            authenticated: true,
            authRequired: false,
            accountLabel: "测试账号",
            accountIdMasked: "u***1",
            membership: "标准",
            credits: 100,
            message: "已连接即梦",
          }),
      },
      {
        method: "GET",
        path: /^\/api\/extensions\/generation\/dreamina\/canvas/u,
        respond: () =>
          okBody({
            projectOpen: true,
            canvas: { projectId: "cvs-empty-100001", title: "", webUrl: "https://example.invalid/empty-1" },
            items: [
              { projectId: "cvs-empty-100001", title: "", webUrl: "https://example.invalid/empty-1" },
              { projectId: "cvs-empty-200002", title: "   ", webUrl: "https://example.invalid/empty-2" },
              { projectId: "cvs-unique-999999", title: "雨巷分镜主画布", webUrl: "https://example.invalid/unique" },
            ],
            listOk: true,
          }),
      },
    ]);

    fireEvent.click(await screen.findByTestId("settings-tab-generation"));
    const selectEl = (await screen.findByTestId("settings-dreamina-canvas-select")) as HTMLSelectElement;
    const optionTexts = Array.from(selectEl.options).map((option) => option.textContent ?? "");

    expect(optionTexts).toEqual([
      "未命名画布（#100001）",
      "未命名画布（#200002）",
      "雨巷分镜主画布",
    ]);
    expect(screen.getByTestId("settings-dreamina-bound-canvas")).toHaveTextContent("未命名画布（#100001）");
  });
});
