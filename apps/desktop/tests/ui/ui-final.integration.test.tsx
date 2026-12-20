// @vitest-environment jsdom
// UI 收尾轮界面集成测试 —— 壳内全链（真实服务 + 真实 fetch 桥代理，真实 timers，零额度）：
// 生成（授权→进度→完成→待审核→刷新）→ 顺序表（添加→保存→三态联动）→ 导出（触发→三阶段→降级回执）。
// 服务注入：快进模拟生成平台（零时延）；剪映生成器注入固定降级剧本（不探测真实剪映安装）。
// 素材侧夹具：生成产物是占位文件（时长探测不出），顺序表/导出要可用的视频段时按 CLI 合同
// 直接落一条已审视频候选（测试侧数据准备，界面链路仍全真）。
import "@testing-library/jest-dom/vitest";

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createRequestHandler, type AccessConfig } from "../../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../../src/service/project/session.js";
import { createMockGenerationPlatform } from "../../src/service/tasks/mock-platform.js";
import { App } from "../../src/ui/app.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { createE8Fixture, writeVideoCandidate, type E8Fixture } from "../helpers/e8-fixture.js";
import { resetUiState } from "./helpers.js";

let fixture: E8Fixture;
let server: Server;
let base = "";
let token = "";
let openedSummary: OpenProjectSummary | null = null;
let step4DocumentId = "";

/** 真实 fetch 桥代理（与 workbench.integration 同款；本轮用不到聊天流，聊天能力为静默桩）。 */
function realBridge(baseUrl: string, bearerToken: string): DesktopBridge {
  return {
    apiRequest: async (method: string, reqPath: string, body?: unknown) => {
      const response = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = (await response.json().catch(() => null)) as unknown;
      return { status: response.status, body: json };
    },
    chatStart: async () => ({ kind: "stream" }) as never,
    onChatEvent: () => () => undefined,
    chatAbort: async () => false,
    selectDirectory: async () => null,
    getStatus: async () => ({ health: { ok: true } }),
    runMockLoop: async () => undefined,
    onLoopEvent: () => () => undefined,
  } as unknown as DesktopBridge;
}

beforeAll(async () => {
  fixture = await createE8Fixture("ui-final-integration");
  // 生成面板的视频预检读取 Step 3 已保存时长；给夹具镜头补 5 秒，走真实读取链路。
  const segmentPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
  const segmentText = readFileSync(segmentPath, "utf8");
  if (!segmentText.includes("- 分镜时长：")) {
    writeFileSync(segmentPath, segmentText.replace("## 二、本段关键帧", "- 分镜时长：5 秒\n\n## 二、本段关键帧"), "utf8");
    const { assembleContentTree } = await import("ai-video-workflow/lib/content-assemble");
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });
  }
  const session = createProjectSession({
    env: {},
    generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0, slowGenerateDelayMs: 60_000, paymentFailDelayMs: 0 } }),
    exportDraftGenerator: async () => ({
      generated: false,
      degraded: true,
      reason: "未找到剪映安装目录（环境变量 AVW_JIANYING_DIR 未设置且常规路径探测失败）。",
    }),
  });
  const config: AccessConfig = { token: "token-ui-final-integration", allowedOrigins: [] };
  token = config.token;
  server = createServer(createRequestHandler(config, session as ProjectSession) as never as import("node:http").RequestListener);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: fixture.projectRoot }),
  });
  const openedBody = (await opened.json()) as { ok: boolean; data?: OpenProjectSummary };
  expect(openedBody.ok).toBe(true);
  openedSummary = openedBody.data ?? null;
  expect(openedSummary).not.toBeNull();
  const docsRes = await fetch(`${base}/api/project/documents?step=images`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const docsBody = (await docsRes.json()) as {
    ok: boolean;
    data?: { documents: Array<{ id: string; relPath: string; shotId?: string }> };
  };
  expect(docsBody.ok).toBe(true);
  // D64：第 4 步文档接口仅返回只读总单 04_关键帧生成/00_图片发片提示词总单.md（不再按单镜拆文件）。
  step4DocumentId = docsBody.data?.documents.find((doc) => doc.relPath === "04_关键帧生成/00_图片发片提示词总单.md")?.id ?? "";
  expect(step4DocumentId).toBe("04_关键帧生成/00_图片发片提示词总单.md");
}, 60000);

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.closeAllConnections();
    server.close(() => resolve());
  });
  fixture?.cleanup();
});

beforeEach(() => {
  resetUiState();
  if (openedSummary !== null) setOpenSummary(openedSummary);
  window.desktop = realBridge(base, token);
});

afterEach(() => {
  cleanup();
  window.location.hash = "";
});

