import type { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IPC, type ApiRequestResult } from "../electron/ipc-contract.js";
import { createRuntimeLog, readRuntimeIncident, recordRuntimeIncident } from "../electron/runtime-log.js";
import { startDesktopService } from "../src/service/main.js";
import { createProjectAt } from "../src/service/project/create-project.js";
import type { ShellBridge } from "../electron/bridge.js";

const harness = vi.hoisted(() => ({
  getPath: vi.fn(),
  whenReady: vi.fn(async () => {}),
  hasSwitch: vi.fn<(name: string) => boolean>(),
  appendSwitch: vi.fn(),
  appOn: vi.fn(),
  handle: vi.fn(),
  showMessageBox: vi.fn(),
  showOpenDialog: vi.fn(),
  apiRequest: vi.fn(),
  openPath: vi.fn(),
  openExternal: vi.fn(),
  registerSchemesAsPrivileged: vi.fn(),
  protocolHandle: vi.fn(),
  netFetch: vi.fn(),
  crashReporterStart: vi.fn(),
  powerMonitorOn: vi.fn(),
  nativeTheme: { shouldUseDarkColors: true, themeSource: "system" as "dark" | "light" | "system" },
  setTitleBarOverlay: vi.fn(),
  setBackgroundColor: vi.fn(),
  windowOptions: [] as Array<Record<string, unknown>>,
  windows: [] as object[],
}));

vi.mock("electron", () => {
  class MockBrowserWindow {
    static getAllWindows() { return harness.windows; }
    readonly webContents = {
      mainFrame: { url: "" },
      setWindowOpenHandler() {},
      on() {},
    };
    constructor(options: Record<string, unknown> = {}) {
      harness.windowOptions.push(options);
      harness.windows.push(this);
    }
    isDestroyed() { return false; }
    removeMenu() {}
    setTitleBarOverlay(overlay: unknown) { harness.setTitleBarOverlay(overlay); }
    setBackgroundColor(color: string) { harness.setBackgroundColor(color); }
    on() {}
    async loadFile(filePath: string) { this.webContents.mainFrame.url = pathToFileURL(filePath).href; }
    async loadURL(url: string) { this.webContents.mainFrame.url = url; }
  }
  return {
    app: {
      getVersion: () => "test",
      getPath: harness.getPath,
      getAppPath: () => process.cwd(),
      whenReady: harness.whenReady,
      commandLine: { hasSwitch: harness.hasSwitch, appendSwitch: harness.appendSwitch },
      on: harness.appOn,
      requestSingleInstanceLock: () => true,
      quit: vi.fn(),
      exit: vi.fn(),
    },
    BrowserWindow: MockBrowserWindow,
    crashReporter: { start: harness.crashReporterStart },
    dialog: { showMessageBox: harness.showMessageBox, showOpenDialog: harness.showOpenDialog },
    ipcMain: { handle: harness.handle },
    nativeTheme: harness.nativeTheme,
    net: { fetch: harness.netFetch },
    powerMonitor: { on: harness.powerMonitorOn },
    protocol: {
      registerSchemesAsPrivileged: harness.registerSchemesAsPrivileged,
      handle: harness.protocolHandle,
    },
    safeStorage: {},
    shell: { openPath: harness.openPath, openExternal: harness.openExternal },
  };
});

