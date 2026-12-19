// @vitest-environment jsdom
// Batch 5 Line 5A UI 专项回归测试：
// 覆盖 F-P1-28 / F-P1-29 / F-P1-31（含即梦/LibTV/Mock 热切换零残留、等待模型加载再首报、即梦编辑标记需刷新报价、library-freeform 透传 targetOutputDir）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../src/ui/components/extensions/generation-extension-provider.js";
import {
  GenerationExtensionSlot,
  registerUiGenerationExtension,
} from "../src/ui/components/extensions/generation-extension-slot.js";
import { installDesktopStub, okBody, resetUiState } from "./ui/helpers.js";

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
});

afterEach(() => {
  cleanup();
  registerUiGenerationExtension(null);
  resetUiState();
});

function installMockApi(handlers: {
  getStatus: () => Record<string, unknown>;
  getModels: (modality: string) => Record<string, unknown>;
  onQuote?: (body: Record<string, unknown>) => Record<string, unknown>;
  onDispatch?: (body: Record<string, unknown>) => Record<string, unknown>;
}) {
  const quoteCalls: Array<Record<string, unknown>> = [];
  const dispatchCalls: Array<Record<string, unknown>> = [];

  const apiRequest = vi.fn(async (method: string, urlPath: string, body?: unknown) => {
    const pathname = urlPath.split("?")[0] ?? urlPath;
    if (method === "GET" && pathname === "/api/extensions/generation/status") {
      return okBody(handlers.getStatus());
    }
    if (method === "GET" && pathname === "/api/extensions/generation/models") {
      const modality = urlPath.includes("modality=video") ? "video" : "image";
      return okBody(handlers.getModels(modality));
    }
    if (method === "POST" && pathname === "/api/extensions/generation/quote") {
      const rec = (body ?? {}) as Record<string, unknown>;
      quoteCalls.push(rec);
      return okBody(
        handlers.onQuote
          ? handlers.onQuote(rec)
          : {
              mounted: true,
              supported: true,
              quoteId: `q_${quoteCalls.length}`,
              estimatedCredits: 12,
              minimumCreditCeiling: 20,
              creditUnit: "积分",
              requiresConfirmation: true,
              draftNodeId: `draft_node_${quoteCalls.length}`,
              canvasId: "cvs_dreamina_1",
              canvasWebUrl: "https://jimeng.jianying.com/canvas/cvs_dreamina_1",
              model: String(rec.modelKey ?? "seedream_5.5"),
              message: "报价成功",
            },
      );
    }
    if (method === "POST" && pathname === "/api/extensions/generation/dispatch") {
      const rec = (body ?? {}) as Record<string, unknown>;
      dispatchCalls.push(rec);
      return okBody(
        handlers.onDispatch
          ? handlers.onDispatch(rec)
          : {
              accepted: true,
              taskId: `task_${dispatchCalls.length}`,
              providerId: String(handlers.getStatus().providerId ?? "mock"),
              message: "已派发",
            },
      );
    }
    return okBody({});
  });

  installDesktopStub({ apiRequest });
  return { apiRequest, quoteCalls, dispatchCalls };
}

