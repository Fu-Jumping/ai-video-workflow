// @vitest-environment jsdom
// 项目记忆 —— 存储层（落盘 / 去重 / 上限 / 容错）、首页一键打开、标题栏快捷菜单。
// 全部走真实调用链：组件 → api-client → window.desktop 桥桩，不调任何真实服务。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import {
  MAX_RECENT_PROJECTS,
  RECENT_PROJECTS_STORAGE_KEY,
  clearRecentProjects,
  forgetRecentProject,
  getRecentProjects,
  rememberRecentProject,
} from "../../src/ui/lib/recent-projects.js";
import { setOpenSummary, getOpenSummary } from "../../src/ui/lib/session-store.js";
import { errorBody, installDesktopStub, mediaBody, okBody, overviewBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";

const OTHER = { projectName: "另一个项目", projectRoot: "E:/夹具/另一个项目" };

/** 模拟「下次再进入」：只丢掉内存缓存，保留 localStorage，让模块重新读盘。 */
function simulateRestart(): void {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: RECENT_PROJECTS_STORAGE_KEY });
  window.dispatchEvent(event);
}

beforeEach(() => { resetUiState(); });
afterEach(() => { cleanup(); resetUiState(); });

describe("项目记忆 · 存储层", () => {
  it("成功打开后落盘：下次进入仍读得回清单", () => {
    rememberRecentProject(OTHER);
    expect(JSON.parse(window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY) ?? "[]")).toHaveLength(1);
    simulateRestart();
    expect(getRecentProjects()).toEqual([expect.objectContaining({ ...OTHER, openedAt: expect.any(String) })]);
  });

  it("同项目去重置顶并改名，路径大小写 / 分隔符 / 尾斜杠差异视为同一项目", () => {
    rememberRecentProject(SUMMARY_FIXTURE);
    rememberRecentProject({ projectName: "改名后的夹具项目", projectRoot: "e:\\夹具\\夹具项目\\" });
    expect(getRecentProjects()).toHaveLength(1);
    expect(getRecentProjects()[0]).toMatchObject({ projectName: "改名后的夹具项目", projectRoot: "e:\\夹具\\夹具项目\\" });
  });

  it("超出上限只保留最近打开的项目", () => {
    for (let index = 0; index < MAX_RECENT_PROJECTS + 2; index += 1) {
      rememberRecentProject({ projectName: `项目 ${index}`, projectRoot: `E:/夹具/项目-${index}` });
    }
    const roots = getRecentProjects().map((item) => item.projectRoot);
    expect(roots).toHaveLength(MAX_RECENT_PROJECTS);
    expect(new Set(roots).size).toBe(MAX_RECENT_PROJECTS);
    expect(getRecentProjects()[0]?.projectName).toBe(`项目 ${MAX_RECENT_PROJECTS + 1}`);
    expect(roots).not.toContain("E:/夹具/项目-0");
  });

  it("损坏 / 非法数据不抛错，移除与清空按预期工作", () => {
    window.localStorage.setItem(RECENT_PROJECTS_STORAGE_KEY, "{不是 JSON");
    simulateRestart();
    expect(getRecentProjects()).toEqual([]);
    window.localStorage.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify([{ projectRoot: "" }, null, 3, OTHER]));
    simulateRestart();
    expect(getRecentProjects()).toEqual([expect.objectContaining(OTHER)]);
    forgetRecentProject(OTHER.projectRoot);
    expect(getRecentProjects()).toEqual([]);
    rememberRecentProject(OTHER);
    clearRecentProjects();
    expect(getRecentProjects()).toEqual([]);
    expect(window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY)).toBeNull();
  });

  it("重载后恢复项目（setOpenSummary）也会自动记住", () => {
    setOpenSummary({ ...SUMMARY_FIXTURE, ...OTHER });
    expect(getRecentProjects()[0]).toMatchObject(OTHER);
  });
});