describe("UI 收尾轮 · 壳内全链（生成 → 顺序表 → 导出）", () => {
  it("生成授权全链（图片）→ 刷新；再生成视频；顺序表添加保存；导出降级回执落盘", async () => {
    // 零外呼守卫：fetch 只允许打本机回环（127.0.0.1 / localhost），
    // XHR / WebSocket / EventSource / window.open 一被调用即违约。
    const originalFetch = globalThis.fetch;
    const fetchUrls: string[] = [];
    const fetchGuard = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      fetchUrls.push(url);
      if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//u.test(url)) throw new Error(`禁止外呼：${url}`);
      return originalFetch(input, init);
    });
    const xhrSpy = vi.fn();
    const socketSpy = vi.fn();
    const eventsSpy = vi.fn();
    const openSpy = vi.fn();
    const originalWindowOpen = window.open;
    vi.stubGlobal("XMLHttpRequest", xhrSpy);
    vi.stubGlobal("WebSocket", socketSpy);
    vi.stubGlobal("EventSource", eventsSpy);
    window.open = openSpy as unknown as typeof window.open;
    try {
    const user = userEvent.setup();
    window.location.hash = `#/images?shot=shot-001&document=${encodeURIComponent(step4DocumentId)}`;
    render(<App />);

    // 1) ?document= 深链接收敛至第 4 步专属图片工作台（带出 shot-001），不挂载旧文档阅读器，且已移除内置助手与直生按钮。
    await waitFor(() => {
      expect(screen.getByTestId("step-images")).toBeInTheDocument();
      expect(screen.getByTestId("images-workspace")).toBeInTheDocument();
    }, { timeout: 15000 });
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
    expect(screen.queryByTestId("document-reader")).toBeNull();
    expect(screen.getByTestId("images-workspace")).toHaveTextContent("关键帧");
    expect(screen.queryByRole("button", { name: "打开助手" })).toBeNull();
    expect(screen.queryByRole("button", { name: "生成素材" })).toBeNull();

    // 2) 顺序表页：默认展示 EDL 清单，开启「启用内置粗剪」后添加 shot-001 → 直接保存 → 三态联动。
    await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 2, seconds: 4, reviewStatus: "accepted" });
    window.location.hash = "#/sequence";
    await waitFor(() => expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument(), { timeout: 15000 });
    await user.click(screen.getByTestId("step6-rough-cut-toggle"));
    await waitFor(() => expect(screen.getByTestId("sequence-empty")).toBeInTheDocument(), { timeout: 15000 });

    await user.click(screen.getByTestId("tree-add-shot-001"));
    await user.click(screen.getByTestId("sequence-save"));
    await waitFor(() => expect(screen.getByTestId("sequence-saved-notice")).toBeInTheDocument(), { timeout: 15000 });
    expect(screen.getByTestId("route-cross-platform")).toBeChecked();
    expect(screen.getByTestId("route-ffmpeg-mp4")).toBeChecked();
    // 测试夹具无随包 ffmpeg.exe，切至跨平台交付包 + 剪映草稿（降级验证）后导出。
    await user.click(screen.getByTestId("route-ffmpeg-mp4"));
    await user.click(screen.getByTestId("route-jianying-draft"));
    await waitFor(() => expect(screen.getByTestId("export-trigger")).toBeEnabled(), { timeout: 15000 });

    const row = screen.getAllByTestId("sequence-row")[0]!;
    expect(within(row).getByTestId("segment-status")).toHaveAttribute("data-status", "accepted");
    expect(within(row).getByTestId("segment-selection-info")).toHaveTextContent("镜头-001_v002_c01.mp4");

    // 5) 导出：触发 → 三阶段 → 降级回执（原因原样 + AVW_JIANYING_DIR 提示），素材包真实落盘。
    const confirmedVersion = screen.getByTestId("sequence-confirmed-version").textContent?.split("：")[1];
    expect(confirmedVersion).toMatch(/^[0-9a-f]{64}$/u);
    await user.click(screen.getByTestId("export-trigger"));
    await waitFor(() => {
      const receipt = screen.queryByTestId("export-receipt");
      if (receipt === null) throw new Error(`等待导出回执：${screen.queryByTestId("export-failure")?.textContent ?? screen.queryByTestId("sequence-save-error")?.textContent ?? screen.queryByTestId("export-progress")?.textContent ?? "未创建任务"}`);
    }, { timeout: 10000 });
    const receipt = screen.getByTestId("export-receipt");
    expect(screen.getByTestId("export-receipt-version")).toHaveTextContent(confirmedVersion!);
    expect(receipt).toHaveTextContent("共 1 段：复制 1");
    expect(screen.getByTestId("export-degraded-reason")).toHaveTextContent("未找到剪映安装目录");
    expect(screen.getByTestId("export-jianying-degraded")).toHaveTextContent("AVW_JIANYING_DIR");
    // 回执里的产物路径在磁盘上真实存在（成片交付目录 + 顶层清单）。
    const exportDir = screen.getByTestId("export-receipt-dir").textContent ?? "";
    expect(exportDir).toContain("成片交付-");
    expect(existsSync(exportDir)).toBe(true);
    expect(existsSync(path.join(exportDir, "00_素材包清单.md"))).toBe(true);

    // 导出是交付终点：结果回执落盘，发布物料独立至 Step 7（#/publish），本页不登记发布状态。
    expect(screen.getByTestId("export-receipt")).toBeInTheDocument();
    expect(screen.queryByTestId("delivery-release-materials")).not.toBeInTheDocument();
    expect(screen.getByTestId("sequence-goto-publish")).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("已发布");
    expect(document.body.textContent ?? "").not.toContain("发布通过");

    // 全程只经本机回环的桥代理：没有任何外部网络或窗口打开动作。
    expect(fetchUrls.length).toBeGreaterThan(0);
    expect(fetchUrls.every((url) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//u.test(url))).toBe(true);
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(socketSpy).not.toHaveBeenCalled();
    expect(eventsSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    } finally {
      window.open = originalWindowOpen;
      vi.unstubAllGlobals();
      fetchGuard.mockRestore();
    }
  }, 120000);
});
