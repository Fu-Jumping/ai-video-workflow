// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/app.js";
import { resetWorkspaceSelections } from "../../src/ui/components/workspace/workspace-selection.js";
import { resetOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState } from "./helpers.js";

const docs = (step: string) => [1, 2].map((n) => ({ id: `${step}/镜${n}.md`, title: `${step}第${n}镜`, relPath: `${step}/镜${n}.md`, content: `${step}第${n}镜完整正文`, ...(step === "delivery" ? {} : { shotId: `shot-00${n}` }) }));
function setup() {
  const api = vi.fn(async (_method: string, path: string) => {
    if (path === "/api/project/refresh") return okBody(SUMMARY_FIXTURE);
    if (path === "/api/project/prompts/step4") return okBody({ projectRoot: SUMMARY_FIXTURE.projectRoot, projectName: "夹具项目", aspectRatio: "16:9", projectDefaultAvoidTerms: [], defaultImageModelKey: "lib-image-2.6-s", defaultImagePlatform: "gpt-image-2", libraryItems: [], shots: [] });
    if (path.startsWith("/api/project/documents")) return okBody({ documents: docs(new URL(`http://local${path}`).searchParams.get("step")!) });
    if (path.startsWith("/api/proposals?")) return okBody({ proposals: [] });
    if (path.startsWith("/api/media/assets")) return okBody({ assets: [], warnings: [] });
    if (path === "/api/review/queue") return okBody({ derivedAt: "now", proposals: [], shots: [] });
    if (path === "/api/sequence") return okBody({ fileExists: false, version: 1, updatedAt: null, segments: [] });
    if (path === "/api/sequence/draft") return okBody({ draft: null, confirmedFingerprint: null, conflict: false });
    if (path.startsWith("/api/static-preview")) return okBody({ source: "confirmed", sequenceFingerprint: null, sequenceUpdatedAt: null, previewFingerprint: null, draftRevision: null, draftConflict: false, isUnsavedDraft: false, segments: [], totalDurationSeconds: 0, canPlay: false });
    if (path === "/api/settings/write-mode") return okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" });
    if (path === "/api/drafts") return okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] });
    return okBody({ tasks: [] });
  });
  return { api, bridge: installDesktopStub({ apiRequest: api }) };
}
async function clickLink(name: string | RegExp) {
  await act(async () => { fireEvent.click(screen.getByRole("link", { name })); await new Promise((resolve) => setTimeout(resolve, 5)); });
}
beforeEach(() => { resetUiState(); resetWorkspaceSelections(); setOpenSummary(SUMMARY_FIXTURE); Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); resetUiState(); resetWorkspaceSelections(); });

describe("V-F App 统一对象行为", () => {
  it("第二镜真实点击跨分镜、图片、视频、集中审核返回始终挂载对应专属工作台且保持镜头参数", async () => {
    setup(); window.location.hash = "#/storyboard?shot=shot-002"; render(<App />);
    await screen.findByTestId("storyboard-workspace");
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
    await clickLink(/图片提示词/);
    await screen.findByTestId("images-workspace");
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
    expect(screen.queryByTestId("storyboard-workspace")).not.toBeInTheDocument();
    await clickLink(/视频提示词/);
    await screen.findByTestId("videos-workspace");
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
    await clickLink("集中审核"); await screen.findByTestId("review-page");
    await clickLink(/分镜脚本/);
    await screen.findByTestId("storyboard-workspace");
    expect(window.location.hash).toContain("shot=shot-002");
  });

  it("document-only 第二镜深链自动迁移至图片专属工作台且携带对应镜头参数", async () => {
    setup();
    window.location.hash = `#/images?document=${encodeURIComponent("images/镜2.md")}`;
    render(<App />);
    await screen.findByTestId("images-workspace");
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
    expect(screen.queryByTestId("generate-panel")).toBeNull();
    await waitFor(() => expect(window.location.hash).toContain("shot=shot-002"));
    expect(window.location.hash).not.toContain("document=");
  });

  it("delivery直链渲染成片工作台、不渲染废弃文档抽屉且支持浏览器后退", async () => {
    setup();
    window.location.hash = "#/storyboard?shot=shot-002";
    render(<App />);
    await screen.findByTestId("storyboard-workspace");

    await act(async () => {
      window.location.hash = `#/delivery?document=${encodeURIComponent("delivery/镜2.md")}`;
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await screen.findByTestId("sequence-page");
    expect(screen.queryByTestId("workspace-documents")).toBeNull();

    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await screen.findByTestId("storyboard-workspace");
    expect(window.location.hash).toContain("shot=shot-002");
  });

  it("renderer重挂且摘要丢失时从现有服务会话恢复，直接挂载专属工作台", async () => {
    const { api } = setup(); resetOpenSummary(); window.location.hash = `#/images?document=${encodeURIComponent("images/镜2.md")}`; render(<App />);
    await screen.findByTestId("images-workspace");
    expect(api.mock.calls.some(([method, path]) => method === "POST" && path === "/api/project/refresh")).toBe(true);
  });
});
