// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createServer, type Server } from "node:http";
import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  UNMOUNTED_GENERATION_EXTENSION,
  getGenerationExtension,
  registerGenerationExtension,
  unregisterGenerationExtension,
} from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import {
  GenerationExtensionSlot,
  registerUiGenerationExtension,
} from "../src/ui/components/extensions/generation-extension-slot.js";
import { ProjectNavigation, ProjectShell } from "../src/ui/components/project-navigation.js";
import { setOpenSummary } from "../src/ui/lib/session-store.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState } from "./ui/helpers.js";

const running: Array<{ server: Server; close(): Promise<void> }> = [];

async function listenHandler(
  handler: (req: unknown, res: unknown) => void,
): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer(handler as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  running.push({ server, close });
  return { base: `http://127.0.0.1:${port}`, close };
}

let base = "";
let token = "";
let session: ProjectSession | null = null;

beforeAll(async () => {
  session = createProjectSession();
  const config: AccessConfig = { token: "token-v6-m1-slot", allowedOrigins: [] };
  token = config.token;
  const started = await listenHandler((req, res) =>
    createRequestHandler(config, session as ProjectSession)(req as never, res as never),
  );
  base = started.base;
});

afterEach(() => {
  unregisterGenerationExtension();
  registerUiGenerationExtension(null);
  cleanup();
  resetUiState();
});

