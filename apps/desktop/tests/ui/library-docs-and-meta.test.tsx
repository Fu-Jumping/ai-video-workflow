// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { resetUiState } from "./helpers.js";

const PROJECT_SUMMARY: OpenProjectSummary = {
  projectName: "素材库4C夹具",
  projectRoot: "/example/phase4c-project",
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

describe("方向 4 切片 2（模块 4C）UI：参考文档区段与来源元数据编辑弹窗", () => {
  it("渲染参考文档区段、支持导入参考文档与复制相对路径，并支持编辑图片与文档来源信息", async () => {
    const user = userEvent.setup();
    const metaPatchCalls: Array<{ path: string; body: unknown }> = [];
    const importDocCalls: unknown[] = [];
    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const selectFilesMock = vi.fn(async () => ["/external/notes/brief.md"]);

    const refItems = [
      {
        id: "ref_img_1",
        fileName: "lantern.png",
        relativePath: "assets/library/references/lantern_12345678.png",
        kind: "image",
        mediaKind: "image",
        mime: "image/png",
        sha256: "a".repeat(64),
        dHash: "0000000000000000",
        width: 120,
        height: 80,
        bytes: 1024,
        origin: "external",
        sourceNote: "暖光氛围",
        sourcePlatform: "Midjourney",
        sourceModel: "MJ v8.2",
        crops: [],
        usages: [],
        createdAt: "2026-12-22T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
        missingOnDisk: false,
        unreferenced: true,
        creatorView: {
          title: "lantern.png",
          originLabel: "外部原图",
          intentLabel: "未标意图",
          strengthLabel: "均衡参考",
          usageSummary: "尚未引用",
        },
        modelView: "<untrusted_content>id=ref_img_1</untrusted_content>",
      },
    ];

    const docItems = [
      {
        id: "ref_doc_1",
        fileName: "costume.md",
        title: "服饰考据笔记",
        relativePath: "assets/library/docs/DOC-0001/raw/costume.md",
        sourceId: "DOC-0001",
        mimeType: "text/markdown",
        sizeBytes: 256,
        sha256: "b".repeat(64),
        sourceNote: "场一造型参考",
        storageBucket: "docs",
        missingOnDisk: false,
        createdAt: "2026-12-22T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
      },
    ];

    window.desktop = {
      selectFiles: selectFilesMock,
      apiRequest: async (method: string, reqPath: string, body?: unknown) => {
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          return okResponse({
            items: refItems,
            documents: docItems,
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
            orphans: [],
          });
        }
        if (method === "POST" && reqPath === "/api/project/references/import-doc") {
          importDocCalls.push(body);
          return okResponse({ imported: 1, deduplicated: 0, items: docItems, warnings: [] });
        }
        if (method === "POST" && reqPath.endsWith("/meta")) {
          metaPatchCalls.push({ path: reqPath, body });
          return okResponse({ ...refItems[0], ...(body as object) });
        }
        return okResponse({});
      },
    } as unknown as DesktopBridge;

    const { container } = render(<LibraryPage />);

    // 卡片呈现来源标记 & 参考文档区渲染文档编号与相对路径，且不泄露 projectRoot
    expect(await screen.findByTestId("reference-source-meta-ref_img_1")).toHaveTextContent("Midjourney · MJ v8.2 · 暖光氛围");
    const docsZone = screen.getByTestId("library-docs-zone");
    expect(within(docsZone).getByText("DOC-0001")).toBeInTheDocument();
    expect(within(docsZone).getByText("服饰考据笔记")).toBeInTheDocument();
    expect(within(docsZone).getByText("assets/library/docs/DOC-0001/raw/costume.md")).toBeInTheDocument();
    expect(container.textContent).not.toContain(PROJECT_SUMMARY.projectRoot);
    expect(container.innerHTML).not.toContain(`${"border-l"}-2`);
    expect(container.innerHTML).not.toContain(`${"border-l"}-4`);

    // 1) 复制相对路径
    await user.click(screen.getByTestId("reference-doc-copy-ref_doc_1"));
    expect(writeTextMock).toHaveBeenCalledWith("assets/library/docs/DOC-0001/raw/costume.md");

    // 2) 点击「导入参考文档」触发文档过滤器与 import-doc 接口
    await user.click(screen.getByTestId("library-import-doc"));
    await waitFor(() => expect(importDocCalls).toHaveLength(1));
    expect(selectFilesMock).toHaveBeenCalledWith({
      filters: [expect.objectContaining({ name: "参考文档" })],
    });
    expect(importDocCalls[0]).toEqual({ filePaths: ["/external/notes/brief.md"] });

    // 3) 打开来源信息编辑弹窗：顶栏导入按钮让出 is-primary，保存按钮提交结构化字段
    await user.click(screen.getByTestId("reference-meta-btn-ref_img_1"));
    const dialog = screen.getByTestId("ref-meta-dialog");
    expect(screen.getByRole("button", { name: "导入参考图片" })).not.toHaveClass("is-primary");
    expect(within(dialog).getByTestId("ref-meta-save")).toHaveClass("is-primary");

    await user.clear(within(dialog).getByTestId("ref-meta-platform"));
    await user.type(within(dialog).getByTestId("ref-meta-platform"), "Dreamina");
    await user.type(within(dialog).getByTestId("ref-meta-prompt"), "warm street lantern");
    await user.type(within(dialog).getByTestId("ref-meta-url"), "https://example.invalid/ref");
    await user.type(within(dialog).getByTestId("ref-meta-tags"), "夜戏, 暖光");
    await user.click(within(dialog).getByTestId("ref-meta-save"));

    await waitFor(() => expect(metaPatchCalls).toHaveLength(1));
    expect(metaPatchCalls[0]?.path).toBe("/api/project/references/ref_img_1/meta");
    expect(metaPatchCalls[0]?.body).toMatchObject({
      sourcePlatform: "Dreamina",
      sourcePrompt: "warm street lantern",
      sourceUrl: "https://example.invalid/ref",
      tags: ["夜戏", "暖光"],
    });
  });

  it("只读模式禁用「导入参考文档」与来源保存按钮", async () => {
    const user = userEvent.setup();
    window.desktop = {
      apiRequest: async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath === "/api/settings/write-mode") {
          return okResponse({ mode: "readonly", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" });
        }
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          return okResponse({
            items: [],
            documents: [
              {
                id: "ref_doc_ro",
                fileName: "ro.md",
                title: "只读参考文档",
                relativePath: "assets/library/docs/DOC-0001/raw/ro.md",
                sourceId: "DOC-0001",
                mimeType: "text/markdown",
                sizeBytes: 120,
                sha256: "c".repeat(64),
                sourceNote: "",
                storageBucket: "docs",
                missingOnDisk: false,
                createdAt: "2026-12-22T00:00:00Z",
                updatedAt: "2026-12-22T00:00:00Z",
              },
            ],
            counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
            orphans: [],
          });
        }
        return okResponse({});
      },
    } as unknown as DesktopBridge;

    render(<LibraryPage />);
    await waitFor(() => expect(screen.getByTestId("library-import-doc")).toBeDisabled());

    // 只读模式可打开来源弹窗查看，但输入与保存按钮均禁用
    await user.click(screen.getByTestId("reference-doc-meta-ref_doc_ro"));
    const dialog = screen.getByTestId("ref-meta-dialog");
    expect(within(dialog).getByTestId("ref-meta-save")).toBeDisabled();
    expect(within(dialog).getByTestId("ref-meta-title")).toBeDisabled();
  });

  it("P2-2：剪贴板不可用时复制相对路径报明确失败提示而非假成功", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new Error("clipboard denied");
        }),
      },
      configurable: true,
    });
    const origExecCommand = document.execCommand;
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => false),
      configurable: true,
    });

    try {
      window.desktop = {
        apiRequest: async (method: string, reqPath: string) => {
          if (method === "GET" && reqPath.startsWith("/api/project/references")) {
            return okResponse({
              items: [],
              documents: [
                {
                  id: "ref_doc_copy_fail",
                  fileName: "fail.md",
                  title: "复制失败验证文档",
                  relativePath: "assets/library/docs/DOC-0001/raw/fail.md",
                  sourceId: "DOC-0001",
                  mimeType: "text/markdown",
                  sizeBytes: 64,
                  sha256: "d".repeat(64),
                  sourceNote: "",
                  storageBucket: "docs",
                  missingOnDisk: false,
                  createdAt: "2026-12-22T00:00:00Z",
                  updatedAt: "2026-12-22T00:00:00Z",
                },
              ],
              counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
              orphans: [],
            });
          }
          return okResponse({});
        },
      } as unknown as DesktopBridge;

      render(<LibraryPage />);
      const copyBtn = await screen.findByTestId("reference-doc-copy-ref_doc_copy_fail");
      await user.click(copyBtn);

      expect(await screen.findByRole("alert")).toHaveTextContent("复制相对路径失败，请手动复制。");
      expect(screen.queryByText("已复制相对路径")).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(document, "execCommand", {
        value: origExecCommand,
        configurable: true,
      });
    }
  });
});
