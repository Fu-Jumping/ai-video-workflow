// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { WorkspaceDocuments } from "../../src/ui/components/workspace/workspace-documents.js";
import type { DocumentStep, WorkspaceDocument } from "../../src/ui/components/workspace/document-source.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";

const documents: WorkspaceDocument[] = [
  { id: "分镜/第一镜.md", title: "第一镜分镜", relPath: "分镜/第一镜.md", content: "第一镜完整正文\n第一镜结尾", shotId: "shot-001" },
  { id: "分镜/第二镜.md", title: "第二镜分镜", relPath: "分镜/第二镜.md", content: "第二镜完整正文\n第二镜结尾", shotId: "shot-002" },
];

function installCompactViewport(initial: boolean) {
  let compact = initial;
  const query = new EventTarget();
  Object.defineProperty(query, "matches", { get: () => compact });
  vi.stubGlobal("matchMedia", () => query as MediaQueryList);
  return (matches: boolean) => {
    compact = matches;
    act(() => { query.dispatchEvent(Object.assign(new Event("change"), { matches })); });
  };
}

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); resetUiState(); vi.unstubAllGlobals(); });

describe("步骤工作区骨架", () => {
  it("窄短窗初始收树，显式展开选择后再次收放仍保留文档和内部树状态", () => {
    installCompactViewport(true);
    render(<WorkspaceDocuments step="storyboard" documents={documents} />);
    expect(screen.getByRole("button", { name: "展开分镜与镜头" })).toHaveAttribute("aria-expanded", "false");
    // 正文按 Markdown 渲染，软换行合并进同一段落，精确文本匹配改为读阅读区整体文本。
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第一镜结尾");
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    expect(screen.getByRole("button", { name: "收起分镜与镜头" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    fireEvent.click(screen.getByRole("button", { name: "第二镜分镜" }));
    expect(screen.getAllByTestId("tree-shot")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "收起分镜与镜头" }));
    expect(screen.getByRole("button", { name: "第二镜分镜", hidden: true })).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    expect(screen.getByRole("button", { name: "第二镜分镜" })).toHaveAttribute("aria-current", "true");
    expect(screen.getAllByTestId("tree-shot")).toHaveLength(3);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
  });

  it("窗口变窄自动收树，重新变宽还原默认值，用户明确展开后不被尺寸变化覆盖", () => {
    const resize = installCompactViewport(false);
    render(<WorkspaceDocuments step="storyboard" documents={documents} />);
    fireEvent.click(screen.getByRole("button", { name: "第二镜分镜" }));
    resize(true);
    expect(screen.getByRole("button", { name: "展开分镜与镜头" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
    resize(false);
    expect(screen.getByRole("button", { name: "收起分镜与镜头" })).toHaveAttribute("aria-expanded", "true");
    resize(true);
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    resize(false);
    resize(true);
    expect(screen.getByRole("button", { name: "收起分镜与镜头" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "第二镜分镜" })).toHaveAttribute("aria-current", "true");
  });

  it("内容树可收起并保留文档选择；深链接镜头改变时真实换文档", () => {
    const view = render(<WorkspaceDocuments step="storyboard" documents={documents} />);
    fireEvent.click(screen.getByRole("button", { name: "第二镜分镜" }));
    expect(window.location.hash).toContain("document=");
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
    fireEvent.click(screen.getByRole("button", { name: "收起分镜与镜头" }));
    expect(screen.getByTestId("workspace-content-tree")).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    expect(screen.getByRole("button", { name: "第二镜分镜" })).toHaveAttribute("aria-current", "true");
    view.rerender(<WorkspaceDocuments step="storyboard" params={{ shot: "shot-001" }} documents={documents} />);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第一镜结尾");
  });

  it("异步材料切换项目后不会泄露旧项目正文或吞掉读取错误", async () => {
    let resolveOld: ((result: { documents: WorkspaceDocument[] }) => void) | undefined;
    const loader = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; })).mockRejectedValueOnce(new Error("文档不可用"));
    const view = render(<WorkspaceDocuments step="planning" loadDocuments={loader} />);
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/另一个项目" });
    view.rerender(<WorkspaceDocuments step="planning" loadDocuments={loader} />);
    await screen.findByRole("alert");
    await act(async () => { resolveOld?.({ documents }); });
    // 阅读区可能已因错误态不存在，故按 textContent 判断而非断言元素缺失。
    const reader = screen.queryByTestId("document-reader");
    expect(reader?.textContent ?? "").not.toContain("第一镜结尾");
    expect(screen.getByRole("alert")).toHaveTextContent("文档不可用");
  });

  it("项目内跨步重新匹配同一镜头，另一个项目保持选择隔离", () => {
    const view = render(<WorkspaceDocuments step="images" documents={documents} />);
    fireEvent.click(screen.getByRole("button", { name: "第二镜分镜" }));
    view.rerender(<WorkspaceDocuments step="videos" documents={documents} />);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
    view.rerender(<WorkspaceDocuments step="images" documents={documents} />);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第二镜结尾");
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/选择隔离项目" });
    view.rerender(<WorkspaceDocuments step="images" documents={documents} />);
    expect(screen.getByTestId("document-reader")).toHaveTextContent("第一镜结尾");
  });

  it("六步骤、任务、交付与可选页真可访问，共用一份导航且旧工作台转分镜", async () => {
    const api = routingApiRequest([
      { method: "GET", path: /^\/api\/proposals\?status=/, respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/sequence", respond: () => okBody({ fileExists: false, version: 1, updatedAt: null, segments: [] }) },
      { method: "GET", path: /^\/api\/project\/media-assets/, respond: () => okBody({ assets: [], warnings: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ projectRoot: "E:/夹具/夹具项目", projectName: "夹具项目", mode: "content-tree", scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-11-25T00:00:00.000Z" }) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [] }) },
    ]);
    const bridge = installDesktopStub({ apiRequest: api });
    const loader = vi.fn(async (step: DocumentStep) => ({ documents: documents.map((document) => ({ ...document, content: `${step}完整正文` })) }));
    window.location.hash = "#/planning";
    render(<App loadDocuments={loader} />);
    for (const page of ["planning", "settings", "storyboard", "images", "videos", "production", "publish", "generation", "delivery"]) {
      await act(async () => { window.location.hash = `#/${page}`; window.dispatchEvent(new HashChangeEvent("hashchange")); });
      await waitFor(() => expect(screen.getAllByRole("navigation", { name: "项目导航" })).toHaveLength(1));
      const expectedHref = page === "delivery" ? "#/production" : `#/${page}`;
      expect(screen.getByTestId("project-navigation").querySelector('[aria-current="page"]')?.getAttribute("href")?.split("?")[0]).toBe(expectedHref);
      if (page === "publish") expect(screen.getByTestId("step-publish")).toBeInTheDocument();
      else if (page === "delivery" || page === "production") expect(await screen.findByTestId("sequence-page")).toBeInTheDocument();
      else if (page === "planning") {
        expect(await screen.findByTestId("script-workspace")).toBeInTheDocument();
        expect(screen.queryByTestId("workspace-documents")).toBeNull();
      }
      else if (page === "storyboard") expect(await screen.findByTestId("storyboard-workspace")).toBeInTheDocument();
      else if (page === "settings") expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();
      else if (page === "images") {
        await waitFor(() => expect(screen.getByTestId("step-images").querySelector(".pg-images")).not.toBeNull());
        expect(screen.queryByTestId("workspace-documents")).toBeNull();
      }
      else if (page === "videos") {
        await waitFor(() => expect(screen.getByTestId("step-videos").querySelector(".pg-videos")).not.toBeNull());
        expect(screen.queryByTestId("workspace-documents")).toBeNull();
      }
    }
    await act(async () => { window.location.hash = "#/workbench?shot=shot-002"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(await screen.findByTestId("step-storyboard")).toBeInTheDocument();
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("Step 4/5 默认挂载专属三栏工作台并隐藏旧生成按钮，?document= 深链自动迁移到对应工作台", async () => {
    const step4Fixture = {
      projectRoot: "E:/夹具/夹具项目",
      projectName: "夹具项目",
      aspectRatio: "16:9",
      projectDefaultAvoidTerms: ["水印", "模糊"],
      defaultImageModelKey: "lib-image-2.6-s",
      defaultImagePlatform: "gpt-image-2",
      libraryItems: [],
      shots: [
        {
          shotId: "shot-001",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "开场推门",
          activeKeyframeId: "keyframe-01",
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "推门入画",
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
              fileExists: true,
              isCustomAdded: false,
              syncState: "auto",
              autoUpdatedFromUpstream: false,
              fileSha256: "a".repeat(64),
              storedBaseSha256: "b".repeat(64),
              upstreamBaseSha256: "b".repeat(64),
              modelKey: "lib-image-2.6-s",
              platform: "gpt-image-2",
              params: { ratio: "16:9", resolution: "2K", count: 1 },
              avoidMode: "inherit",
              avoidTerms: ["水印", "模糊"],
              avoidTermsEn: ["watermark", "blurry"],
              projectDefaultAvoidTerms: ["水印", "模糊"],
              referenceOrder: [],
              unlinkedRefs: [],
              leadText: "",
              visualBody: "中景推门镜头",
              avoidTail: "避免：水印、模糊。",
              assembledPrompt: "中景推门镜头\n\n避免：水印、模糊。",
              upstreamText: "中景推门镜头\n\n避免：水印、模糊。",
              manualText: "中景推门镜头\n\n避免：水印、模糊。",
              wordCount: 16,
              warnings: [],
              candidates: [],
            },
          ],
        },
      ],
    };
    const step5Fixture = {
      projectRoot: "E:/夹具/夹具项目",
      projectName: "夹具项目",
      aspectRatio: "16:9",
      projectDefaultStyleLimit: "写实胶片质感",
      defaultVideoModelKey: "star-video2.5",
      libraryItems: [],
      shots: [
        {
          shotId: "shot-001",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "开场推门",
          relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
          mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
          fileExists: true,
          syncState: "auto",
          autoUpdatedFromUpstream: false,
          fileSha256: "c".repeat(64),
          storedBaseSha256: "d".repeat(64),
          upstreamBaseSha256: "d".repeat(64),
          modelKey: "star-video2.5",
          modeType: "mixed2video",
          isFrames2Video: false,
          frames2VideoNotice: null,
          params: { ratio: "16:9", duration: 5, resolution: "720p" },
          targetDurationSeconds: 5,
          durationWarning: null,
          includeSegmentDuration: false,
          styleLimitMode: "inherit",
          styleLimit: "写实胶片质感",
          projectDefaultStyleLimit: "写实胶片质感",
          soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
          soundConflicts: [],
          strippedImageFlags: [],
          referenceOrder: [],
          unlinkedRefs: [],
          leadBinding: "",
          overviewTask: "推门入店",
          segments: [{ storyboardId: "storyboard-01", number: 1, durationSeconds: 5, rawText: "镜头1：推门走进店内", renderedText: "镜头1：推门走进店内" }],
          tailStyle: "写实胶片质感。 保留环境声、无配乐、无字幕。",
          assembledPrompt: "推门入店\n\n镜头1：推门走进店内\n\n写实胶片质感。 保留环境声、无配乐、无字幕。",
          upstreamText: "推门入店\n\n镜头1：推门走进店内\n\n写实胶片质感。 保留环境声、无配乐、无字幕。",
          manualText: "推门入店\n\n镜头1：推门走进店内\n\n写实胶片质感。 保留环境声、无配乐、无字幕。",
          wordCount: 40,
          warnings: [],
          keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "已全部审定通过。" },
          candidates: [],
        },
      ],
    };
    const api = routingApiRequest([
      { method: "GET", path: /^\/api\/proposals\?status=/, respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: /^\/api\/project\/media-assets/, respond: () => okBody({ assets: [], shotId: "shot-001", media: { totalAssets: 0, readyAssets: 0, pending: [] } }) },
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(step4Fixture) },
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(step5Fixture) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents }) },
    ]);
    installDesktopStub({ apiRequest: api });
    const loader = vi.fn(async () => ({ documents }));

    window.location.hash = "#/images";
    render(<App loadDocuments={loader} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成素材" })).not.toBeInTheDocument();

    await act(async () => { window.location.hash = "#/videos"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成素材" })).not.toBeInTheDocument();

    await act(async () => { window.location.hash = "#/images?document=分镜/第一镜.md"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect(screen.queryByTestId("document-reader")).toBeNull();
    expect(screen.queryByRole("button", { name: "生成素材" })).toBeNull();
    expect(loader).not.toHaveBeenCalled();
  });
});