afterAll(async () => {
  for (const item of running.splice(0)) {
    await item.close();
  }
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe("V6-M1 生成扩展槽位与瘦身路由验收", () => {
  it("GenerationExtensionSlot 未挂载默认值及 register/unregister 生命周期", async () => {
    unregisterGenerationExtension();
    expect(getGenerationExtension()).toBe(UNMOUNTED_GENERATION_EXTENSION);

    const statusUnmounted = await getGenerationExtension().getPlatformStatus();
    expect(statusUnmounted).toEqual({
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
      statusMessage: "当前未挂载内置生图/生视频扩展，请复制提示词到外部平台生成后在暗房选片入库。",
    });

    const estUnmounted = await getGenerationExtension().estimateBeforeAuthorize({
      projectRoot: "/mock/project",
      modality: "image",
      targetId: "shot-001",
      prompt: "雨夜街角",
    });
    expect(estUnmounted).toEqual({
      mounted: false,
      supported: false,
      estimatedCredits: 0,
      message: "未挂载内置生图/生视频扩展",
    });

    const dispatchUnmounted = await getGenerationExtension().dispatchGeneration({
      projectRoot: "/mock/project",
      modality: "video",
      targetId: "shot-001",
      prompt: "镜头缓缓推进",
      authorized: true,
      authorizedBy: "test-user",
    });
    expect(dispatchUnmounted).toEqual({
      accepted: false,
      code: "generation-extension-unmounted",
      message: "未挂载内置生图/生视频扩展",
    });

    const customProvider = {
      id: "custom-plugin",
      displayName: "外挂测试扩展",
      getPlatformStatus: async () => ({
        mounted: true,
        available: true,
        providerId: "custom-plugin",
        displayName: "外挂测试扩展",
        statusMessage: "外挂测试扩展已就绪",
      }),
      estimateBeforeAuthorize: async () => ({
        mounted: true,
        supported: true,
        estimatedCredits: 12,
        message: "预计 12 点",
      }),
      dispatchGeneration: async () => ({
        accepted: true,
        taskId: "task-ext-1",
        message: "已派发",
      }),
    };

    registerGenerationExtension(customProvider);
    expect(getGenerationExtension()).toBe(customProvider);
    expect(await getGenerationExtension().getPlatformStatus()).toMatchObject({
      mounted: true,
      available: true,
      providerId: "custom-plugin",
    });
    expect(
      await getGenerationExtension().estimateBeforeAuthorize({
        projectRoot: "/mock/project",
        modality: "image",
        targetId: "shot-001",
        prompt: "雨夜街角",
      }),
    ).toMatchObject({ mounted: true, supported: true, estimatedCredits: 12 });
    expect(
      await getGenerationExtension().dispatchGeneration({
        projectRoot: "/mock/project",
        modality: "image",
        targetId: "shot-001",
        prompt: "雨夜街角",
        authorized: true,
        authorizedBy: "test-user",
      }),
    ).toEqual({ accepted: true, taskId: "task-ext-1", message: "已派发" });

    unregisterGenerationExtension();
    expect(getGenerationExtension()).toBe(UNMOUNTED_GENERATION_EXTENSION);
    expect((await getGenerationExtension().getPlatformStatus()).mounted).toBe(false);
  });

  it("UI <GenerationExtensionSlot /> 未挂载渲染 fallback ?? null，挂载后渲染 renderAction", () => {
    registerUiGenerationExtension(null);

    const { container, rerender } = render(
      createElement(GenerationExtensionSlot, {
        slotId: "step4-keyframe",
        modality: "image",
        targetId: "shot-001",
      }),
    );
    expect(container.innerHTML).toBe("");

    rerender(
      createElement(GenerationExtensionSlot, {
        slotId: "step4-keyframe",
        modality: "image",
        targetId: "shot-001",
        fallback: createElement("span", { "data-testid": "slot-fallback" }, "请复制提示词外部生成"),
      }),
    );
    expect(screen.getByTestId("slot-fallback")).toHaveTextContent("请复制提示词外部生成");

    act(() => {
      registerUiGenerationExtension({
        id: "ui-mock-ext",
        displayName: "UI 测试扩展",
        renderAction: (props) =>
          createElement(
            "button",
            { type: "button", "data-testid": "slot-mounted-action" },
            `扩展:${props.slotId}:${props.modality}:${props.targetId ?? ""}`,
          ),
      });
    });

    expect(screen.getByTestId("slot-mounted-action")).toHaveTextContent(
      "扩展:step4-keyframe:image:shot-001",
    );
    expect(screen.queryByTestId("slot-fallback")).toBeNull();

    act(() => {
      registerUiGenerationExtension(null);
    });
    expect(screen.getByTestId("slot-fallback")).toBeInTheDocument();
    expect(screen.queryByTestId("slot-mounted-action")).toBeNull();
  });

  it("GET /api/extensions/generation/status 与 GET /api/generation/platform-status 返回未挂载及已挂载状态", async () => {
    unregisterGenerationExtension();

    const extRes = await fetch(`${base}/api/extensions/generation/status`, { headers: auth() });
    expect(extRes.status).toBe(200);
    const extJson = (await extRes.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(extJson.ok).toBe(true);
    expect(extJson.data).toMatchObject({
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
    });

    const platRes = await fetch(`${base}/api/generation/platform-status`, { headers: auth() });
    expect(platRes.status).toBe(200);
    const platJson = (await platRes.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(platJson.ok).toBe(true);
    expect(platJson.data).toMatchObject({
      activePlatform: "mock",
      effectivePlatform: "mock",
      libtvReady: false,
      configured: false,
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
    });

    registerGenerationExtension({
      id: "libtv",
      displayName: "LibTV 测试扩展",
      getPlatformStatus: async () => ({
        mounted: true,
        available: true,
        providerId: "libtv",
        displayName: "LibTV 测试扩展",
        statusMessage: "已接入测试扩展",
      }),
      estimateBeforeAuthorize: async () => ({
        mounted: true,
        supported: true,
        estimatedCredits: 10,
        message: "ok",
      }),
      dispatchGeneration: async () => ({
        accepted: false,
        code: "dry-run",
        message: "dry-run",
      }),
    });

    const mountedExtRes = await fetch(`${base}/api/extensions/generation/status`, { headers: auth() });
    expect(mountedExtRes.status).toBe(200);
    expect(((await mountedExtRes.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      mounted: true,
      available: true,
      providerId: "libtv",
    });

    const mountedPlatRes = await fetch(`${base}/api/generation/platform-status`, { headers: auth() });
    expect(mountedPlatRes.status).toBe(200);
    expect(((await mountedPlatRes.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      activePlatform: "libtv",
      effectivePlatform: "libtv",
      libtvReady: true,
      configured: true,
      mounted: true,
      available: true,
      providerId: "libtv",
    });
  });

  it("已删除的对话、记忆、LLM 密钥及直生 /api/generate 路由均返回 404 或 405", async () => {
    const removedEndpoints: Array<{ method: "GET" | "POST" | "PUT"; path: string; body?: unknown }> = [
      { method: "POST", path: "/api/chat", body: { message: "hi" } },
      { method: "GET", path: "/api/chat/session" },
      { method: "GET", path: "/api/chat/conversations" },
      { method: "GET", path: "/api/chat/models" },
      { method: "GET", path: "/api/memory" },
      { method: "POST", path: "/api/memory/clear-auto", body: {} },
      { method: "PUT", path: "/api/settings/api-key", body: { provider: "openai", apiKey: "sk-test" } },
      { method: "PUT", path: "/api/settings/custom-providers", body: { providers: [] } },
      { method: "POST", path: "/api/settings/test-connection", body: {} },
      { method: "PUT", path: "/api/settings/provider-enablement", body: {} },
      { method: "GET", path: "/api/settings/generation-platform" },
      { method: "POST", path: "/api/generate", body: {} },
      { method: "POST", path: "/api/generation/batches/prepare", body: {} },
      { method: "POST", path: "/api/project/references/freeform-generate", body: {} },
    ];

    for (const item of removedEndpoints) {
      const response = await fetch(`${base}${item.path}`, {
        method: item.method,
        headers: {
          ...auth(),
          ...(item.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(item.body !== undefined ? { body: JSON.stringify(item.body) } : {}),
      });
      expect([404, 405], `${item.method} ${item.path} 应被拒绝`).toContain(response.status);
    }
  });

  it("左侧导航轨文案为「暗房选片」，且无「生成任务」与全局助手开关 btn-assistant-toggle", () => {
    setOpenSummary(SUMMARY_FIXTURE);
    installDesktopStub({
      apiRequest: vi.fn(async () => okBody({ derivedAt: "now", proposals: [], shots: [], tasks: [] })),
    });

    const { container } = render(
      createElement(ProjectShell, {
        current: "generation",
        children: createElement("div", { "data-testid": "child-marker" }, "ok"),
      }),
    );

    const nav = screen.getByTestId("project-navigation");
    expect(nav.querySelector('a[href="#/generation"]')).toHaveAttribute("aria-label", "暗房选片");
    expect(nav.textContent).not.toContain("生成任务");
    expect(screen.queryByRole("link", { name: "生成任务" })).toBeNull();
    expect(container.querySelector('[data-testid="btn-assistant-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="titlebar-assistant-toggle"]')).toBeNull();
    expect(container.querySelector(".btn-assistant-toggle")).toBeNull();

    cleanup();
    render(createElement(ProjectNavigation, { current: "overview" }));
    expect(screen.getByRole("link", { name: "暗房选片" })).toHaveAttribute("href", "#/generation");
    expect(screen.queryByRole("link", { name: "生成任务" })).toBeNull();
  });
});
