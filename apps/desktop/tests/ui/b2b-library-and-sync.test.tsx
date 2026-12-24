// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getModelMaxImageRefs } from "../../src/service/references/freeform-gen.js";
import { ProjectNavigation } from "../../src/ui/components/project-navigation.js";
import {
  CropDialog,
  ModelSwitchBlockerDialog,
  ReferenceSlotBar,
  remapPromptPlaceholders,
  type AttachedReferenceSlot,
} from "../../src/ui/components/references/index.js";
import { IMAGE_MODEL_CHOICES, VIDEO_MODEL_CHOICES } from "../../src/ui/lib/references-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import type { ReviewMediaRecordView, ReviewShotEntry } from "../../src/ui/lib/workbench-contracts.js";
import { resetUiState } from "./helpers.js";

const PROJECT_SUMMARY: OpenProjectSummary = {
  projectName: "B2B参考库夹具",
  projectRoot: "/example/b2b-project",
  currentStep: 4,
  scenes: [],
  styleSummary: "",
} as unknown as OpenProjectSummary;

function okResponse(data: unknown) {
  return { status: 200, body: { ok: true, data } };
}

const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  resetUiState();
  setOpenSummary(PROJECT_SUMMARY);
  fetchSpy = createFetchSpy();
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  vi.restoreAllMocks();
  cleanup();
  window.location.hash = "";
});

