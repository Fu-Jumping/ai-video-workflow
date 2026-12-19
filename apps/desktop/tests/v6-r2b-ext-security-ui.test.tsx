// @vitest-environment jsdom
// Batch 2 Line 2B 前端安全交互回归测试：
// 1. F-P1-43: SettingsPage 与 GenerationDispatchModal 所有外链先弹确认框（含 punycode 同形异义字告警）；
// 2. F-P1-24: Dreamina auth/wait 进行中提供「取消等待」按钮并调用 /dreamina/auth/cancel，忽略迟到结果；
// 3. F-P1-25: SettingsPage 切换平台或关闭生成扩展时立即清空未保存的 LibTV 明文凭据输入。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiRequestResult } from "../electron/ipc-contract.js";
import { GenerationDispatchModal } from "../src/ui/components/extensions/generation-dispatch-modal.js";
import type { GenerationExtensionStatusView } from "../src/ui/lib/generation-extension-client.js";
import { setOpenSummary } from "../src/ui/lib/session-store.js";
import type { AppSettingsView, GenerationExtensionSettings } from "../src/ui/lib/types.js";
import { SettingsPage } from "../src/ui/pages/settings-page.js";
import {
  SUMMARY_FIXTURE,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./ui/helpers.js";

function makeExtensionSettings(overrides: Partial<GenerationExtensionSettings> = {}): GenerationExtensionSettings {
  return {
    enabled: true,
    provider: "dreamina",
    dreaminaCliPath: null,
    dreaminaProfile: "default",
    libtvAccountBaseUrl: "https://api2.liblib.art",
    libtvCanvasBaseUrl: "https://api.liblib.tv",
    libtvCanvasId: null,
    libtvAllowInsecureLocalHttp: false,
    libtvCredentialsConfigured: false,
    ...overrides,
  };
}

function makeAppSettingsView(extOverrides: Partial<GenerationExtensionSettings> = {}): AppSettingsView {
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
    generationExtension: makeExtensionSettings(extOverrides),
    savedAt: null,
    storage: { persistent: true },
    notes: [],
  };
}

