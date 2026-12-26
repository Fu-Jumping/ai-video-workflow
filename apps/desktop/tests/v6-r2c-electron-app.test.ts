import type { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC, type ApiRequestResult } from "../electron/ipc-contract.js";

const harness = vi.hoisted(() => ({
  getPath: vi.fn(),
  whenReady: vi.fn(async () => {}),
  appOn: vi.fn(),
  handle: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  showOpenDialog: vi.fn(async (..._args: unknown[]) => ({ canceled: true, filePaths: [] as string[] })),
  apiRequest: vi.fn(),
  bridgeClose: vi.fn(async () => {}),
  startShellBridgeCalls: [] as Array<{ env?: NodeJS.ProcessEnv }>,
  startServiceChildCalls: [] as Array<{
    onDiagnostic?: (event: string, details?: unknown) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; restartScheduled: boolean; uptimeMs: number }) => void;
  }>,
  serviceChildRestart: vi.fn(async () => {}),
  serviceChildClose: vi.fn(async () => {}),
  safeStorageProxyClose: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  openPath: vi.fn(async () => ""),
  powerMonitorOn: vi.fn(),
  appExit: vi.fn(),
  appQuit: vi.fn(),
  webContentsSend: vi.fn(),
  webContentsExecuteJavaScript: vi.fn(async () => undefined),
  webContentsReload: vi.fn(),
  sessionClearCache: vi.fn(async () => {}),
  protocolHandle: vi.fn(),
  windows: [] as object[],
}));

vi.mock("electron", () => {
  class MockBrowserWindow {
    static getAllWindows() { return harness.windows; }
    readonly webContents = {
      mainFrame: { url: "" },
      setWindowOpenHandler() {},
      on() {},
      send: harness.webContentsSend,
      executeJavaScript: harness.webContentsExecuteJavaScript,
      reload: harness.webContentsReload,
      session: {
        clearCache: harness.sessionClearCache,
      },
    };
    constructor() {
      harness.windows.push(this);
    }
    isDestroyed() { return false; }
    removeMenu() {}
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    on() {}
    async loadFile(filePath: string) { this.webContents.mainFrame.url = pathToFileURL(filePath).href; }
    async loadURL(url: string) { this.webContents.mainFrame.url = url; }
  }
  return {
    app: {
      getVersion: () => "0.3.0-test",
      getPath: harness.getPath,
      getAppPath: () => process.cwd(),
      whenReady: harness.whenReady,
      commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() },
      on: harness.appOn,
      requestSingleInstanceLock: () => true,
      quit: harness.appQuit,
      exit: harness.appExit,
    },
    BrowserWindow: MockBrowserWindow,
    crashReporter: { start: vi.fn() },
    dialog: { showMessageBox: harness.showMessageBox, showOpenDialog: harness.showOpenDialog, showErrorBox: vi.fn() },
    ipcMain: { handle: harness.handle },
    nativeTheme: { shouldUseDarkColors: true, themeSource: "dark" },
    net: { fetch: vi.fn() },
    powerMonitor: { on: harness.powerMonitorOn },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: harness.protocolHandle },
    safeStorage: {},
    shell: { openPath: harness.openPath, openExternal: harness.openExternal },
  };
});

vi.mock("../electron/bridge.js", () => ({
  startShellBridge: async (options: { env?: NodeJS.ProcessEnv }) => {
    harness.startShellBridgeCalls.push({ env: options?.env ? { ...options.env } : undefined });
    return {
      port: 41234,
      apiRequest: harness.apiRequest,
      close: harness.bridgeClose,
    };
  },
}));

vi.mock("../electron/safe-storage-proxy.js", () => ({
  startSafeStorageProxy: async () => ({
    port: 41235,
    baseUrl: "http://127.0.0.1:41235",
    authToken: "proxy-auth-token",
    close: harness.safeStorageProxyClose,
  }),
}));

