// @vitest-environment jsdom
// E1 界面测试 —— 重构后开始页：一步直达打开已有作品、折叠式手动位置输入、新建作品弹窗、
// 去技术化报错（默认隐藏错误码与细节）、P-1 超时看门狗与并发防串。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { errorBody, installDesktopStub, okBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";
import { getOpenSummary } from "../../src/ui/lib/session-store.js";
import { getRecentProjects } from "../../src/ui/lib/recent-projects.js";

beforeEach(() => {
  resetUiState();
});

afterEach(() => {
  cleanup();
});

describe("打开项目页 · 主操作与手动位置输入", () => {
  it("打开已有作品：取消选择不发请求；选定目录后一步直达打开并跳转总览", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub({
      apiRequest: vi.fn(async () => okBody(SUMMARY_FIXTURE)),
      selectDirectory: vi.fn(async () => null),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-existing-button"));
    await waitFor(() => expect(stub.selectDirectory).toHaveBeenCalledTimes(1));
    expect(stub.apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/open", expect.anything());
    expect(window.location.hash).toBe("");

    (stub.selectDirectory as ReturnType<typeof vi.fn>).mockResolvedValueOnce("E:/夹具/夹具项目");
    await user.click(screen.getByTestId("open-existing-button"));

    await waitFor(() => {
      expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/open", { path: "E:/夹具/夹具项目" });
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("#/overview");
    });
    expect(getOpenSummary()).toEqual(SUMMARY_FIXTURE);
    expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();
  });

  it("手动输入位置默认收起，展开后可输入路径并按回车或点打开", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub({
      apiRequest: vi.fn(async () => okBody(SUMMARY_FIXTURE)),
    });
    render(<OpenProjectPage />);

    expect(screen.queryByTestId("manual-path-box")).toBeNull();
    await user.click(screen.getByTestId("toggle-manual-path"));
    const input = screen.getByLabelText("项目路径");
    await user.type(input, "E:/夹具/手填项目");
    await user.click(screen.getByTestId("manual-open-submit"));

    await waitFor(() => {
      expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/open", { path: "E:/夹具/手填项目" });
    });
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
  });

  it("空路径点击手动打开：展开并就地提示且不发请求", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub();
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("toggle-manual-path"));
    await user.click(screen.getByTestId("manual-open-submit"));

    expect(screen.getByTestId("open-error")).toHaveTextContent("未填写路径");
    expect(stub.apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/open", expect.anything());
  });

  it("失败默认展示大白话原因与做法，点击查看详情才展示错误码", async () => {
    const user = userEvent.setup();
    const stub = installDesktopStub({
      apiRequest: vi.fn(async () =>
        errorBody("not-a-project", "所选文件夹不是创作项目（缺少 project.config.yaml）：E:/random"),
      ),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("toggle-manual-path"));
    await user.type(screen.getByLabelText("项目路径"), "E:/random");
    await user.click(screen.getByTestId("manual-open-submit"));

    const errorArea = await screen.findByTestId("open-error");
    expect(errorArea).toHaveTextContent("所选文件夹不是创作项目");
    expect(errorArea).toHaveTextContent("缺少创作项目标识");
    expect(errorArea).not.toHaveTextContent("not-a-project");
    expect(errorArea).not.toHaveTextContent("project.config.yaml");
    expect(screen.queryByTestId("open-error-details")).toBeNull();

    await user.click(screen.getByTestId("open-error-details-toggle"));
    expect(screen.getByTestId("open-error-details")).toHaveTextContent("not-a-project");
    expect(window.location.hash).toBe("");
    expect(stub.apiRequest.mock.calls.filter(([method, url]) => method === "POST" && url === "/api/project/open")).toHaveLength(1);
    expect(screen.getByTestId("manual-open-submit")).toBeEnabled();
  });

  it("选中空文件夹打开失败时，提供在此文件夹直接新建快捷动作", async () => {
    const user = userEvent.setup();
    const api = vi.fn(async (_m: string, url: string) => {
      if (url === "/api/project/open") return errorBody("empty-directory", "空目录");
      if (url === "/api/project/create") return okBody(SUMMARY_FIXTURE);
      return okBody({ tasks: [] });
    });
    installDesktopStub({
      apiRequest: api,
      selectDirectory: vi.fn(async () => "E:/新建/空目录"),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-existing-button"));
    const createHereBtn = await screen.findByTestId("error-create-here");
    await user.click(createHereBtn);

    await waitFor(() => expect(api).toHaveBeenCalledWith("POST", "/api/project/create", { path: "E:/新建/空目录" }));
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
  });

  it("遇到异常退出锁标记时，支持一键接管后继续打开", async () => {
    const user = userEvent.setup();
    const api = vi.fn(async (_m: string, url: string, body?: unknown) => {
      if (url === "/api/project/open") {
        const payload = body as { takeoverStaleLock?: boolean };
        if (payload.takeoverStaleLock) return okBody(SUMMARY_FIXTURE);
        return errorBody("project-locked-stale", "发现过期锁");
      }
      return okBody({ tasks: [] });
    });
    installDesktopStub({ apiRequest: api, selectDirectory: vi.fn(async () => "E:/夹具/锁目录") });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-existing-button"));
    const takeoverBtn = await screen.findByTestId("error-takeover-lock");
    await user.click(takeoverBtn);

    await waitFor(() =>
      expect(api).toHaveBeenCalledWith("POST", "/api/project/open", { path: "E:/夹具/锁目录", takeoverStaleLock: true }),
    );
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
  });

  it("打开中：主打开按钮进入加载态并禁用，结束后恢复或跳转", async () => {
    const user = userEvent.setup();
    let resolveOpen: (value: ReturnType<typeof okBody>) => void = () => undefined;
    const stub = installDesktopStub({
      selectDirectory: vi.fn(async () => "E:/夹具/夹具项目"),
      apiRequest: vi.fn((method: string, url: string) => {
        if (method === "GET" && url === "/api/settings") return Promise.resolve(errorBody("service-unreachable", "skip"));
        return new Promise((resolve) => {
          resolveOpen = resolve;
        });
      }),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-existing-button"));

    const openingButton = await screen.findByTestId("open-existing-button");
    expect(openingButton).toHaveTextContent("打开中…");
    expect(openingButton).toBeDisabled();

    resolveOpen(okBody(SUMMARY_FIXTURE));
    await waitFor(() => {
      expect(window.location.hash).toBe("#/overview");
    });
    expect(stub.apiRequest.mock.calls.filter(([method, url]) => method === "POST" && url === "/api/project/open")).toHaveLength(1);
  });

  it("服务未就绪：显示本地服务警告", async () => {
    installDesktopStub({
      getStatus: vi.fn(async () => ({ health: { ok: false, error: "HTTP 503" } })),
    });
    render(<OpenProjectPage />);

    expect(await screen.findByTestId("service-warning")).toHaveTextContent("本地服务未就绪");
  });

  it("桥不可用（如普通浏览器打开）：选文件夹报大白话提示，详情可查原因", async () => {
    const user = userEvent.setup();
    installDesktopStub({
      selectDirectory: vi.fn(async () => {
        throw new Error("桌面桥未就绪：请在 CraneFilm 桌面应用窗口内使用。");
      }),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-existing-button"));

    const errorArea = await screen.findByTestId("open-error");
    expect(errorArea).toHaveTextContent("桌面壳未就绪");
    expect(errorArea).not.toHaveTextContent("bridge-unavailable");
    await user.click(screen.getByTestId("open-error-details-toggle"));
    expect(screen.getByTestId("open-error-details")).toHaveTextContent("bridge-unavailable");
  });
});

async function triggerActionForTest(action: "create" | "open", targetPath: string): Promise<void> {
  if (action === "create") {
    fireEvent.click(screen.getByTestId("open-create-modal"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-project-button"));
    });
    return;
  }
  if (!screen.queryByTestId("manual-path-box")) {
    fireEvent.click(screen.getByTestId("toggle-manual-path"));
  }
  fireEvent.change(screen.getByLabelText("项目路径"), { target: { value: targetPath } });
  await act(async () => {
    fireEvent.click(screen.getByTestId("manual-open-submit"));
  });
}

it.each([
  { action: "create", triggerId: "open-create-modal", busy: "创建中…", outcome: "success" },
  { action: "create", triggerId: "open-create-modal", busy: "创建中…", outcome: "failure" },
  { action: "open", triggerId: "open-existing-button", busy: "打开中…", outcome: "success" },
  { action: "open", triggerId: "open-existing-button", busy: "打开中…", outcome: "failure" },
] as const)("P-1 $action 超时保留路径，晚到 $outcome 覆盖看门狗结果", async ({ action, triggerId, busy, outcome }) => {
  vi.useFakeTimers();
  try {
    const projectPath = "E:/夹具/慢项目";
    let finish!: (result: ReturnType<typeof okBody>) => void;
    const response = new Promise<ReturnType<typeof okBody>>((resolve) => { finish = resolve; });
    const stub = installDesktopStub({
      selectDirectory: vi.fn(async () => projectPath),
      apiRequest: vi.fn((method: string, url: string) => {
        if (method === "GET" && url === "/api/settings") return Promise.resolve(errorBody("service-unreachable", "skip"));
        return response;
      }),
    });
    render(<OpenProjectPage />);

    await triggerActionForTest(action, projectPath);
    expect(stub.apiRequest).toHaveBeenCalledWith(
      "POST",
      `/api/project/${action}`,
      action === "create"
        ? { path: projectPath, starterMode: "idea", workflowProfile: "standard", keyframeMode: "on_demand" }
        : { path: projectPath },
    );
    expect(stub.apiRequest.mock.calls.filter(([m, u]) => m === "POST" && String(u).startsWith("/api/project/"))).toHaveLength(1);
    expect(screen.getByTestId(triggerId)).toHaveTextContent(busy);
    expect(screen.getByTestId(triggerId)).toBeDisabled();

    await act(async () => { await vi.advanceTimersByTimeAsync(44_999); });
    expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByTestId("open-error")).toHaveTextContent("打开超时");
    expect(screen.getByTestId(triggerId)).toBeEnabled();
    expect(screen.getByLabelText("项目路径")).toHaveValue(projectPath);
    expect(window.location.hash).toBe("");

    const summary = { ...SUMMARY_FIXTURE, projectRoot: projectPath };
    await act(async () => {
      finish(outcome === "success" ? okBody(summary) : errorBody("project-not-found", "底层返回的原始错误"));
    });
    if (outcome === "success") {
      expect(getOpenSummary()).toEqual(summary);
      expect(window.location.hash).toBe("#/overview");
      expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();
    } else {
      expect(window.location.hash).toBe("");
      expect(screen.getByTestId("open-error")).toHaveTextContent("找不到这个文件夹");
      expect(screen.getByTestId("open-error")).not.toHaveTextContent("打开超时");
      fireEvent.click(screen.getByTestId("open-error-details-toggle"));
      expect(screen.getByTestId("open-error-details")).toHaveTextContent("底层返回的原始错误");
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { older: "create", newer: "open", timedOut: false, outcome: "success" },
  { older: "create", newer: "open", timedOut: true, outcome: "failure" },
  { older: "open", newer: "create", timedOut: true, outcome: "success" },
] as const)("P-1 $older 后发 $newer，超时=$timedOut、旧回包=$outcome 时总览保留新项目", async ({ older, newer, timedOut, outcome }) => {
  vi.useFakeTimers();
  try {
    const rootA = "E:/夹具/较早项目";
    const rootB = "E:/夹具/较新项目";
    const summaryB = { ...SUMMARY_FIXTURE, projectRoot: rootB };
    let finishOld!: (reply: ReturnType<typeof okBody>) => void;
    const oldReply = new Promise<ReturnType<typeof okBody>>((resolve) => { finishOld = resolve; });
    let projectCallIndex = 0;
    const stub = installDesktopStub({
      selectDirectory: vi.fn(async () => (older === "create" ? rootA : rootB)),
      apiRequest: vi.fn((method: string, url: string) => {
        if (method === "GET" && url === "/api/settings") return Promise.resolve(errorBody("service-unreachable", "skip"));
        projectCallIndex += 1;
        return projectCallIndex === 1 ? oldReply : Promise.resolve(okBody(summaryB));
      }),
    });
    render(<OpenProjectPage />);

    await triggerActionForTest(older, rootA);
    if (timedOut) {
      await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
      expect(screen.getByLabelText("项目路径")).toHaveValue(rootA);
      expect(screen.getByTestId("open-error")).toHaveTextContent("打开超时");
    }

    const expectedBody = (actName: "create" | "open", root: string) =>
      actName === "create"
        ? { path: root, starterMode: "idea", workflowProfile: "standard", keyframeMode: "on_demand" }
        : { path: root };
    await triggerActionForTest(newer, rootB);
    expect(stub.apiRequest.mock.calls.filter(([m, u]) => m === "POST" && (u === "/api/project/open" || u === "/api/project/create"))).toEqual([
      ["POST", `/api/project/${older}`, expectedBody(older, rootA)],
      ["POST", `/api/project/${newer}`, expectedBody(newer, rootB)],
    ]);
    expect(getOpenSummary()).toEqual(summaryB);

    await act(async () => {
      finishOld(outcome === "success" ? okBody({ ...SUMMARY_FIXTURE, projectRoot: rootA }) : errorBody("project-not-found", "旧项目失败"));
    });
    expect(getOpenSummary()).toEqual(summaryB);
    expect(window.location.hash).toBe("#/overview");
    expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("P-1 / U-166 open 在途时互斥禁用新建入口，超时解锁后发 create 仍屏蔽晚到的旧 open 失败", async () => {
  vi.useFakeTimers();
  try {
    const rootA = "E:/夹具/较早项目";
    const rootB = "E:/夹具/较新项目";
    const summaryB = { ...SUMMARY_FIXTURE, projectRoot: rootB };
    let finishOld!: (reply: ReturnType<typeof okBody>) => void;
    const oldReply = new Promise<ReturnType<typeof okBody>>((resolve) => { finishOld = resolve; });
    let projectCallIndex = 0;
    const stub = installDesktopStub({
      selectDirectory: vi.fn(async () => rootB),
      apiRequest: vi.fn((method: string, url: string) => {
        if (method === "GET" && url === "/api/settings") return Promise.resolve(errorBody("service-unreachable", "skip"));
        projectCallIndex += 1;
        return projectCallIndex === 1 ? oldReply : Promise.resolve(okBody(summaryB));
      }),
    });
    render(<OpenProjectPage />);

    await triggerActionForTest("open", rootA);
    // U-166: open 尚未超时前，新建入口互斥禁用，避免并发抢占
    const createTrigger = screen.getByTestId("open-create-modal");
    expect(createTrigger).toBeDisabled();
    fireEvent.click(createTrigger);
    expect(screen.queryByTestId("create-project-button")).toBeNull();

    // 看门狗 45s 超时后释放忙碌锁，可发起新建且忽略晚到的旧 open 失败
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(screen.getByTestId("open-error")).toHaveTextContent("打开超时");
    expect(createTrigger).toBeEnabled();

    await triggerActionForTest("create", rootB);
    expect(stub.apiRequest.mock.calls.filter(([m, u]) => m === "POST" && (u === "/api/project/open" || u === "/api/project/create"))).toEqual([
      ["POST", "/api/project/open", { path: rootA }],
      ["POST", "/api/project/create", { path: rootB, starterMode: "idea", workflowProfile: "standard", keyframeMode: "on_demand" }],
    ]);
    expect(getOpenSummary()).toEqual(summaryB);

    await act(async () => {
      finishOld(errorBody("project-not-found", "旧项目失败"));
    });
    expect(getOpenSummary()).toEqual(summaryB);
    expect(window.location.hash).toBe("#/overview");
    expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

/* ============== 新建作品弹窗闭环（从空文件夹建立并自动进入） ============== */

function installCreateStub(options: {
  selectDirectory: ReturnType<typeof vi.fn>;
  createResult: ReturnType<typeof okBody> | ReturnType<typeof errorBody>;
}): { selectDirectory: ReturnType<typeof vi.fn>; apiRequest: ReturnType<typeof vi.fn> } {
  const apiRequest = vi.fn(async (method: string, url: string) => {
    if (method === "POST" && url === "/api/project/create") return options.createResult;
    if (method === "POST" && url === "/api/project/open") return okBody(SUMMARY_FIXTURE);
    return errorBody("service-unreachable", "桩未配置该端点");
  });
  installDesktopStub({ apiRequest, selectDirectory: options.selectDirectory });
  return { selectDirectory: options.selectDirectory, apiRequest };
}

describe("打开项目页 · 新建作品弹窗", () => {
  it("点击新建作品打开弹窗，支持无描边起步方式单选与条件展示剧本输入框", async () => {
    const user = userEvent.setup();
    installDesktopStub();
    render(<OpenProjectPage />);

    expect(screen.queryByTestId("create-project-dialog")).toBeNull();
    await user.click(screen.getByTestId("open-create-modal"));

    const dialog = screen.getByTestId("create-project-dialog");
    expect(dialog).toBeInTheDocument();
    const ideaBtn = within(dialog).getByRole("radio", { name: "从点子" });
    const scriptBtn = within(dialog).getByRole("radio", { name: "有剧本" });
    expect(ideaBtn).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).queryByTestId("create-initial-script")).toBeNull();

    await user.click(scriptBtn);
    expect(scriptBtn).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).getByTestId("create-initial-script")).toBeInTheDocument();
  });

  it("成功：填写作品名称与剧本并选择空目录 → POST /api/project/create → 记录最近项目并直接跳转第 1 步策划与剧本", async () => {
    const user = userEvent.setup();
    const created = { ...SUMMARY_FIXTURE, projectName: "夜雨长街", projectRoot: "E:/新建/夜雨长街" };
    const stub = installCreateStub({
      selectDirectory: vi.fn(async () => "E:/新建/夜雨长街"),
      createResult: okBody(created),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    await user.type(screen.getByTestId("create-project-name"), "夜雨长街");
    await user.click(screen.getByRole("radio", { name: "有剧本" }));
    await user.type(screen.getByTestId("create-initial-script"), "第一场 夜 雨落青石街");
    await user.click(screen.getByTestId("create-project-button"));

    await waitFor(() => {
      expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/create", {
        path: "E:/新建/夜雨长街",
        projectName: "夜雨长街",
        starterMode: "script",
        workflowProfile: "standard",
        keyframeMode: "on_demand",
        initialScript: "第一场 夜 雨落青石街",
      });
    });
    await waitFor(() => expect(window.location.hash).toBe("#/planning"));
    expect(getOpenSummary()).toEqual(created);
    expect(getRecentProjects()).toEqual([expect.objectContaining({ projectRoot: "E:/新建/夜雨长街", projectName: "夜雨长街" })]);
    expect(screen.queryByTestId("open-error")).not.toBeInTheDocument();
  });

  it("选择已有完整剧本时支持从本地导入 .txt / .md 剧本文件填入文本框，选已有大纲新建后直跳 #/planning", async () => {
    const user = userEvent.setup();
    const created = { ...SUMMARY_FIXTURE, projectName: "大纲新片", projectRoot: "/workspace/outline-film" };
    const stub = installCreateStub({
      selectDirectory: vi.fn(async () => "/workspace/outline-film"),
      createResult: okBody(created),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    await user.click(screen.getByRole("radio", { name: "有剧本" }));
    expect(screen.getByTestId("import-script-file-button")).toBeInTheDocument();

    const fileInput = screen.getByTestId("import-script-file-input") as HTMLInputElement;
    const scriptFile = new File(["第一场 黎明 巷口薄雾弥漫"], "demo-script.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [scriptFile] } });

    await waitFor(() => expect(screen.getByTestId("create-initial-script")).toHaveValue("第一场 黎明 巷口薄雾弥漫"));
    expect(await screen.findByTestId("create-notice")).toHaveTextContent("已导入 demo-script.md");

    await user.click(screen.getByRole("radio", { name: "有大纲" }));
    await user.click(screen.getByTestId("create-project-button"));
    await waitFor(() => expect(stub.apiRequest).toHaveBeenCalledWith("POST", "/api/project/create", {
      path: "/workspace/outline-film",
      starterMode: "outline",
      workflowProfile: "standard",
      keyframeMode: "on_demand",
    }));
    await waitFor(() => expect(window.location.hash).toBe("#/planning"));
  });

  it("弹窗内取消选择目录：留在弹窗中保留已填内容，不发创建请求并给出提示", async () => {
    const user = userEvent.setup();
    const stub = installCreateStub({
      selectDirectory: vi.fn(async () => null),
      createResult: okBody(SUMMARY_FIXTURE),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    await user.type(screen.getByTestId("create-project-name"), "保留名称");
    await user.click(screen.getByTestId("create-project-button"));

    await waitFor(() => expect(stub.selectDirectory).toHaveBeenCalledTimes(1));
    expect(stub.apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/create", expect.anything());
    expect(screen.getByTestId("create-project-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("create-project-name")).toHaveValue("保留名称");
    expect(await screen.findByTestId("create-notice")).toHaveTextContent("已取消选择文件夹");
    expect(window.location.hash).toBe("");
  });

  it("非空目录被拒绝或服务异常：关闭弹窗并在舞台展示大白话错误，可重新点击新建", async () => {
    const user = userEvent.setup();
    const stub = installCreateStub({
      selectDirectory: vi.fn(async () => "E:/已有内容"),
      createResult: errorBody("create-directory-not-empty", "所选文件夹不是空的：E:/已有内容"),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    await user.click(screen.getByTestId("create-project-button"));

    await waitFor(() => expect(screen.queryByTestId("create-project-dialog")).toBeNull());
    const errorArea = await screen.findByTestId("open-error");
    expect(errorArea).toHaveTextContent("所选文件夹不是空的");
    expect(errorArea).not.toHaveTextContent("create-directory-not-empty");

    await user.click(screen.getByTestId("open-error-details-toggle"));
    expect(screen.getByTestId("open-error-details")).toHaveTextContent("create-directory-not-empty");
    expect(window.location.hash).toBe("");
    expect(screen.getByTestId("open-create-modal")).toBeEnabled();

    // 失败后仍可再次打开弹窗重试。
    await user.click(screen.getByTestId("open-create-modal"));
    await user.click(screen.getByTestId("create-project-button"));
    await waitFor(() => expect(stub.selectDirectory).toHaveBeenCalledTimes(2));
  });

  it("创建中：新建主按钮进入加载态并禁用，结束后跳转", async () => {
    const user = userEvent.setup();
    let resolveCreate: (value: ReturnType<typeof okBody>) => void = () => undefined;
    const apiRequest = vi.fn((method: string, url: string) => {
      if (method === "GET" && url === "/api/settings") return Promise.resolve(errorBody("service-unreachable", "skip"));
      return new Promise((resolve) => {
        resolveCreate = resolve;
      });
    });
    installDesktopStub({ apiRequest, selectDirectory: vi.fn(async () => "E:/新建/加载中") });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    await user.click(screen.getByTestId("create-project-button"));

    const creatingBtn = await screen.findByTestId("open-create-modal");
    expect(creatingBtn).toHaveTextContent("创建中…");
    expect(creatingBtn).toBeDisabled();

    resolveCreate(okBody(SUMMARY_FIXTURE));
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
  });
});