describe("Batch 2 Line 2B 前端安全交互", () => {
  beforeEach(() => {
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetUiState();
  });

  it("F-P1-24 / F-P1-25 / F-P1-43: 设置页外链二次确认与钓鱼告警、取消等待及切换平台清空 LibTV 明文", async () => {
    let view = makeAppSettingsView({ enabled: true, provider: "dreamina" });
    let resolveWait: ((value: ApiRequestResult) => void) | null = null;
    const openExternalUrl = vi.fn(async () => true);

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(view) },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const patch = (body as { generationExtension?: Partial<GenerationExtensionSettings> }).generationExtension ?? {};
          view = {
            ...view,
            generationExtension: {
              ...(view.generationExtension ?? makeExtensionSettings()),
              ...patch,
            },
          };
          return okBody(view);
        },
      },
      {
        method: "GET",
        path: "/api/extensions/generation/dreamina/auth",
        respond: () =>
          okBody({
            installed: true,
            cliAvailable: true,
            cliVersion: "1.5.4",
            version: "1.5.4",
            loggedIn: false,
            authenticated: false,
            authRequired: true,
            accountLabel: null,
            accountIdMasked: null,
            membership: null,
            credits: null,
            message: "尚未登录即梦账号",
          }),
      },
      {
        method: "GET",
        path: /^\/api\/extensions\/generation\/dreamina\/canvas(?:\?|$)/,
        respond: () =>
          okBody({
            projectOpen: true,
            canvas: {
              projectId: "c-01",
              canvasId: "c-01",
              title: "即梦画布",
              webUrl: "https://xn--jmeng-e4a.jianying.com/ai-tool/canvas/c-01",
            },
            items: [],
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/start",
        respond: () =>
          okBody({
            status: "authorization_required",
            verificationUriComplete: "https://jimeng.jianying.com/oauth?code=WXYZ-1111",
            userCode: "WXYZ-1111",
            deviceCode: "dc-settings-01",
            message: "请完成授权",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/wait",
        respond: () =>
          new Promise((resolve) => {
            resolveWait = resolve;
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/cancel",
        respond: () => okBody({ cancelled: 1 }),
      },
      {
        method: "GET",
        path: "/api/settings/about",
        respond: () =>
          okBody({
            appName: "AVW",
            version: "0.2.0",
            electronVersion: "35",
            chromeVersion: "134",
            nodeVersion: "22",
            platform: "win32",
            arch: "x64",
            ffmpegMode: "bundled",
            ffmpegSource: "bundled",
            ffmpegExecutablePath: null,
            bundledFfmpegAvailable: true,
            licenses: [],
          }),
      },
      { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, items: [] }) },
    ]);
    installDesktopStub({ apiRequest: api, openExternalUrl });

    render(<SettingsPage />);
    fireEvent.click(await screen.findByTestId("settings-tab-generation"));
    await screen.findByTestId("settings-dreamina-open-canvas");

    // 1) F-P1-43: 点击「打开网页画布」必须弹出确认框并告警 punycode，点取消不打开
    fireEvent.click(screen.getByTestId("settings-dreamina-open-canvas"));
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(await screen.findByTestId("about-external-link-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("about-external-homograph-warning")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("about-external-cancel"));
    expect(openExternalUrl).not.toHaveBeenCalled();

    // 2) F-P1-24: 点击「浏览器授权登录」弹出确认框后点击「取消等待」，调用 /auth/cancel 并忽略迟到 wait 结果
    fireEvent.click(screen.getByTestId("settings-dreamina-login"));
    expect(await screen.findByTestId("about-external-link-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("about-external-cancel"));
    const cancelBtn = await screen.findByTestId("settings-dreamina-cancel-wait");
    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(api.calls("POST", "/api/extensions/generation/dreamina/auth/cancel")).toBe(1),
    );
    expect(screen.getByTestId("settings-dreamina-message")).toHaveTextContent("已取消等待即梦授权");

    // 迟到的 wait 响应不应覆盖取消状态
    (resolveWait as ((value: ApiRequestResult) => void) | null)?.(
      okBody({ status: "logged_in", accountLabel: "迟到账号" }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByTestId("settings-dreamina-message")).toHaveTextContent("已取消等待即梦授权");

    // 3) F-P1-25: 切换到 LibTV 输入未保存明文，切换平台或关闭扩展后立即清空
    fireEvent.click(screen.getByTestId("settings-provider-libtv"));
    const tokenInput = (await screen.findByTestId("settings-libtv-token-input")) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "ut_unsaved_plaintext_secret_99" } });
    expect(tokenInput.value).toBe("ut_unsaved_plaintext_secret_99");

    // 切换回即梦再切回 LibTV -> 未保存明文已清空
    fireEvent.click(screen.getByTestId("settings-provider-dreamina"));
    await screen.findByTestId("settings-dreamina-panel");
    fireEvent.click(screen.getByTestId("settings-provider-libtv"));
    const tokenInputAgain = (await screen.findByTestId("settings-libtv-token-input")) as HTMLInputElement;
    expect(tokenInputAgain.value).toBe("");

    // 再次输入明文后直接关闭总开关再重新打开 -> 未保存明文也已清空
    fireEvent.change(tokenInputAgain, { target: { value: "ut_unsaved_plaintext_secret_88" } });
    fireEvent.click(screen.getByTestId("settings-gen-ext-toggle"));
    await screen.findByTestId("settings-gen-ext-closed-note");
    fireEvent.click(screen.getByTestId("settings-gen-ext-toggle"));
    const tokenAfterReopen = (await screen.findByTestId("settings-libtv-token-input")) as HTMLInputElement;
    expect(tokenAfterReopen.value).toBe("");
  });

  it("F-P1-24 & F-P1-43: GenerationDispatchModal 外链确认拦截与「取消等待」取消挂起授权", async () => {
    const openExternalUrl = vi.fn(async () => true);
    let resolveWait: ((value: ApiRequestResult) => void) | null = null;

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/models",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "dreamina",
            modality: "image",
            items: [
              {
                key: "dreamina-img",
                name: "即梦图像",
                maxRefs: 4,
                modes: ["text"],
                ratios: ["16:9"],
                resolutions: ["2K"],
                durations: [],
              },
            ],
            message: "ok",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "dreamina",
            supported: false,
            code: "dreamina-auth-required",
            message: "尚未登录即梦账号",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/start",
        respond: () =>
          okBody({
            status: "authorization_required",
            verificationUriComplete: "https://xn--jmeng-e4a.jianying.com/oauth?code=AUTH-999",
            userCode: "AUTH-999",
            deviceCode: "dc-modal-99",
            message: "请授权",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/wait",
        respond: () =>
          new Promise((resolve) => {
            resolveWait = resolve;
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/cancel",
        respond: () => okBody({ cancelled: 1 }),
      },
    ]);
    installDesktopStub({ apiRequest: api, openExternalUrl });

    const status: GenerationExtensionStatusView = {
      mounted: true,
      available: false,
      providerId: "dreamina",
      displayName: "即梦",
      statusMessage: "未登录",
      authRequired: true,
      accountLabel: null,
      cliVersion: "1.5.4",
      canvasId: "c-modal-1",
      canvasWebUrl: "https://jimeng.jianying.com/ai-tool/canvas/c-modal-1",
      dreaminaInstalled: true,
      dreaminaVersion: "1.5.4",
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: {
        projectId: "c-modal-1",
        canvasId: "c-modal-1",
        title: "即梦画布",
        webUrl: "https://jimeng.jianying.com/ai-tool/canvas/c-modal-1",
      },
    };

    render(
      <GenerationDispatchModal
        request={{
          slotId: "step4-keyframe",
          modality: "image",
          category: "keyframe",
          targetId: "shot-1",
          purpose: "首帧",
          prompt: "月夜古巷镜头",
        }}
        status={status}
        onClose={() => undefined}
      />,
    );

    // 1) 报价区「打开即梦画布」先弹外链二次确认
    const openCanvasBtn = await screen.findByTestId("gen-ext-quote-open-canvas");
    fireEvent.click(openCanvasBtn);
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(await screen.findByTestId("gen-ext-external-link-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("gen-ext-external-domain")).toHaveTextContent("jimeng.jianying.com");
    fireEvent.click(screen.getByTestId("gen-ext-external-confirm"));
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith("https://jimeng.jianying.com/ai-tool/canvas/c-modal-1"),
    );

    // 2) 点击弹窗内授权 -> 弹出同形异义字警告弹窗 -> 确认后打开 -> 点击「取消等待」中止 wait
    const authBtn = await screen.findByTestId("gen-ext-modal-dreamina-auth");
    fireEvent.click(authBtn);
    expect(await screen.findByTestId("gen-ext-external-link-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("gen-ext-external-homograph-warning")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gen-ext-external-cancel"));

    const cancelWaitBtn = await screen.findByTestId("gen-ext-modal-dreamina-cancel-wait");
    fireEvent.click(cancelWaitBtn);
    await waitFor(() =>
      expect(api.calls("POST", "/api/extensions/generation/dreamina/auth/cancel")).toBe(1),
    );
    expect(screen.getByTestId("gen-ext-modal-auth-box")).toHaveTextContent("已取消等待即梦授权");
    (resolveWait as ((value: ApiRequestResult) => void) | null)?.(
      okBody({ status: "failed", code: "dreamina-aborted", message: "aborted" }),
    );
  });
});
