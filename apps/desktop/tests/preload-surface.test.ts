// E1 / V6-M1 / 2D 界面测试 —— 预加载暴露面（渲染层能力面的静态闸）：
// 1. 暴露面恰为九个能力（新增只读 onProjectFilesChanged 订阅），且没有任何读取令牌的能力（令牌只留主进程）；
// 2. apiRequest / selectDirectory / selectFiles / openExternalUrl / revealProject / setWindowTheme / onProjectFilesChanged 通道名与参数透传正确。
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  expose: vi.fn(),
  getPathForFile: vi.fn((file: { path?: string }) => file.path ?? ""),
  clearCache: vi.fn(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: harness.expose },
  ipcRenderer: {
    invoke: harness.invoke,
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      harness.listeners.set(channel, listener);
      harness.on(channel, listener);
    },
    removeListener: harness.removeListener,
  },
  webFrame: { clearCache: harness.clearCache },
  webUtils: { getPathForFile: harness.getPathForFile },
}));

let exposedApi: Record<string, unknown> | null = null;
async function loadExposedApi(): Promise<Record<string, unknown>> {
  if (exposedApi === null) {
    await import("../electron/preload.js");
    expect(harness.expose).toHaveBeenCalledTimes(1);
    const [name, api] = harness.expose.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe("desktop");
    exposedApi = api;
  }
  return exposedApi;
}

