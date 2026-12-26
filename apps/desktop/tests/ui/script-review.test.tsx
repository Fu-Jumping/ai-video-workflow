// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import type { WorkspaceDocument } from "../../src/ui/components/workspace/document-source.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const script = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/script-tests/04-yunshang-zaoshi/剧本.md"),
  "utf8"
);
const SCRIPT = "01_概念策划/剧本.md";
const KERNEL = "01_概念策划/故事内核.md";
const BRIEF = "00_前期研究/04_创作简报.md";
const ROUND = "创作轮次/第 3 轮.md";

function makeDoc(id: string, title: string, content: string): WorkspaceDocument {
  return { id, title, relPath: id, content };
}

const documents: WorkspaceDocument[] = [
  makeDoc(SCRIPT, "云上早市", script),
  makeDoc(KERNEL, "故事内核", "# 故事内核\n\n## 核心冲突\n\n修伞匠害怕离开小镇。\n"),
  makeDoc(BRIEF, "创作简报", "# 创作简报\n\n云上早市的改编边界。\n"),
  makeDoc(ROUND, "第 3 轮", "# 第 3 轮\n\n场景二：外景，小镇石阶，清晨\n"),
];

function install(): void {
  installDesktopStub({ apiRequest: routingApiRequest([
    { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
    { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
    { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "" }) },
  ]) });
}

/** 工具栏收敛为单行后，参考图/关联资料等入口收进「更多操作」菜单。 */
function openMoreMenu(): void {
  fireEvent.click(screen.getByTestId("script-more-toggle"));
  expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
}

beforeEach(() => { resetUiState(); resetScriptMemories(); installZeroExternalProbe(); });
afterEach(() => {
  try { expectNoExternalCalls(); } finally { restoreZeroExternalProbe(); }
  cleanup(); resetUiState(); resetScriptMemories();
});

