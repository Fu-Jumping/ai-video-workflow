// @vitest-environment jsdom
// 临时 UI 修补 —— App Shell 结构与关键交互回归：框架、步骤页无大标题、
// 分镜与镜头拖拽/键盘/复位、三级节点层级、首页大卡片、交付视图定位。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { ContentTree } from "../../src/ui/components/workspace/content-tree.js";
import { canonicalRoute, resolveRoute } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SUMMARY_FIXTURE, installDesktopStub, mediaBody, okBody, overviewBody, resetUiState } from "./helpers.js";

/**
 * 按端点返回正确形状的桥桩响应：OverviewPage 会直接读 media.pending.length
 * （src/ui/pages/overview-page.tsx:350）与 overview 的 issues/warnings/pendingProposals，
 * 一律回 { tasks: [] } 会让媒体状态缺 pending 而在渲染后抛未捕获异常。
 */
function appApiRequest() {
  return vi.fn(async (_method: string, path: string) => {
    if (path === "/api/project/overview") return overviewBody();
    if (path === "/api/project/media-status") return mediaBody();
    if (path === "/api/project/prompts/step4") {
      return okBody({
        projectRoot: SUMMARY_FIXTURE.projectRoot,
        projectName: SUMMARY_FIXTURE.projectName,
        aspectRatio: "16:9",
        projectDefaultAvoidTerms: [],
        defaultImageModelKey: "lib-image-2.6-s",
        defaultImagePlatform: "gpt-image-2",
        libraryItems: [],
        shots: [],
      });
    }
    if (path.startsWith("/api/proposals")) return okBody({ proposals: [] });
    return okBody({ tasks: [] });
  });
}

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  installDesktopStub({ apiRequest: appApiRequest() });
});
const originalScrollIntoView = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  resetUiState();
  // 交付定位用例会临时替换 DOM 原型上的 scrollIntoView，这里恢复，避免污染同文件后续用例。
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

const emptyDocuments = async () => ({ documents: [] });