// 主进程入口、IPC 注册与磁盘日志走真实实现，只替换原生窗口和服务连接。
vi.mock("../electron/bridge.js", () => ({
  startShellBridge: async () => ({ apiRequest: harness.apiRequest }),
}));

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "avw-app-startup-"));
  vi.stubEnv("AVW_DESKTOP_SMOKE", "");
  vi.stubEnv("AVW_SERVICE_MODE", "in-process");
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  harness.whenReady.mockClear();
  harness.hasSwitch.mockReset().mockReturnValue(false);
  harness.appendSwitch.mockClear();
  harness.nativeTheme.shouldUseDarkColors = true;
  harness.nativeTheme.themeSource = "system";
  harness.setTitleBarOverlay.mockClear();
  harness.setBackgroundColor.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function launch(): Promise<void> {
  vi.resetModules();
  harness.windows.length = 0;
  harness.windowOptions.length = 0;
  harness.appOn.mockClear();
  harness.handle.mockClear();
  harness.showMessageBox.mockClear();
  harness.setTitleBarOverlay.mockClear();
  harness.setBackgroundColor.mockClear();
  harness.getPath.mockReturnValue(directory);
  const events = ["uncaughtException", "unhandledRejection"] as const;
  const before = events.map(event => (process as EventEmitter).listeners(event));
  try {
    await import("../electron/app.js");
    await vi.waitFor(() => expect(harness.appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
  } finally {
    for (const [index, event] of events.entries()) {
      for (const listener of (process as EventEmitter).listeners(event)) {
        if (!before[index]?.includes(listener)) process.removeListener(event, listener as (...args: unknown[]) => void);
      }
    }
  }
}

it("默认桌面壳在等待 Electron ready 之前将 Chromium 设为直连", async () => {
  await launch();
  expect(harness.appendSwitch).toHaveBeenCalledExactlyOnceWith("no-proxy-server");
  expect(harness.appendSwitch.mock.invocationCallOrder[0]).toBeLessThan(harness.whenReady.mock.invocationCallOrder[0]!);
});

it.each(["proxy-server", "proxy-pac-url", "proxy-auto-detect", "no-proxy-server"])(
  "保留启动者明确指定的 Chromium 代理开关 %s",
  async (flag) => {
    harness.hasSwitch.mockImplementation((name) => name === flag);
    await launch();
    expect(harness.appendSwitch).not.toHaveBeenCalled();
  },
);

it("显式指定研发渲染服务时保留 Chromium 的既有代理规则", async () => {
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://127.0.0.1:5173");
  await launch();
  expect(harness.appendSwitch).not.toHaveBeenCalled();
});

it("P-3 启动弹窗挂靠主窗口，用户关闭后清除存根，下次启动不再提示", async () => {
  const log = createRuntimeLog(directory);
  await recordRuntimeIncident(log, "renderer-gone", new Error("测试异常"), true);
  let closeDialog!: () => void;
  harness.showMessageBox.mockReturnValue(new Promise(resolve => { closeDialog = () => resolve({ response: 0 }); }));

  try {
    await launch();
    expect(harness.windows).toHaveLength(1);
    // U-172: mock app omits OS locale, so empty-OS fallback resolves to "en" (matching locales.ts).
    expect(harness.showMessageBox).toHaveBeenCalledExactlyOnceWith(harness.windows[0], expect.objectContaining({ title: "Review Previous Session" }));
    expect(await readRuntimeIncident(directory)).toMatchObject({ kind: "renderer-gone" });
  } finally {
    closeDialog();
  }
  await vi.waitFor(async () => expect(await readRuntimeIncident(directory)).toBeNull());
  await expect(readFile(path.join(directory, "last-incident.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  await launch();
  expect(harness.showMessageBox).not.toHaveBeenCalled();
});

function trustedEvent(): { sender: unknown; senderFrame: unknown } {
  const win = harness.windows[0] as { webContents: { mainFrame: unknown } };
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

it("P-1 项目创建和打开记录端点、耗时、返回状态，其他请求和项目位置不写入该事件", async () => {
  await launch();
  const handler = harness.handle.mock.calls.find(([channel]) => channel === IPC.apiRequest)?.[1] as
    (_event: unknown, method: string, endpoint: string, body?: unknown) => Promise<ApiRequestResult>;
  const projectRoot = "E:/private-project-for-duration-test";
  harness.apiRequest
    .mockResolvedValueOnce({ status: 201, body: { ok: true, data: { projectRoot } } })
    .mockResolvedValueOnce({ status: 0, body: { ok: false } })
    .mockResolvedValueOnce({ status: 200, body: { ok: true } });

  expect((await handler(trustedEvent(), "POST", "/api/project/create", { path: projectRoot })).status).toBe(201);
  expect((await handler(trustedEvent(), "POST", "/api/project/open", { path: projectRoot })).status).toBe(0);
  expect((await handler(trustedEvent(), "GET", "/api/project/overview")).status).toBe(200);
  await vi.waitFor(async () => {
    const log = await readFile(path.join(directory, "application.jsonl"), "utf8");
    const durations = log.trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.event === "api-project-duration");
    expect(durations.map(entry => entry.details)).toEqual([
      { path: "/api/project/create", durationMs: expect.any(Number), status: 201 },
      { path: "/api/project/open", durationMs: expect.any(Number), status: 0 },
    ]);
    for (const { details } of durations) expect(details.durationMs).toBeGreaterThanOrEqual(0);
    expect(log).not.toContain("private-project-for-duration-test");
  });
});

it.each(["success", "failure"])("P-1 旧新建 $0 晚到时资源管理器仍打开较新项目", async (outcome) => {
  await launch();
  harness.openPath.mockClear().mockResolvedValue("");
  const api = harness.handle.mock.calls.find(([channel]) => channel === IPC.apiRequest)?.[1] as
    (_event: unknown, method: string, endpoint: string) => Promise<ApiRequestResult>;
  const reveal = harness.handle.mock.calls.find(([channel]) => channel === IPC.revealProject)?.[1] as
    (_event: unknown) => Promise<boolean>;
  const rootARaw = path.join(directory, "late-A");
  const rootBRaw = path.join(directory, "active-B");
  await mkdir(rootARaw, { recursive: true });
  await mkdir(rootBRaw, { recursive: true });
  const rootA = await realpath(rootARaw);
  const rootB = await realpath(rootBRaw);
  let finishOld!: (result: ApiRequestResult) => void;
  const oldResponse = new Promise<ApiRequestResult>(resolve => { finishOld = resolve; });
  harness.apiRequest.mockReturnValueOnce(oldResponse)
    .mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: rootB } } });

  const old = api(trustedEvent(), "POST", "/api/project/create");
  await api(trustedEvent(), "POST", "/api/project/open");
  expect(await reveal(trustedEvent())).toBe(true);
  expect(harness.openPath).toHaveBeenLastCalledWith(rootB);
  finishOld({
    status: 200,
    body: outcome === "success" ? { ok: true, data: { projectRoot: rootA } } : { ok: false, error: { code: "run-active" } },
  });
  await old;
  expect(await reveal(trustedEvent())).toBe(true);
  expect(harness.openPath.mock.calls).toEqual([[rootB], [rootB]]);

  harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: false, error: { code: "not-a-project" } } });
  await api(trustedEvent(), "POST", "/api/project/open");
  expect(await reveal(trustedEvent())).toBe(true);
  expect(harness.openPath).toHaveBeenLastCalledWith(rootB);
});