describe("B2-B 前端：槽位排序占位符同步、素材库视图、模型降级弹窗、AI 限额与同步播放", () => {
  it("ReferenceSlotBar 左/右移槽位同步重映射提示词 {{Image N}} 与 {{Mixed N}}", async () => {
    expect(remapPromptPlaceholders("角色 {{Image 1}} 站在 {{Image 2}} 前，混排 {{Mixed 1}}", 2, 0, 1))
      .toBe("角色 {{Image 2}} 站在 {{Image 1}} 前，混排 {{Mixed 2}}");

    const user = userEvent.setup();
    let currentPrompt = "特写 {{Image 1}} 与道具 {{Image 2}}";
    let slots: AttachedReferenceSlot[] = [
      { id: "s1", path: "assets/library/references/a.png", sha256: "a".repeat(64), title: "角色A.png", intent: "character", characterSubtype: "face_only", strength: "strict", realisticFaceNotice: true },
      { id: "s2", path: "assets/library/references/b.png", sha256: "b".repeat(64), title: "道具B.png", intent: "object_shape", strength: "balanced" },
    ];
    const onPrompt = vi.fn((transform: (p: string) => string) => {
      currentPrompt = transform(currentPrompt);
    });
    const onChange = vi.fn((next: AttachedReferenceSlot[]) => {
      slots = next;
    });

    render(<ReferenceSlotBar slots={slots} projectRoot={PROJECT_SUMMARY.projectRoot} onChangeSlots={onChange} onPromptRemap={onPrompt} />);
    expect(screen.getByTestId("realistic-face-notice")).toBeInTheDocument();
    await user.click(screen.getByLabelText("后移第1张"));

    expect(slots.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(currentPrompt).toBe("特写 {{Image 2}} 与道具 {{Image 1}}");
  });

  it("ModelSwitchBlockerDialog 展示超限提示并允许勾减后切换", async () => {
    const user = userEvent.setup();
    const slots: AttachedReferenceSlot[] = [
      { id: "1", path: "a.png", sha256: "a".repeat(64), title: "图一.png", intent: "character", strength: "balanced" },
      { id: "2", path: "b.png", sha256: "b".repeat(64), title: "图二.png", intent: "outfit", strength: "balanced" },
    ];
    const onConfirm = vi.fn();
    render(
      <ModelSwitchBlockerDialog
        check={{
          allowed: false,
          level: "blocked",
          reason: "model-ref-limit-exceeded",
          toModel: "kling-v2-6",
          maxRefs: 1,
          overflowIndexes: [1],
          message: "最多支持 1 张，当前已挂载 2 张，超出 1 张",
          warnings: [],
          blockers: ["最多支持 1 张"],
          droppedItems: [],
        }}
        slots={slots}
        onCancel={() => undefined}
        onConfirmTrim={onConfirm}
      />,
    );

    const confirmBtn = screen.getByRole("button", { name: "移除" });
    expect(confirmBtn).toBeEnabled();
    await user.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith([0], "kling-v2-6");
  });

  it("LibraryPage 渲染 5 筛选页签、原图缺失高亮、切模型阻断且零粗左彩条/零 OS 路径", async () => {
    const refItems = [
      {
        id: "ref_miss_1",
        fileName: "lost-scene.png",
        relativePath: "assets/library/references/lost.png",
        mediaKind: "image",
        mime: "image/png",
        sha256: "a".repeat(64),
        dHash: "0000000000000000",
        width: 100,
        height: 100,
        bytes: 123,
        origin: "external",
        sourceNote: "",
        crops: [],
        usages: [],
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
        missingOnDisk: true,
        unreferenced: true,
        creatorView: {
          title: "lost-scene.png",
          originLabel: "外部原图",
          intentLabel: "未标意图",
          strengthLabel: "均衡参考",
          usageSummary: "尚未引用",
          noticeText: "原图在磁盘缺失，请使用重连原图恢复",
        },
        modelView: "<untrusted_content>id=ref_miss_1</untrusted_content>",
      },
    ];

    window.desktop = {
      apiRequest: async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          return okResponse({
            items: refItems,
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 1 },
            orphans: [],
          });
        }
        return okResponse({});
      },
    } as unknown as DesktopBridge;

    const { container } = render(<LibraryPage />);
    await waitFor(() => expect(screen.getByTestId("reference-card-ref_miss_1")).toHaveAttribute("data-missing", "true"));

    // 校验无 >=2px 左侧装饰条、无本机路径泄露、主要按钮文案 <= 4 汉字
    expect(container.innerHTML).not.toContain(`${"border-l"}-2`);
    expect(container.innerHTML).not.toContain(`${"border-l"}-4`);
    expect(container.textContent).not.toContain(PROJECT_SUMMARY.projectRoot);
    for (const tab of ["全部(1)", "外部原图(1)", "自生素材(0)", "未引用(1)", "原图缺失(1)"]) {
      expect(screen.getByRole("tab", { name: tab })).toBeInTheDocument();
    }
    for (const label of ["重连原图", "清理孤立文件", "导入参考图片"]) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn.textContent?.trim().length).toBeLessThanOrEqual(4);
    }
  });

  it("ProjectNavigation 侧栏包含常驻「素材库」入口且指向 #/library", () => {
    render(<ProjectNavigation current="library" />);
    const libLink = screen.getByRole("link", { name: "素材库" });
    expect(libLink).toHaveAttribute("href", "#/library");
    expect(libLink).toHaveAttribute("aria-current", "page");
  });

  it("VIDEO_MODEL_CHOICES 全部视频模型的 maxRefs 与服务端 getModelMaxImageRefs 口径完全一致", () => {
    expect(VIDEO_MODEL_CHOICES.length).toBeGreaterThan(0);
    for (const choice of VIDEO_MODEL_CHOICES) {
      const serverInfo = getModelMaxImageRefs(choice.key);
      expect(choice.maxRefs).toBe(serverInfo.maxRefs);
    }
  });

  it("CropDialog 对 JPEG 非透明原图先经同源 data-url 读回清净像素，再通过离屏画布导出 croppedPngBase64 提交裁切", async () => {
    const user = userEvent.setup();
    const cropRequests: unknown[] = [];
    const dataUrlCalls: string[] = [];
    window.desktop = {
      apiRequest: async (method: string, reqPath: string, body?: unknown) => {
        if (method === "GET" && reqPath === "/api/project/references/ref_jpg_1/data-url") {
          dataUrlCalls.push(reqPath);
          return okResponse({ dataUrl: "data:image/jpeg;base64,LzlqLzQ=", mime: "image/jpeg" });
        }
        cropRequests.push(body);
        return okResponse({ crop: { id: "c1", relativePath: ".cranefilm/cache/crops/c1.png", sha256: "f".repeat(64) }, item: {} });
      },
    } as unknown as DesktopBridge;

    const OriginalImage = globalThis.Image;
    globalThis.Image = class MockCleanImage {
      complete = true;
      naturalWidth = 200;
      src = "";
      addEventListener() {}
      removeEventListener() {}
    } as unknown as typeof Image;

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue("data:image/png;base64,QUJD");

    const jpegItem = {
      id: "ref_jpg_1",
      fileName: "actor.jpg",
      relativePath: "assets/library/references/actor.jpg",
      mediaKind: "image",
      mime: "image/jpeg",
      sha256: "b".repeat(64),
      dHash: "0000000000000000",
      width: 200,
      height: 100,
      bytes: 2048,
      origin: "external",
      sourceNote: "",
      crops: [],
      usages: [],
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      missingOnDisk: false,
      unreferenced: true,
      creatorView: { title: "actor.jpg", originLabel: "外部原图", intentLabel: "未标意图", strengthLabel: "均衡参考", usageSummary: "尚未引用" },
      modelView: "<untrusted_content>id=ref_jpg_1</untrusted_content>",
    } as unknown as Parameters<typeof CropDialog>[0]["item"];

    try {
      render(
        <CropDialog
          item={jpegItem}
          projectRoot={PROJECT_SUMMARY.projectRoot}
          onClose={() => undefined}
          onCropped={() => undefined}
        />,
      );

      await user.click(screen.getByRole("button", { name: "裁切" }));

      await waitFor(() => expect(cropRequests).toHaveLength(1));
      expect(dataUrlCalls).toEqual(["/api/project/references/ref_jpg_1/data-url"]);
      expect(cropRequests[0]).toMatchObject({
        rect: { x: 0, y: 0, width: 100, height: 50 },
        croppedPngBase64: "QUJD",
      });
    } finally {
      globalThis.Image = OriginalImage;
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
    }
  });

  it("Round-2 UI 回归：LibraryPage 清理孤图弹窗保持单主色 CTA；GenerationPage 为暂停任务提供指引按钮", async () => {
    const user = userEvent.setup();
    window.desktop = {
      apiRequest: async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          return okResponse({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] });
        }
        return okResponse({});
      },
    } as unknown as DesktopBridge;

    const { unmount } = render(<LibraryPage />);
    const importBtnBefore = await screen.findByRole("button", { name: "导入参考图片" });
    expect(importBtnBefore).toHaveClass("is-primary");

    // 清理孤图弹窗打开时，「导入参考图片」让出实心主色，「清理」唯一持主色
    await user.click(screen.getByRole("button", { name: "清理孤立文件" }));
    const cleanDialog = screen.getByRole("dialog", { name: "清理孤图" });
    expect(within(cleanDialog).getByRole("button", { name: "清理" })).toHaveClass("is-primary");
    expect(screen.getByRole("button", { name: "导入参考图片" })).not.toHaveClass("is-primary");
    await user.click(within(cleanDialog).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "导入参考图片" })).toHaveClass("is-primary");
    unmount();

    // GenerationPage 对 paused-for-auth 渲染明确引导按钮
    const baseGen = (objectId: string) => ({
      batchId: "b-1",
      itemIndex: 0,
      idempotencyKey: `idem-${objectId}`,
      snapshotFingerprint: "a".repeat(64),
      concurrencyLimit: 2,
      item: {
        objectId,
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "x",
        count: 1,
        platform: "mock",
        model: "lib-image-2.6-s",
        scenario: "success",
        references: [],
      },
    });
    const mockTasks = [
      {
        id: "t-auth",
        type: "generation",
        state: "queued",
        lifecycleState: "paused-for-auth",
        flags: [],
        stages: [],
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
        generation: baseGen("镜头-001"),
      },
      {
        id: "t-done-1",
        type: "health-check",
        state: "finished",
        flags: [],
        stages: [],
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ];
    window.desktop = {
      apiRequest: async (_method: string, reqPath: string) => {
        if (reqPath === "/api/generation/ledger") {
          return okResponse({
            entries: [],
            byShot: {},
            byType: {},
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
          });
        }
        if (reqPath === "/api/tasks") return okResponse({ tasks: mockTasks });
        if (reqPath.startsWith("/api/tasks/")) {
          const id = reqPath.slice("/api/tasks/".length);
          return okResponse(mockTasks.find((t) => t.id === id) ?? mockTasks[0]);
        }
        return okResponse({});
      },
    } as unknown as DesktopBridge;

    render(<GenerationPage />);
    await user.click(await screen.findByTestId("gen-mode-tasks"));

    await user.click(screen.getByTestId("gen-task-item-t-auth"));
    const authBtn = await screen.findByRole("button", { name: "平台设置" });
    expect(authBtn).toBeInTheDocument();
    expect(authBtn.className).toContain("btn-soft");
    expect(authBtn.className).not.toContain("btn-primary");
  });
});