describe("App Shell · 框架结构", () => {
  it("项目页由顶栏、左侧导航、底部步骤条与内嵌主内容面组成", () => {
    window.location.hash = "#/overview";
    render(<App loadDocuments={emptyDocuments} />);

    expect(screen.getByTestId("project-shell")).toHaveClass("app-shell");
    const titlebar = screen.getByTestId("app-titlebar");
    expect(titlebar).toHaveTextContent(SUMMARY_FIXTURE.projectName);
    expect(titlebar).toHaveTextContent("项目总览");
    expect(screen.getByTestId("titlebar-home")).toHaveAttribute("aria-label", "回到主页");
    expect(screen.queryByTestId("titlebar-assistant-toggle")).toBeNull();
    expect(screen.getAllByRole("navigation", { name: "项目导航" })).toHaveLength(1);
    expect(screen.getAllByRole("navigation", { name: "工作流步骤" })).toHaveLength(1);
    expect(screen.getByTestId("project-shell-page")).toHaveClass("app-surface");
    expect(screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page")).toHaveLength(1);
  });

  it("步骤页内部不再有大标题，页面名由应用顶栏给出且无助手开关", () => {
    window.location.hash = "#/images";
    render(<App loadDocuments={emptyDocuments} />);

    const step = screen.getByTestId("step-images");
    expect(step.querySelector(".workspace-page-header h1")).toBeNull();
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("关键帧生成");
    expect(screen.queryByTestId("titlebar-assistant-toggle")).toBeNull();
    expect(within(step).queryByRole("button", { name: "打开助手" })).toBeNull();
    expect(within(step).queryByRole("tab", { name: /修订提案/ })).toBeNull();
    expect(step.querySelector(".workspace-toolbar")).toBeNull();
  });

  it("旧路由 #/delivery?view=delivery 规范化到第 6 步 production（成片制作与导出）并保留 view 参数", () => {
    window.location.hash = "#/delivery?view=delivery";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "production", params: { view: "delivery" } });
    render(<ProjectShell current="production" view="delivery"><div /></ProjectShell>);
    expect(screen.getByRole("link", { name: "成片制作与导出" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("data-active", "true");
  });

  it("第 6 步成片制作与导出直接挂载 SequencePage，彻底消除「生产清单」字样", async () => {
    window.location.hash = "#/production";
    render(<App loadDocuments={emptyDocuments} />);
    expect(await screen.findByTestId("sequence-page")).toBeInTheDocument();
    expect(screen.queryByTestId("step-production")).toBeNull();
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("成片制作与导出");
    expect(document.body.textContent ?? "").not.toContain("生产清单");
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("href", "#/production");
  });

  it("步骤页去掉「本步材料」整行且不再内嵌重复的助手开关按钮", async () => {
    window.location.hash = "#/images";
    const view = render(<App loadDocuments={emptyDocuments} />);
    const step = screen.getByTestId("step-images");
    expect(step.querySelector(".workspace-page-header")).toBeNull();
    expect(step.textContent).not.toContain("本步材料");
    expect(step.querySelector(".workspace-toolbar")).toBeNull();

    // 旧 ?document= 深链接收敛到专属工作台且绝不挂载旧文档兜底、旧工具栏或助手开关
    window.location.hash = "#/images?document=04_关键帧生成/00_图片发片提示词总单.md";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    view.rerender(<App loadDocuments={emptyDocuments} />);
    const migratedStep = await screen.findByTestId("step-images");
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect(migratedStep.querySelector(".workspace-toolbar")).toBeNull();
    expect(migratedStep.querySelector('[data-testid="workspace-documents"]')).toBeNull();
    expect(migratedStep.querySelector("[data-chat-open]")).toBeNull();
  });

  it("主工作区在 .app-main-grid 下独占视图，无内置助手分栏", () => {
    window.location.hash = "#/images";
    render(<App loadDocuments={emptyDocuments} />);
    const mainGrid = screen.getByTestId("app-main-grid");
    const children = () => [...mainGrid.children].map((el) => el.getAttribute("data-testid") ?? el.className);
    expect(children()).toEqual(["project-shell-page"]);
    expect(screen.queryByTestId("assistant-resizer")).toBeNull();
    expect(screen.queryByTestId("assistant-pane")).toBeNull();
  });

  it("顶栏「项目位置」文件夹按钮调用 revealProject 在资源管理器中打开项目", async () => {
    window.location.hash = "#/overview";
    const stub = installDesktopStub({ apiRequest: appApiRequest() });
    render(<App loadDocuments={emptyDocuments} />);
    expect(screen.getByTestId("app-titlebar")).not.toHaveTextContent("本地工作台");

    fireEvent.click(screen.getByTestId("reveal-project"));
    await waitFor(() => expect(stub.revealProject).toHaveBeenCalledTimes(1));
  });

  it("旧链接 #/delivery?view=delivery 重定向到 production 后，在顺序表异步载入完成时滚动并高亮导出区", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    installDesktopStub({
      apiRequest: vi.fn(async (_method: string, apiPath: string) => {
        if (apiPath === "/api/sequence") return okBody({ fileExists: false, version: 1, updatedAt: null, segments: [] });
        if (apiPath === "/api/sequence/draft") return okBody({ draft: null, confirmedFingerprint: null, conflict: false });
        if (apiPath.startsWith("/api/static-preview")) return okBody({ source: "confirmed", sequenceFingerprint: null, sequenceUpdatedAt: null, previewFingerprint: null, draftRevision: null, draftConflict: false, isUnsavedDraft: false, segments: [], totalDurationSeconds: 0, canPlay: false });
        if (apiPath.startsWith("/api/media/assets") || apiPath.startsWith("/api/project/media-assets")) return okBody({ assets: [], warnings: [] });
        if (apiPath.startsWith("/api/proposals")) return okBody({ proposals: [] });
        return okBody({ tasks: [] });
      }),
    });
    window.location.hash = "#/delivery?view=delivery";
    render(<App loadDocuments={emptyDocuments} />);
    // 导出区在 loading 结束后才挂载；如果定位 effect 只看 params.view，这里会扑空且不会有高亮。
    const section = await screen.findByTestId("export-section", {}, { timeout: 5000 });
    // 定位 effect 在导出区挂载后的那一帧才跑，等它落地再断言，避免测试自身竞态。
    await waitFor(() => expect(section).toHaveClass("focus-flash"));
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("首页使用非对称双栏无描边舞台，顶栏提供设置入口且不挂载项目侧栏", () => {
    resetUiState();
    // 首页会读壳侧状态，重置后重新装桥桩（比项目页更严格，避免模拟无壳环境报错）。
    installDesktopStub({ apiRequest: vi.fn(async () => okBody({ tasks: [] })) });
    window.location.hash = "#/open";
    render(<App />);
    const stage = screen.getByTestId("start-stage");
    expect(stage).toHaveClass("start-stage");
    expect(within(stage).getByRole("heading", { name: "CraneFilm" })).toBeInTheDocument();
    expect(within(stage).getByRole("button", { name: /新建项目/ })).toBeInTheDocument();
    expect(within(stage).getByRole("button", { name: /打开项目/ })).toBeInTheDocument();
    expect(within(stage).getByTestId("recent-projects")).toBeInTheDocument();
    expect(screen.getByTestId("titlebar-settings")).toHaveAttribute("href", "#/app-settings");
    expect(screen.queryByRole("navigation", { name: "项目导航" })).not.toBeInTheDocument();
  });
});

describe("内容树 · 拖拽调宽与层级", () => {
  const renderTree = () => {
    render(<ContentTree
      summary={SUMMARY_FIXTURE}
      documents={[]}
      selectedDocument={null}
      onSelectDocument={() => undefined}
      onSelectShot={() => undefined}
    />);
    fireEvent.keyDown(screen.getByTestId("content-tree-resizer"), { key: "Enter" }); // 复位模块内记忆宽度
    return screen.getByTestId("content-tree-resizer");
  };

  it("手柄可鼠标拖拽，宽度钳制在 180–480 并同步到容器", () => {
    const resizer = renderTree();
    const tree = screen.getByTestId("workspace-content-tree");
    expect(resizer).toHaveAttribute("role", "separator");
    expect(resizer).toHaveAttribute("aria-valuemin", "180");
    expect(resizer).toHaveAttribute("aria-valuemax", "480");
    expect(resizer).toHaveAttribute("aria-valuenow", "248");
    expect(tree.style.flexBasis).toBe("248px");

    fireEvent.mouseDown(resizer, { clientX: 200 });
    fireEvent(window, new MouseEvent("mousemove", { clientX: 260 }));
    fireEvent(window, new MouseEvent("mouseup"));
    expect(screen.getByTestId("content-tree-resizer")).toHaveAttribute("aria-valuenow", "308");
    expect(screen.getByTestId("workspace-content-tree").style.flexBasis).toBe("308px");

    fireEvent.mouseDown(screen.getByTestId("content-tree-resizer"), { clientX: 200 });
    fireEvent(window, new MouseEvent("mousemove", { clientX: 900 }));
    fireEvent(window, new MouseEvent("mouseup"));
    expect(screen.getByTestId("content-tree-resizer")).toHaveAttribute("aria-valuenow", "480");
  });

  it("键盘 ←/→、Home/End 与双击复位均可调宽", () => {
    const resizer = renderTree();
    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(resizer).toHaveAttribute("aria-valuenow", "272");
    fireEvent.keyDown(resizer, { key: "ArrowLeft" });
    expect(resizer).toHaveAttribute("aria-valuenow", "248");
    fireEvent.keyDown(resizer, { key: "Home" });
    expect(resizer).toHaveAttribute("aria-valuenow", "180");
    fireEvent.keyDown(resizer, { key: "End" });
    expect(resizer).toHaveAttribute("aria-valuenow", "480");
    fireEvent.dblClick(resizer);
    expect(resizer).toHaveAttribute("aria-valuenow", "248");
  });

  it("场 / 镜头组 / 镜头三种节点各有独立层级标记与形状类", () => {
    renderTree();
    expect(document.querySelectorAll('.tree-scene[data-level="scene"]').length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".tree-disclosure--scene").length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.tree-group[data-level="group"]').length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".tree-disclosure--group").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    const shots = screen.getAllByTestId("tree-shot");
    expect(shots.length).toBeGreaterThan(0);
    expect(shots.every((row) => row.classList.contains("tree-shot"))).toBe(true);
    expect(document.querySelectorAll(".tree-shot__bullet").length).toBe(shots.length);
  });

  it("折叠时隐藏拖拽手柄，展开后恢复并保留用户调过的宽度", () => {
    const resizer = renderTree();
    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(resizer).toHaveAttribute("aria-valuenow", "272");
    fireEvent.click(screen.getByRole("button", { name: "收起分镜与镜头" }));
    expect(screen.queryByTestId("content-tree-resizer")).not.toBeInTheDocument();
    expect(screen.getByTestId("workspace-content-tree")).toHaveAttribute("data-collapsed", "true");
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    expect(screen.getByTestId("content-tree-resizer")).toHaveAttribute("aria-valuenow", "272");
  });
});