it.each(["success", "failure"] as const)("P-1 桌面先发的 A 在桥接转发途中暂停，较新的打开 $0 后 A 不接管", async (outcome) => {
  const rootA = path.join(directory, "older-A");
  const rootB = path.join(directory, "current-B");
  await mkdir(rootA);
  await mkdir(rootB);
  await createProjectAt(rootB);
  const configB = await readFile(path.join(rootB, "project.config.yaml"));
  const service = await startDesktopService({ token: "forward-order-test", env: { AVW_DESKTOP_MODEL: "mock" }, announce: false });
  const { startShellBridge } = await vi.importActual<typeof import("../electron/bridge.js")>("../electron/bridge.js");
  const realBridge = await startShellBridge({ serviceHandle: service, env: { AVW_DESKTOP_MODEL: "mock" } });
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  harness.openPath.mockClear().mockResolvedValue("");
  harness.apiRequest.mockImplementation(async (...args: Parameters<ShellBridge["apiRequest"]>) => {
    if (args[1] === "/api/project/create") { enter(); await paused; }
    return realBridge.apiRequest(...args);
  });
  try {
    await launch();
    const api = harness.handle.mock.calls.find(([channel]) => channel === IPC.apiRequest)?.[1] as
      (_event: unknown, method: string, endpoint: string, body?: unknown) => Promise<ApiRequestResult>;
    const reveal = harness.handle.mock.calls.find(([channel]) => channel === IPC.revealProject)?.[1] as
      (_event: unknown) => Promise<boolean>;
    if (outcome === "failure") {
      expect((await api(trustedEvent(), "POST", "/api/project/open", { path: rootB })).body).toMatchObject({ ok: true });
    }
    const older = api(trustedEvent(), "POST", "/api/project/create", { path: rootA });
    try {
      await entered;
      expect(await readdir(rootA)).toEqual([]);
      const unauthorized = await fetch(`http://127.0.0.1:${service.port}/api/project/open`, {
        method: "POST",
        headers: { "x-avw-project-switch-order": "9000" },
        body: JSON.stringify({ path: rootB }),
      });
      expect(unauthorized.status).toBe(401);
      const newer = await api(trustedEvent(), "POST", "/api/project/open?source=order-test", {
        path: outcome === "success" ? rootB : path.join(directory, "missing-B"),
      });
      expect(newer.body).toMatchObject(outcome === "success"
        ? { ok: true, data: { projectRoot: rootB } }
        : { ok: false, error: { code: "project-not-found" } });
      expect(service.session.dataSource?.snapshot.projectRoot).toBe(rootB);
      release();
      const olderReply = await older;
      expect(service.session.dataSource?.snapshot.projectRoot).toBe(rootB);
      expect((await api(trustedEvent(), "GET", "/api/project/overview")).body).toMatchObject({
        ok: true, data: { projectName: "current-B" },
      });
      expect(olderReply.body).toMatchObject({ ok: false, error: { message: expect.stringContaining("较新的项目操作") } });
      expect(await reveal(trustedEvent())).toBe(true);
      expect(harness.openPath).toHaveBeenLastCalledWith(rootB);
      expect(await readdir(rootA)).toEqual([]);
      expect(await readFile(path.join(rootB, "project.config.yaml"))).toEqual(configB);
    } finally {
      release();
      await older;
    }
  } finally {
    harness.apiRequest.mockReset();
    await realBridge.close();
  }
});