describe("预加载暴露面", () => {
  beforeEach(() => {
    harness.invoke.mockClear();
    harness.on.mockClear();
    harness.removeListener.mockClear();
    harness.expose.mockClear();
    harness.clearCache.mockClear();
  });

  it("暴露面恰为九个能力，且没有任何读取令牌或旧对话的能力", async () => {
    const api = await loadExposedApi();
    expect(Object.keys(api).sort()).toEqual([
      "apiRequest",
      "getPathForFile",
      "getStatus",
      "onProjectFilesChanged",
      "openExternalUrl",
      "revealProject",
      "selectDirectory",
      "selectFiles",
      "setWindowTheme",
    ]);
    for (const value of Object.values(api)) {
      expect(typeof value).toBe("function");
    }
  });

  it("apiRequest 透传通道名与 method/path/body（Authorization 不在渲染层参与）", async () => {
    const api = await loadExposedApi();
    harness.invoke.mockResolvedValueOnce({ status: 200, body: { ok: true, data: {} } });

    const result = await (api.apiRequest as (...args: unknown[]) => Promise<unknown>)(
      "POST",
      "/api/project/open",
      { path: "E:/proj" },
    );

    expect(harness.invoke).toHaveBeenCalledWith("desktop:api-request", "POST", "/api/project/open", { path: "E:/proj" });
    expect(result).toEqual({ status: 200, body: { ok: true, data: {} } });
    const callArgs = JSON.stringify(harness.invoke.mock.calls[0]);
    expect(callArgs).not.toContain("Authorization");
    expect(callArgs).not.toContain("Bearer");
  });

  it("selectDirectory 透传目录选择通道；getStatus 透传状态通道；revealProject 与 getPathForFile 透传", async () => {
    const api = await loadExposedApi();
    harness.invoke.mockResolvedValueOnce("E:/picked");
    harness.invoke.mockResolvedValueOnce({ servicePort: 12345 });
    harness.invoke.mockResolvedValueOnce(true);

    await expect((api.selectDirectory as () => Promise<string>)()).resolves.toBe("E:/picked");
    await expect((api.getStatus as () => Promise<unknown>)()).resolves.toEqual({ servicePort: 12345 });
    await expect((api.revealProject as (target?: unknown) => Promise<boolean>)({ target: "diagnostics" })).resolves.toBe(true);
    expect(harness.invoke).toHaveBeenNthCalledWith(1, "desktop:select-directory");
    expect(harness.invoke).toHaveBeenNthCalledWith(2, "desktop:get-status");
    expect(harness.invoke).toHaveBeenNthCalledWith(3, "desktop:reveal-project", { target: "diagnostics" });
    expect((api.getPathForFile as (file: unknown) => string)({ path: "E:/proj/a.png" })).toBe("E:/proj/a.png");
  });

  it("selectFiles 与 openExternalUrl 透传对应通道与参数", async () => {
    const api = await loadExposedApi();
    harness.invoke.mockResolvedValueOnce(["E:/proj/a.png"]);
    harness.invoke.mockResolvedValueOnce(true);

    const files = await (api.selectFiles as (options?: unknown) => Promise<string[]>)({
      title: "选择参考图",
      multiple: true,
      filters: [{ name: "Images", extensions: ["png", "jpg"] }],
    });
    expect(files).toEqual(["E:/proj/a.png"]);
    expect(harness.invoke).toHaveBeenNthCalledWith(1, "desktop:select-files", {
      title: "选择参考图",
      multiple: true,
      filters: [{ name: "Images", extensions: ["png", "jpg"] }],
    });

    const opened = await (api.openExternalUrl as (url: string) => Promise<boolean>)("https://example.com");
    expect(opened).toBe(true);
    expect(harness.invoke).toHaveBeenNthCalledWith(2, "desktop:open-external-url", "https://example.com");
  });

  it("setWindowTheme 放行 dark/light/system 透传至 desktop:set-window-theme，拒绝非法值", async () => {
    const api = await loadExposedApi();
    const setWindowTheme = api.setWindowTheme as (theme: unknown) => Promise<void>;
    harness.invoke.mockResolvedValueOnce(undefined);
    harness.invoke.mockResolvedValueOnce(undefined);
    harness.invoke.mockResolvedValueOnce(undefined);

    await expect(setWindowTheme("dark")).resolves.toBeUndefined();
    await expect(setWindowTheme("light")).resolves.toBeUndefined();
    await expect(setWindowTheme("system")).resolves.toBeUndefined();
    expect(harness.invoke).toHaveBeenNthCalledWith(1, "desktop:set-window-theme", "dark");
    expect(harness.invoke).toHaveBeenNthCalledWith(2, "desktop:set-window-theme", "light");
    expect(harness.invoke).toHaveBeenNthCalledWith(3, "desktop:set-window-theme", "system");

    harness.invoke.mockClear();
    await expect(setWindowTheme("blue")).rejects.toThrow(/Invalid window theme/);
    await expect(setWindowTheme("")).rejects.toThrow(/Invalid window theme/);
    await expect(setWindowTheme(123)).rejects.toThrow(/Invalid window theme/);
    expect(harness.invoke).not.toHaveBeenCalled();
  });

  it("D1-02: 收到主进程单向 desktop:clear-renderer-cache 事件时调用 webFrame.clearCache()，不新增公开 API", async () => {
    const api = await loadExposedApi();
    expect(Object.keys(api)).toHaveLength(9);
    const listener = harness.listeners.get("desktop:clear-renderer-cache");
    expect(typeof listener).toBe("function");
    listener!({});
    expect(harness.clearCache).toHaveBeenCalledTimes(1);
  });

  it("2D: onProjectFilesChanged 仅透传合法变更事件并支持取消订阅清理 ipcRenderer 监听", async () => {
    const api = await loadExposedApi();
    const onProjectFilesChanged = api.onProjectFilesChanged as (
      listener: (event: unknown) => void,
    ) => () => void;
    const received: unknown[] = [];
    const unsubscribe = onProjectFilesChanged((event) => {
      received.push(event);
    });

    expect(harness.on).toHaveBeenCalledWith("desktop:project-files-changed", expect.any(Function));
    const wrapped = harness.listeners.get("desktop:project-files-changed");
    expect(typeof wrapped).toBe("function");

    const sampleEvent = {
      projectRoot: "E:/proj",
      categories: ["review-queue"],
      relPaths: [".cranefilm/review-queue/batch-1.json"],
      at: "2026-12-21T09:00:00.000Z",
    };
    wrapped!({}, sampleEvent);
    wrapped!({}, null);
    wrapped!({}, { projectRoot: 123 });
    // P2-3：剔除多余未知字段、非法类别、绝对/穿越路径并限制 relPaths 上限 30
    wrapped!({}, {
      projectRoot: "E:/proj",
      categories: ["content", "bogus", "content"],
      relPaths: [
        "C:\\windows\\secret.txt",
        "/etc/passwd",
        "../outside.md",
        ...Array.from({ length: 35 }, (_, idx) => `01_概念策划\\f-${idx + 1}.md`),
      ],
      at: "2026-12-21T09:05:00.000Z",
      leakedToken: "should-not-pass",
    });
    // 无合法类别时整条丢弃
    wrapped!({}, {
      projectRoot: "E:/proj",
      categories: ["unknown-only"],
      relPaths: ["01_概念策划/剧本.md"],
      at: "2026-12-21T09:06:00.000Z",
    });
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual(sampleEvent);
    expect(received[0]).not.toBe(sampleEvent);
    const second = received[1] as Record<string, unknown>;
    expect(Object.keys(second).sort()).toEqual(["at", "categories", "projectRoot", "relPaths"]);
    expect(second.categories).toEqual(["content"]);
    expect((second.relPaths as string[])).toHaveLength(30);
    expect((second.relPaths as string[])[0]).toBe("01_概念策划/f-1.md");

    unsubscribe();
    expect(harness.removeListener).toHaveBeenCalledWith("desktop:project-files-changed", wrapped);
  });
});