describe("Batch 5 Line 5A UI · 热切换零残留、单次首报、即梦需刷新报价与画布隔离", () => {
  it("F-P1-29 & F-P1-28: 等模型加载完成后仅发起 1 次初始报价；即梦改参数/提示词标记需刷新而不自动造草稿；热切换 Dreamina -> LibTV -> Mock 零残留", async () => {
    let currentProvider: "dreamina" | "libtv" | "mock" = "dreamina";

    const api = installMockApi({
      getStatus: () => {
        if (currentProvider === "dreamina") {
          return {
            mounted: true,
            available: true,
            providerId: "dreamina",
            displayName: "即梦（Dreamina）",
            statusMessage: "即梦已就绪",
            authRequired: false,
            canvasId: "cvs_dreamina_1",
            canvasWebUrl: "https://jimeng.jianying.com/canvas/cvs_dreamina_1",
            canvas: {
              projectId: "cvs_dreamina_1",
              canvasId: "cvs_dreamina_1",
              title: "即梦画布",
              webUrl: "https://jimeng.jianying.com/canvas/cvs_dreamina_1",
            },
          };
        }
        if (currentProvider === "libtv") {
          return {
            mounted: true,
            available: true,
            providerId: "libtv",
            displayName: "LibTV",
            statusMessage: "LibTV 已就绪",
            canvasId: "lib_canvas_1",
            canvasWebUrl: null,
            canvas: null,
          };
        }
        return {
          mounted: true,
          available: true,
          providerId: "mock",
          displayName: "本地模拟（Mock）",
          statusMessage: "模拟已就绪",
          canvasId: null,
          canvasWebUrl: null,
          canvas: null,
        };
      },
      getModels: () => ({
        mounted: true,
        providerId: currentProvider,
        modality: "image",
        items:
          currentProvider === "dreamina"
            ? [{ key: "seedream_5.5", name: "Seedream 5.5", maxRefs: 6, modes: ["t2i", "i2i"], ratios: ["16:9"], resolutions: ["2K"] }]
            : currentProvider === "libtv"
              ? [{ key: "lib-image-2.6-s", name: "LibImage 2.6S", maxRefs: 4, modes: ["text2image"], ratios: ["16:9"], resolutions: ["2K"] }]
              : [{ key: "mock-v1", name: "Mock Image", maxRefs: 4, modes: ["text2image"], ratios: ["16:9"], resolutions: ["2K"] }],
      }),
      onQuote: (rec) => {
        if (currentProvider === "dreamina") {
          return {
            mounted: true,
            supported: true,
            quoteId: `dq_${api.quoteCalls.length}`,
            estimatedCredits: 18,
            minimumCreditCeiling: 24,
            creditUnit: "积分",
            requiresConfirmation: true,
            draftNodeId: `dreamina_draft_${api.quoteCalls.length}`,
            canvasId: "cvs_dreamina_1",
            canvasWebUrl: "https://jimeng.jianying.com/canvas/cvs_dreamina_1",
            model: String(rec.modelKey ?? "seedream_5.5"),
            message: "即梦报价成功",
          };
        }
        if (currentProvider === "libtv") {
          return {
            mounted: true,
            supported: true,
            quoteId: `lq_${api.quoteCalls.length}`,
            estimatedCredits: 10,
            minimumCreditCeiling: 10,
            creditUnit: "点数",
            requiresConfirmation: true,
            model: String(rec.modelKey ?? "lib-image-2.6-s"),
            message: "LibTV 估算成功",
          };
        }
        return {
          mounted: true,
          supported: true,
          quoteId: `mq_${api.quoteCalls.length}`,
          estimatedCredits: 0,
          minimumCreditCeiling: 0,
          creditUnit: "模拟点数",
          requiresConfirmation: true,
          model: String(rec.modelKey ?? "mock-v1"),
          message: "模拟生成不耗费积分",
        };
      },
    });

    render(
      <>
        <GenerationExtensionHost />
        <GenerationExtensionSlot
          slotId="step2-setting"
          modality="image"
          targetId="阿岚"
          purpose="主图"
          prompt="初始角色设定图提示词"
        />
      </>,
    );

    const trigger = await screen.findByTestId("gen-ext-trigger-step2-setting");
    fireEvent.click(trigger);

    // 1. 等模型加载完成后只应发 1 次初始 /quote（且带上解析后的 seedream_5.5，绝不发双份初始报价）
    await waitFor(() => expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：18 积分"));
    expect(api.quoteCalls).toHaveLength(1);
    expect(api.quoteCalls[0]?.modelKey).toBe("seedream_5.5");
    expect(screen.getByTestId("gen-ext-quote-open-canvas")).toBeInTheDocument();

    // 2. 即梦模式下编辑提示词：不自动发新 /quote，展示「需刷新报价」并禁用确认按钮
    fireEvent.change(screen.getByTestId("gen-ext-prompt-input"), { target: { value: "修改后即梦提示词" } });
    await new Promise((r) => setTimeout(r, 250));
    expect(api.quoteCalls).toHaveLength(1);
    expect(screen.getByTestId("gen-ext-quote-stale")).toBeInTheDocument();
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeDisabled();

    // 3. 热切换到 LibTV：Modal 必须重置为 LibTV（零即梦模型/草稿/画布链接残留）
    currentProvider = "libtv";
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated"));
    });

    await waitFor(() => expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：10 点数"));
    expect(screen.queryByTestId("gen-ext-quote-open-canvas")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gen-ext-quote-stale")).not.toBeInTheDocument();
    const lastLibQuote = api.quoteCalls.at(-1)!;
    expect(lastLibQuote.modelKey).toBe("lib-image-2.6-s");
    expect(lastLibQuote.canvasId).toBe("lib_canvas_1");

    // 4. 热切换到 Mock：零画布链接，0 积分，不带即梦 draftNodeId 或 canvasId
    currentProvider = "mock";
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated"));
    });

    await waitFor(() => expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("0 积分（本地模拟）"));
    expect(screen.queryByTestId("gen-ext-quote-open-canvas")).not.toBeInTheDocument();
    const lastMockQuote = api.quoteCalls.at(-1)!;
    expect(lastMockQuote.modelKey).toBe("mock-v1");
    expect(lastMockQuote.canvasId).toBeUndefined();

    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));
    await waitFor(() => expect(api.dispatchCalls).toHaveLength(1));
    expect(api.dispatchCalls[0]?.draftNodeId).toBeUndefined();
    expect(api.dispatchCalls[0]?.canvasWebUrl).toBeUndefined();
  });

  it("F-P1-31: library-freeform 插槽在 quote 与 dispatch 中自动透传 targetOutputDir='assets/library/drafts'", async () => {
    const api = installMockApi({
      getStatus: () => ({
        mounted: true,
        available: true,
        providerId: "mock",
        displayName: "本地模拟（Mock）",
        statusMessage: "就绪",
        canvasId: null,
        canvasWebUrl: null,
        canvas: null,
      }),
      getModels: () => ({
        mounted: true,
        providerId: "mock",
        modality: "image",
        items: [{ key: "mock-v1", name: "Mock Image", maxRefs: 4, modes: ["text2image"], ratios: ["16:9"], resolutions: ["2K"] }],
      }),
    });

    render(
      <>
        <GenerationExtensionHost />
        <GenerationExtensionSlot
          slotId="library-freeform"
          modality="image"
          prompt="自由创作参考草稿"
        />
      </>,
    );

    const trigger = await screen.findByTestId("gen-ext-trigger-library-freeform");
    fireEvent.click(trigger);

    await waitFor(() => expect(screen.getByTestId("gen-ext-confirm-dispatch")).not.toBeDisabled());
    expect(api.quoteCalls[0]?.targetOutputDir).toBe("assets/library/drafts");

    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));
    await waitFor(() => expect(api.dispatchCalls).toHaveLength(1));
    expect(api.dispatchCalls[0]?.targetOutputDir).toBe("assets/library/drafts");
    expect(api.dispatchCalls[0]?.objectId).toBe("自由创作草稿");
    expect(api.dispatchCalls[0]?.purpose).toBe("自由创作");
  });
});