it("revealProject target=diagnostics 与 AVW_DESKTOP_APP_DATA_DIR 设置目录完全同源", async () => {
  const customSettingsDir = path.join(directory, "custom-app-settings");
  vi.stubEnv("AVW_DESKTOP_APP_DATA_DIR", customSettingsDir);
  harness.openPath.mockClear().mockResolvedValue("");
  await launch();

  const reveal = harness.handle.mock.calls.find(([channel]) => channel === IPC.revealProject)?.[1] as
    (_event: unknown, input?: unknown) => Promise<boolean>;
  expect(await reveal(trustedEvent(), { target: "diagnostics" })).toBe(true);
  expect(harness.openPath).toHaveBeenLastCalledWith(path.join(customSettingsDir, "diagnostics"));
});

it("F-01 启动按 settings.json 读取主题设置并匹配 titleBarOverlay（38px）与 backgroundColor", async () => {
  await launch();
  expect(harness.windowOptions[0]).toMatchObject({
    backgroundColor: "#040507",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#040507", symbolColor: "#f2f4f8", height: 38 },
  });
  expect(harness.nativeTheme.themeSource).toBe("dark");

  const settingsDir = path.join(directory, "settings");
  await mkdir(settingsDir, { recursive: true });
  await writeFile(path.join(settingsDir, "settings.json"), JSON.stringify({ themeMode: "light" }), "utf8");
  await launch();
  expect(harness.windowOptions[0]).toMatchObject({
    backgroundColor: "#d0d7e3",
    titleBarOverlay: { color: "#d0d7e3", symbolColor: "#111318", height: 38 },
  });
  expect(harness.nativeTheme.themeSource).toBe("light");

  harness.nativeTheme.shouldUseDarkColors = false;
  await writeFile(path.join(settingsDir, "settings.json"), JSON.stringify({ themeMode: "system" }), "utf8");
  await launch();
  expect(harness.windowOptions[0]).toMatchObject({
    backgroundColor: "#d0d7e3",
    titleBarOverlay: { color: "#d0d7e3", symbolColor: "#111318", height: 38 },
  });
  expect(harness.nativeTheme.themeSource).toBe("system");
});

it("F-P1-40 IPC.setWindowTheme 运行时校验暗/亮/跟随系统并同步更新 nativeTheme.themeSource 与窗口色", async () => {
  const settingsDir = path.join(directory, "settings");
  await mkdir(settingsDir, { recursive: true });
  await writeFile(path.join(settingsDir, "settings.json"), JSON.stringify({ themeMode: "dark" }), "utf8");
  await launch();

  const setWindowTheme = harness.handle.mock.calls.find(([channel]) => channel === IPC.setWindowTheme)?.[1] as
    (_event: unknown, theme: unknown) => Promise<void> | void;
  expect(typeof setWindowTheme).toBe("function");

  await setWindowTheme(trustedEvent(), "light");
  expect(harness.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#d0d7e3", symbolColor: "#111318", height: 38 });
  expect(harness.setBackgroundColor).toHaveBeenLastCalledWith("#d0d7e3");
  expect(harness.nativeTheme.themeSource).toBe("light");

  harness.nativeTheme.shouldUseDarkColors = false;
  await setWindowTheme(trustedEvent(), "system");
  expect(harness.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#d0d7e3", symbolColor: "#111318", height: 38 });
  expect(harness.setBackgroundColor).toHaveBeenLastCalledWith("#d0d7e3");
  expect(harness.nativeTheme.themeSource).toBe("system");

  await setWindowTheme(trustedEvent(), "dark");
  expect(harness.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#040507", symbolColor: "#f2f4f8", height: 38 });
  expect(harness.setBackgroundColor).toHaveBeenLastCalledWith("#040507");
  expect(harness.nativeTheme.themeSource).toBe("dark");

  harness.setTitleBarOverlay.mockClear();
  harness.setBackgroundColor.mockClear();
  expect(() => setWindowTheme(trustedEvent(), "blue")).toThrow(/Invalid window theme/);
  expect(() => setWindowTheme(trustedEvent(), null)).toThrow(/Invalid window theme/);
  expect(harness.setTitleBarOverlay).not.toHaveBeenCalled();
  expect(harness.setBackgroundColor).not.toHaveBeenCalled();
});
