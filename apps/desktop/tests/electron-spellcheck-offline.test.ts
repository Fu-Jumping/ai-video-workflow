// 拼写检查离网：渲染层关闭拼写检查，会话创建时把词典下载基址指到本机路径。
// 这里覆盖 Electron 启动配置本身；Chromium 真实是否外呼由 NetLog 验收证据另行核对（见交接报告）。
import type { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  appOn: vi.fn(),
  getPath: vi.fn(),
  handle: vi.fn(),
  windows: [] as Array<{ options?: Record<string, unknown> }>,
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "test",
    getPath: harness.getPath,
    getAppPath: () => process.cwd(),
    whenReady: () => Promise.resolve(),
    commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() },
    on: harness.appOn,
  },
  BrowserWindow: class {
    static getAllWindows() { return harness.windows; }
    readonly options: Record<string, unknown>;
    readonly webContents = { setWindowOpenHandler() {}, on() {} };
    constructor(options: Record<string, unknown>) {
      this.options = options;
      harness.windows.push(this);
    }
    isDestroyed() { return false; }
    removeMenu() {}
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    on() {}
    async loadFile() {}
  },
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
  ipcMain: { handle: harness.handle },
  nativeTheme: { shouldUseDarkColors: true, themeSource: "system" },
  net: { fetch: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: {},
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock("../electron/bridge.js", () => ({
  startShellBridge: async () => ({ apiRequest: vi.fn() }),
}));

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "avw-spellcheck-"));
  vi.stubEnv("AVW_DESKTOP_SMOKE", "");
  vi.stubEnv("AVW_SERVICE_MODE", "in-process");
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** 真实加载主进程入口；先快照 process 监听，避免 app.ts 顶层副作用污染其他用例。 */
async function launch(): Promise<void> {
  vi.resetModules();
  harness.windows.length = 0;
  harness.appOn.mockClear();
  harness.handle.mockClear();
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

it("窗口关掉渲染层拼写检查，并启用 sandbox 与 preload.cjs", async () => {
  await launch();
  expect(harness.windows).toHaveLength(1);
  const options = harness.windows[0]?.options as { webPreferences?: Record<string, unknown> } | undefined;
  const prefs = options?.webPreferences ?? {};
  expect(prefs.spellcheck).toBe(false);
  expect(prefs.sandbox).toBe(true);
  expect(prefs.contextIsolation).toBe(true);
  expect(prefs.nodeIntegration).toBe(false);
  expect(String(prefs.preload)).toContain("preload.cjs");
});

it("会话创建时关闭拼写检查，并把词典下载基址指到本机路径", async () => {
  await launch();
  const handler = harness.appOn.mock.calls.find(call => call[0] === "session-created")?.[1] as
    | ((ses: unknown) => void)
    | undefined;
  expect(typeof handler).toBe("function");
  const ses = { setSpellCheckerEnabled: vi.fn(), setSpellCheckerDictionaryDownloadURL: vi.fn() };
  handler?.(ses);
  expect(ses.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
  const url = ses.setSpellCheckerDictionaryDownloadURL.mock.calls[0]?.[0] as string | undefined;
  expect(typeof url).toBe("string");
  const parsed = new URL(url as string);
  expect(parsed.protocol).toBe("file:");
  expect(parsed.pathname.toLowerCase()).toContain("/spellcheck-disabled/");
  expect((url as string).endsWith("/")).toBe(true);
});