describe("剧本阅读与审阅", () => {
  it("默认进入剧本审阅，五场连续、对白分组、场首信息可核实", () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    expect(screen.getByTestId("script-workspace")).toBeInTheDocument();
    expect(screen.getAllByTestId("script-scene")).toHaveLength(5);
    expect(screen.getByRole("tab", { name: "阅读" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("script-current")).toHaveTextContent("第 01 场");
    expect(screen.getByText("修伞铺")).toBeInTheDocument();
    expect(screen.getByText("内景")).toBeInTheDocument();
    expect(screen.getByText("清晨前")).toBeInTheDocument();
    expect(screen.getAllByTestId("script-dialogue").length).toBeGreaterThanOrEqual(35);
    expect(screen.getAllByTestId("script-dialogue-group").length).toBeGreaterThan(0);
    for (const toggle of screen.getAllByTestId("script-scene-toggle")) expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("script-directory-toggle")).toHaveTextContent("");
  });

  it("场独立开合，右栏目录先展开目标场再定位并同步当前场号，已移除快速目录悬浮球", async () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    const toggles = screen.getAllByTestId("script-scene-toggle");
    fireEvent.click(toggles[0]!);
    fireEvent.click(toggles[2]!);
    expect(toggles[0]).toHaveAttribute("aria-expanded", "false");
    expect(toggles[2]).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("沈安哥，你听见了吗？天上有人叫卖。")).toBeInTheDocument();
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByTestId("script-directory-toggle"));
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByTestId("script-directory-toggle"));
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    const entries = screen.getAllByTestId("script-directory-entry");
    expect(entries).toHaveLength(5);
    fireEvent.click(entries[2]!);
    expect(toggles[2]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("script-current")).toHaveTextContent("第 03 场");
    expect(toggles[2]).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(screen.getAllByTestId("script-scene-heading")[2]).toHaveFocus());
    fireEvent.click(screen.getByTestId("script-directory-toggle"));

    expect(screen.queryByTestId("script-quick-toggle")).toBeNull();
    fireEvent.click(screen.getByTestId("script-directory-toggle"));
    fireEvent.click(screen.getAllByTestId("script-directory-entry")[4]!);
    expect(screen.getByTestId("script-current")).toHaveTextContent("第 05 场");
  });

  it("更多菜单支持点击外部与 Escape 关闭", () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    openMoreMenu();
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();

    openMoreMenu();
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();
  });

  it("切视图按同一源段定位，原文与资料就地打开并回到触发焦点", async () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    fireEvent.click(screen.getByRole("tab", { name: "文档" }));
    expect(screen.getByRole("tab", { name: "文档" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("script-review")).not.toBeInTheDocument();
    expect(screen.getByTestId("markdown-view")).toHaveTextContent("修伞匠");
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("script-directory-entry").length).toBeGreaterThan(5);
    fireEvent.click(screen.getByRole("tab", { name: "阅读" }));
    expect(screen.getAllByTestId("script-scene")).toHaveLength(5);

    const original = screen.getAllByTestId("script-scene-original")[1]!;
    fireEvent.click(original);
    expect(screen.getByTestId("script-panel")).toHaveTextContent("场景二：外景，小镇石阶，清晨");
    expect(screen.getByTestId("script-panel")).toHaveTextContent("第三十级");
    fireEvent.click(screen.getByTestId("script-panel-close"));
    expect(screen.queryByTestId("script-panel")).not.toBeInTheDocument();
    await waitFor(() => expect(original).toHaveFocus());

    openMoreMenu();
    fireEvent.click(screen.getByTestId("script-source-toggle"));
    expect(screen.getByTestId("script-panel")).toBeInTheDocument();
    expect(screen.getAllByTestId("script-source-link").length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getAllByTestId("script-source-link")[0]!);
    expect(screen.getByTestId("script-panel")).toHaveTextContent("修伞匠害怕离开小镇");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("script-panel")).not.toBeInTheDocument();
  });

  it("切文件与切视图保持各自阅读区与场结构", async () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    fireEvent.click(screen.getByText("故事内核"));
    expect(screen.getAllByTestId("script-file")[1]).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("region", { name: "故事内核阅读区" })).toBeInTheDocument();
    expect(screen.getByTestId("story-core-cards")).toBeInTheDocument();
    expect(screen.getByTestId("story-core-coreConflict")).toHaveValue("修伞匠害怕离开小镇。");
    fireEvent.click(screen.getByRole("tab", { name: "文档" }));
    expect(screen.getByTestId("markdown-view")).toHaveTextContent("核心冲突");
    fireEvent.click(screen.getByRole("tab", { name: "阅读" }));
    fireEvent.click(screen.getAllByTestId("script-file")[0]!);
    expect(screen.getAllByTestId("script-scene")).toHaveLength(5);

    fireEvent.click(screen.getByRole("tab", { name: "文档" }));
    expect(screen.getByRole("tab", { name: "文档" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("markdown-view")).toBeInTheDocument();
    expect(screen.queryAllByTestId("script-scene")).toHaveLength(0);
    fireEvent.click(screen.getByRole("tab", { name: "阅读" }));
    expect(screen.getAllByTestId("script-scene")).toHaveLength(5);
  });

  it("打开关联资料面板后关闭，保持当前选中文件与阅读位置", async () => {
    install();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    const reader = screen.getByTestId("script-reader");
    reader.scrollTop = 180;
    fireEvent.scroll(reader);

    openMoreMenu();
    fireEvent.click(screen.getByTestId("script-source-toggle"));
    expect(screen.getByTestId("script-panel")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("script-panel-close"));
    expect(screen.queryByTestId("script-panel")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("script-file")[0]).toHaveAttribute("aria-current", "page");
    expect(reader.scrollTop).toBe(180);
  });

  it("其他材料按真实文件夹层级分组，研究缺口如实显示", () => {
    installDesktopStub({ apiRequest: routingApiRequest([]) });
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} warnings={["00_前期研究/03_主题归纳.md：文件缺失。"]} />);
    expect(screen.getByTestId("script-research-group")).toBeInTheDocument();
    expect(screen.getByTestId("script-research-gap")).toHaveTextContent("03_主题归纳.md");
    expect(screen.getByTestId("script-folder")).toHaveTextContent("创作轮次");
    expect(screen.getByText("第 3 轮")).toBeInTheDocument();
  });

  it("分镜引用同名但路径不一致时按歧义缺口处理，不伪造下游关联", async () => {
    installDesktopStub({ apiRequest: routingApiRequest([
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [{ groups: [{ shots: [{
        shotId: "shot-x", name: "歧义镜头", summaryRelPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        script: { relPath: "01_概念策划/另一版剧本.md", range: "20-40", raw: "对应剧本：`01_概念策划/另一版剧本.md`（20-40）" },
      }] }] }] }) },
    ]) });
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents} />);
    openMoreMenu();
    fireEvent.click(screen.getByTestId("script-source-toggle"));
    expect(await screen.findByTestId("script-source-ambiguous")).toHaveTextContent("发现不一致的剧本路径引用，未自动关联");
    expect(screen.queryByText("下游分镜 · 歧义镜头")).not.toBeInTheDocument();
    expect(screen.getByTestId("script-source-gap")).toBeInTheDocument();
  });

  it("研究未启用时省略研究组，启用且缺文件时显示真实缺口", () => {
    installDesktopStub({ apiRequest: routingApiRequest([]) });
    const { unmount } = render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents.slice(0, 2)} researchEnabled={false} />);
    expect(screen.queryByTestId("script-research-group")).not.toBeInTheDocument();
    unmount();
    render(<ScriptWorkspace projectRoot="E:/夹具/策划项目" documents={documents.slice(0, 2)} researchEnabled={true} warnings={["00_前期研究/03_主题归纳.md：文件缺失。"]} />);
    expect(screen.getByTestId("script-research-group")).toBeInTheDocument();
    expect(screen.getByTestId("script-research-gap")).toHaveTextContent("03_主题归纳.md");
  });
});