describe("项目记忆 · 打开项目页一键打开", () => {
  it("首次进入显示空态；写入记忆后订阅刷新出条目", () => {
    installDesktopStub();
    render(<OpenProjectPage />);
    expect(screen.getByTestId("recent-projects-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("recent-project-item")).toBeNull();

    act(() => { rememberRecentProject(OTHER); });
    expect(screen.getAllByTestId("recent-project-item")).toHaveLength(1);
    expect(screen.getByTestId("recent-project-item")).toHaveTextContent(OTHER.projectName);
    expect(screen.queryByText("上次打开")).toBeNull();
    expect(screen.queryByText("可用")).toBeNull();
  });

  it("点最近项目：携带该路径调 POST /api/project/open，成功后跳总览", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub({ apiRequest: vi.fn(async () => okBody(SUMMARY_FIXTURE)) });
    act(() => { rememberRecentProject(OTHER); });
    render(<OpenProjectPage />);

    await user.click(screen.getByRole("button", { name: `快速打开 ${OTHER.projectName}` }));
    await waitFor(() => {
      expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/open", { path: OTHER.projectRoot });
    });
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
    expect(getOpenSummary()).toEqual(SUMMARY_FIXTURE);
  });

  it("移除记忆只删清单，不发打开请求", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub();
    act(() => { rememberRecentProject(OTHER); });
    render(<OpenProjectPage />);

    await user.click(screen.getByRole("button", { name: `从记忆中移除 ${OTHER.projectName}` }));
    expect(screen.getByTestId("recent-projects-empty")).toBeInTheDocument();
    expect(stub.apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/open", expect.anything());
    expect(stub.apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/create", expect.anything());
  });

  it("最近项目已失效：展示结构化错误、回填路径便于重试，记忆仍保留", async () => {
    const user = userEvent.setup();
    installDesktopStub({
      apiRequest: vi.fn(async () => errorBody("project-not-found", `路径不存在：${OTHER.projectRoot}`)),
    });
    act(() => { rememberRecentProject(OTHER); });
    render(<OpenProjectPage />);

    await user.click(screen.getByRole("button", { name: `快速打开 ${OTHER.projectName}` }));
    const errorArea = await screen.findByTestId("open-error");
    expect(errorArea).toHaveTextContent("找不到这个文件夹");
    expect(screen.queryByTestId("open-error-details")).toBeNull();
    await user.click(screen.getByTestId("open-error-details-toggle"));
    expect(screen.getByTestId("open-error-details")).toHaveTextContent("project-not-found");
    expect(screen.getByLabelText("项目路径")).toHaveValue(OTHER.projectRoot);
    expect(window.location.hash).toBe("");
    expect(getRecentProjects()).toEqual([expect.objectContaining(OTHER)]);
  });
});

describe("项目记忆 · 标题栏快捷菜单", () => {
  /** App 挂载总览页会并发拉概览/媒体/任务，夹具必须给每个端点合法形状。 */
  const appBridge = (openResult: () => ReturnType<typeof okBody>) => installDesktopStub({
    apiRequest: vi.fn(async (_method: string, path: string) => {
      if (path === "/api/project/open") return openResult();
      if (path === "/api/project/overview") return overviewBody();
      if (path === "/api/project/media-status") return mediaBody();
      if (path.startsWith("/api/proposals")) return okBody({ proposals: [] });
      return okBody({ tasks: [] });
    }),
  });

  it("首次使用没有记忆：标题栏不出现快捷入口", () => {
    appBridge(() => okBody(SUMMARY_FIXTURE));
    window.location.hash = "#/overview";
    setOpenSummary(SUMMARY_FIXTURE);
    clearRecentProjects();
    render(<App loadDocuments={async () => ({ documents: [] })} />);
    expect(screen.queryByRole("button", { name: "最近项目" })).toBeNull();
  });

  it("项目页展开菜单后一键切回以前打开的项目", async () => {
    const user = userEvent.setup();
    const stub = appBridge(() => okBody(SUMMARY_FIXTURE));
    window.location.hash = "#/overview";
    setOpenSummary(SUMMARY_FIXTURE);
    act(() => { rememberRecentProject(OTHER); });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    const trigger = screen.getByRole("button", { name: "最近项目" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    const menu = screen.getByTestId("recent-projects-menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(2);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    await user.click(within(menu).getByRole("menuitem", { name: `快速打开 ${OTHER.projectName}` }));
    await waitFor(() => {
      expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/open", { path: OTHER.projectRoot });
    });
    expect(window.location.hash).toBe("#/overview");
  });

  it("快捷打开失败：菜单内就地提示，不影响当前项目", async () => {
    const user = userEvent.setup();
    appBridge(() => errorBody("not-a-project", "该目录不是创作项目"));
    window.location.hash = "#/overview";
    setOpenSummary(SUMMARY_FIXTURE);
    act(() => { rememberRecentProject(OTHER); });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    await user.click(screen.getByRole("button", { name: "最近项目" }));
    const menu = screen.getByTestId("recent-projects-menu");
    await user.click(within(menu).getByRole("menuitem", { name: `快速打开 ${OTHER.projectName}` }));
    expect(await within(menu).findByRole("alert")).toHaveTextContent("该目录不是创作项目");
    expect(window.location.hash).toBe("#/overview");
    expect(getRecentProjects()).toHaveLength(2);
  });
});