vi.mock("../electron/service-supervisor.js", () => ({
  DEFAULT_RESTART_BACKOFF_MS: [1000, 2000, 4000],
  DEFAULT_STEADY_RESET_MS: 60000,
  SERVICE_MODE_ENV_VAR: "AVW_SERVICE_MODE",
  SERVICE_MODE_VALUE_CHILD: "child",
  resolveServiceMode: (env: NodeJS.ProcessEnv = process.env) =>
    env.AVW_SERVICE_MODE === "child" ? "乙-独立子进程" : "甲-主进程内",
  startServiceChild: async (opts: {
    onDiagnostic?: (event: string, details?: unknown) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; restartScheduled: boolean; uptimeMs: number }) => void;
  }) => {
    harness.startServiceChildCalls.push(opts);
    opts.onDiagnostic?.("service-ready", { port: 42001 });
    return {
      port: 42001,
      tokenSource: "internal",
      running: true,
      child: null,
      restart: harness.serviceChildRestart,
      close: harness.serviceChildClose,
    };
  },
}));

let directory = "";

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "avw-v6-r2c-app-"));
  vi.stubEnv("AVW_DESKTOP_SMOKE", "");
  vi.stubEnv("AVW_SERVICE_MODE", "in-process");
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  harness.windows.length = 0;
  harness.startShellBridgeCalls.length = 0;
  harness.startServiceChildCalls.length = 0;
  harness.appOn.mockClear();
  harness.handle.mockClear();
  harness.showMessageBox.mockClear();
  harness.showOpenDialog.mockReset();
  harness.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
  harness.apiRequest.mockReset();
  harness.bridgeClose.mockClear();
  harness.serviceChildRestart.mockClear();
  harness.serviceChildClose.mockClear();
  harness.safeStorageProxyClose.mockClear();
  harness.openExternal.mockClear();
  harness.openPath.mockClear();
  harness.powerMonitorOn.mockClear();
  harness.appExit.mockClear();
  harness.appQuit.mockClear();
  harness.webContentsSend.mockClear();
  harness.webContentsExecuteJavaScript.mockClear();
  harness.webContentsReload.mockClear();
  harness.sessionClearCache.mockReset();
  harness.sessionClearCache.mockResolvedValue(undefined);
  harness.protocolHandle.mockClear();
  harness.getPath.mockReturnValue(directory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function launchAppWithListeners(): Promise<{
  handlers: Map<string, (...args: unknown[]) => unknown>;
  uncaughtListeners: Array<(...args: unknown[]) => void>;
  resumeListeners: Array<() => void>;
}> {
  vi.resetModules();
  const events = ["uncaughtException", "unhandledRejection"] as const;
  const before = events.map((event) => (process as EventEmitter).listeners(event));
  const addedUncaught: Array<(...args: unknown[]) => void> = [];
  try {
    await import("../electron/app.js");
    await vi.waitFor(() => expect(harness.appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
    for (const listener of (process as EventEmitter).listeners("uncaughtException")) {
      if (!before[0]?.includes(listener)) {
        addedUncaught.push(listener as (...args: unknown[]) => void);
      }
    }
  } finally {
    for (const [index, event] of events.entries()) {
      for (const listener of (process as EventEmitter).listeners(event)) {
        if (!before[index]?.includes(listener)) {
          process.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
  }
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  for (const [channel, fn] of harness.handle.mock.calls as Array<[string, (...args: unknown[]) => unknown]>) {
    handlers.set(channel, fn);
  }
  const resumeListeners = harness.powerMonitorOn.mock.calls
    .filter(([event]) => event === "resume")
    .map(([, fn]) => fn as () => void);
  return { handlers, uncaughtListeners: addedUncaught, resumeListeners };
}

describe("F-P1-25 & F-P1-43 & F-P1-49: Electron app.ts 生命周期与外链安全", () => {
  it("F-P1-25: 方式甲启动读取 AVW_DESKTOP_TOKEN 后立即从 process.env 删除，不滞留给衍生子进程", async () => {
    vi.stubEnv("AVW_DESKTOP_TOKEN", "mode-a-secret-token-value");
    await launchAppWithListeners();

    expect(process.env.AVW_DESKTOP_TOKEN).toBeUndefined();
    expect(harness.startShellBridgeCalls).toHaveLength(1);
    expect(harness.startShellBridgeCalls[0]?.env?.AVW_DESKTOP_TOKEN).toBe("mode-a-secret-token-value");
  });

function trustedEvent(): { sender: unknown; senderFrame: unknown } {
  const win = harness.windows[0] as { webContents: { mainFrame: unknown } };
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

  it("F-P1-43: IPC.openExternalUrl (openExternalSafely) 强制 https: 并拦截 xn-- 仿冒域与空白/控制字符", async () => {
    const { handlers } = await launchAppWithListeners();
    const openExternalHandler = handlers.get(IPC.openExternalUrl) as (_event: unknown, rawUrl: unknown) => Promise<boolean>;
    expect(typeof openExternalHandler).toBe("function");

    for (const rejected of [
      "http://example.com/guide",
      "https://xn--80ak6aa92e.com/",
      "https://sub.xn--bcher-kva.example.com/path",
      "https://еxample.com/login",
      " https://example.com/trim-leading",
      "https://example.com/trim-trailing ",
      "https://example.com/space in url",
      "https://example.com/\u200bstealth",
      "https://example.com/\tbad",
      "javascript:alert(1)",
    ]) {
      await expect(openExternalHandler(trustedEvent(), rejected)).resolves.toBe(false);
    }
    expect(harness.openExternal).not.toHaveBeenCalled();

    await expect(openExternalHandler(trustedEvent(), "https://dreamina.capcut.com/ai-tool/home")).resolves.toBe(true);
    expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith("https://dreamina.capcut.com/ai-tool/home");
  });

  it("F-P1-49: 方式甲致命异常调用 bridge.close() 释放项目锁；powerMonitor resume 刷新心跳与调度器", async () => {
    const { uncaughtListeners, resumeListeners } = await launchAppWithListeners();
    expect(resumeListeners.length).toBeGreaterThan(0);

    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true } });
    resumeListeners[0]!();
    await vi.waitFor(() =>
      expect(harness.apiRequest).toHaveBeenCalledWith("POST", "/api/system/resume"),
    );

    expect(uncaughtListeners.length).toBeGreaterThan(0);
    uncaughtListeners[0]!(new Error("fatal-boom"));
    await vi.waitFor(() => expect(harness.appExit).toHaveBeenCalledWith(1));
    expect(harness.bridgeClose).toHaveBeenCalledTimes(1);
  });

  it("F-P1-49: 方式乙服务子进程重启后清空过期 openedProjectRoot 并通知渲染层同步", async () => {
    vi.stubEnv("AVW_SERVICE_MODE", "child");
    const { handlers } = await launchAppWithListeners();
    const apiHandler = handlers.get(IPC.apiRequest) as (
      _event: unknown,
      method: string,
      endpoint: string,
      body?: unknown,
    ) => Promise<ApiRequestResult>;
    const revealHandler = handlers.get(IPC.revealProject) as (_event: unknown) => Promise<boolean>;

    const projectRootRaw = path.join(directory, "demo-project");
    await mkdir(projectRootRaw, { recursive: true });
    const projectRoot = await realpath(projectRootRaw);
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot } } });
    await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectRoot });
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);
    expect(harness.openPath).toHaveBeenLastCalledWith(projectRoot);

    // 模拟子进程意外退出并自动重启就绪（U-143：清零项目根同时清理渲染层缓存，移除未注册 IPC 与 executeJavaScript）
    const childOpts = harness.startServiceChildCalls[0];
    expect(childOpts).toBeDefined();
    harness.sessionClearCache.mockClear();
    harness.webContentsSend.mockClear();
    childOpts!.onExit?.({ code: 1, signal: null, restartScheduled: true, uptimeMs: 1200 });
    await expect(revealHandler(trustedEvent())).resolves.toBe(false);
    await vi.waitFor(() => expect(harness.sessionClearCache).toHaveBeenCalledTimes(1));

    // 恢复打开一次再测试重启通知清空 + 清缓存后 reload，严禁发送未注册通道或 executeJavaScript
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot } } });
    await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectRoot });
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);

    harness.sessionClearCache.mockClear();
    harness.webContentsSend.mockClear();
    childOpts!.onDiagnostic?.("service-ready", { port: 42002 });
    await expect(revealHandler(trustedEvent())).resolves.toBe(false);
    await vi.waitFor(() => expect(harness.webContentsReload).toHaveBeenCalledTimes(1));
    expect(harness.sessionClearCache).toHaveBeenCalledTimes(1);
    expect(harness.webContentsSend).toHaveBeenCalledWith(IPC.clearRendererCache);
    expect(harness.webContentsSend).not.toHaveBeenCalledWith("desktop:service-restarted", expect.anything());
    expect(harness.webContentsExecuteJavaScript).not.toHaveBeenCalled();
  });

  it("U1-02: 切换打开项目时清理渲染层 session HTTP 缓存（clearCache 异常容错不阻断打开）", async () => {
    const { handlers } = await launchAppWithListeners();
    const apiHandler = handlers.get(IPC.apiRequest) as (
      _event: unknown,
      method: string,
      endpoint: string,
      body?: unknown,
    ) => Promise<ApiRequestResult>;

    const projectA = path.join(directory, "project-a");
    const projectB = path.join(directory, "project-b");
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: projectA } } });
    const resA = await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectA });
    expect(resA.status).toBe(200);
    expect(harness.sessionClearCache).toHaveBeenCalledTimes(1);

    // clearCache 异步拒绝时仍正常返回打开结果
    harness.sessionClearCache.mockRejectedValueOnce(new Error("cache-clear-boom"));
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: projectB } } });
    const resB = await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectB });
    expect(resB.status).toBe(200);
    expect(harness.sessionClearCache).toHaveBeenCalledTimes(2);

    // clearCache 同步抛错时同样被容错捕获，绝不打断项目切换
    const projectC = path.join(directory, "project-c");
    harness.sessionClearCache.mockImplementationOnce(() => {
      throw new Error("cache-clear-sync-boom");
    });
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: projectC } } });
    const resC = await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectC });
    expect(resC.status).toBe(200);
    expect(harness.sessionClearCache).toHaveBeenCalledTimes(3);

    // 普通只读请求不触发 clearCache
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: {} } });
    await apiHandler(trustedEvent(), "GET", "/api/project/overview");
    expect(harness.sessionClearCache).toHaveBeenCalledTimes(3);
    // D1-02: 每次项目切换还经受控单向 IPC 触发预加载层 webFrame.clearCache()
    const clearCacheSends = harness.webContentsSend.mock.calls.filter(([ch]) => ch === IPC.clearRendererCache);
    expect(clearCacheSends).toHaveLength(3);
  });

  it("D3-05: 乱序旧请求的 not-open 响应不得覆盖更新后已打开的 openedProjectRoot", async () => {
    const { handlers } = await launchAppWithListeners();
    const apiHandler = handlers.get(IPC.apiRequest) as (
      _event: unknown,
      method: string,
      endpoint: string,
      body?: unknown,
    ) => Promise<ApiRequestResult>;
    const revealHandler = handlers.get(IPC.revealProject) as (_event: unknown) => Promise<boolean>;

    const projectARaw = path.join(directory, "project-race-a");
    await mkdir(projectARaw, { recursive: true });
    const projectA = await realpath(projectARaw);
    let resolveStaleNotOpen!: (res: ApiRequestResult) => void;
    const stalePromise = new Promise<ApiRequestResult>((resolve) => {
      resolveStaleNotOpen = resolve;
    });

    // 请求 1（项目打开前发出的 GET）滞后返回 not-open
    harness.apiRequest.mockImplementationOnce(() => stalePromise);
    // 请求 2（POST /api/project/open）先于请求 1 返回成功
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: projectA } } });

    const inFlightStale = apiHandler(trustedEvent(), "GET", "/api/project/overview");
    const openRes = await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectA });
    expect(openRes.status).toBe(200);
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);

    // 滞后的旧请求此时返回 not-open，不得把已打开的 projectA 抹零
    resolveStaleNotOpen({ status: 200, body: { ok: false, error: { code: "not-open", message: "尚未打开项目" } } });
    await inFlightStale;
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);
    expect(harness.openPath).toHaveBeenLastCalledWith(projectA);

    // 当后续没有更新的打开事件时，真正的 not-open 仍会清空 openedProjectRoot
    harness.apiRequest.mockResolvedValueOnce({
      status: 200,
      body: { ok: false, error: { code: "not-open", message: "服务已重置" } },
    });
    await apiHandler(trustedEvent(), "GET", "/api/project/overview");
    await expect(revealHandler(trustedEvent())).resolves.toBe(false);
  });

  it("U1-04: IPC.selectDirectory 读取已保存且存在的 defaultWorkspaceDir 作为 defaultPath，忽略缺失或非目录路径", async () => {
    const settingsDir = path.join(directory, "settings");
    const validWorkspace = path.join(directory, "my-workspace");
    const explicitWorkspace = path.join(directory, "explicit-workspace");
    const notADirFile = path.join(directory, "not-a-dir.txt");
    await mkdir(settingsDir, { recursive: true });
    await mkdir(validWorkspace, { recursive: true });
    await mkdir(explicitWorkspace, { recursive: true });
    await writeFile(notADirFile, "plain-file", "utf8");

    const { handlers } = await launchAppWithListeners();
    const selectDirHandler = handlers.get(IPC.selectDirectory) as (
      _event: unknown,
      options?: unknown,
    ) => Promise<string | null>;

    // 1. settings.json 保存了存在的目录 -> 透传 defaultPath
    await writeFile(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ defaultWorkspaceDir: validWorkspace }),
      "utf8",
    );
    harness.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [validWorkspace] });
    await expect(selectDirHandler(trustedEvent())).resolves.toBe(validWorkspace);
    expect(harness.showOpenDialog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultPath: path.resolve(validWorkspace) }),
    );

    // 2. 调用方显式传入有效 defaultPath 时优先于 defaultWorkspaceDir
    harness.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [explicitWorkspace] });
    await expect(selectDirHandler(trustedEvent(), { defaultPath: explicitWorkspace })).resolves.toBe(explicitWorkspace);
    expect(harness.showOpenDialog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultPath: path.resolve(explicitWorkspace) }),
    );

    // 3. settings.json 指向普通文件或不存在目录 -> 省略 defaultPath
    await writeFile(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ defaultWorkspaceDir: notADirFile }),
      "utf8",
    );
    harness.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(selectDirHandler(trustedEvent())).resolves.toBeNull();
    const callWithFile = harness.showOpenDialog.mock.calls.at(-1)?.[1] as { defaultPath?: string };
    expect(callWithFile.defaultPath).toBeUndefined();

    await writeFile(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ defaultWorkspaceDir: path.join(directory, "does-not-exist") }),
      "utf8",
    );
    harness.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(selectDirHandler(trustedEvent())).resolves.toBeNull();
    const callWithMissing = harness.showOpenDialog.mock.calls.at(-1)?.[1] as { defaultPath?: string };
    expect(callWithMissing.defaultPath).toBeUndefined();
  });
});
