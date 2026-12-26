// Stage 2 Wave C1a (DC-1) regression tests for Electron shell P1s:
// U-053 (production ELECTRON_RENDERER_URL & dev-switch gating),
// U-054 (Session permission handlers & global web-contents-created / webview guards),
// U-055 (Mode B service-child early disconnect/shutdown listeners & strict process.connected === false),
// U-056 (service-supervisor manual restart() vs executeAutoRestart() concurrent race).
import type { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
} from "../electron/service-child-protocol.js";
import {
  startServiceChild,
  type ServiceChildExitInfo,
  type ServiceChildHandle,
} from "../electron/service-supervisor.js";

const tempDirs: string[] = [];
const activeHandles: ServiceChildHandle[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempDirSync(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out (${timeoutMs}ms)`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeHandles.length > 0) {
    await activeHandles.pop()?.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {
      rmSync(dir, { recursive: true, force: true });
    });
  }
});

interface MockAppBootOptions {
  isPackaged: boolean;
  rendererUrl?: string;
  windowPage?: string;
  smoke?: string;
  allowMultiInstance?: string;
}

async function bootElectronAppMock(opts: MockAppBootOptions) {
  const userData = await makeTempDir("p1-electron-app-");
  const appOn = vi.fn();
  const appendSwitch = vi.fn();
  const ipcHandle = vi.fn();
  const protocolHandle = vi.fn();
  const requestSingleInstanceLock = vi.fn(() => true);
  const loadFileCalls: string[] = [];
  const loadUrlCalls: string[] = [];
  const windowOptions: Array<Record<string, unknown>> = [];
  const windows: Array<{
    webContents: {
      mainFrame: { url: string };
      session: {
        setPermissionRequestHandler: ReturnType<typeof vi.fn>;
        setPermissionCheckHandler: ReturnType<typeof vi.fn>;
        setDevicePermissionHandler: ReturnType<typeof vi.fn>;
        clearCache: ReturnType<typeof vi.fn>;
      };
    };
  }> = [];

  const events = ["uncaughtException", "unhandledRejection"] as const;
  const emitter = process as unknown as EventEmitter;
  const beforeListeners = events.map((event) => emitter.listeners(event));

  vi.resetModules();
  vi.stubEnv("AVW_SERVICE_MODE", "in-process");
  vi.stubEnv("ELECTRON_RENDERER_URL", opts.rendererUrl ?? "");
  vi.stubEnv("AVW_DESKTOP_WINDOW", opts.windowPage ?? "");
  vi.stubEnv("AVW_DESKTOP_SMOKE", opts.smoke ?? "");
  vi.stubEnv("AVW_DESKTOP_ALLOW_MULTI_INSTANCE", opts.allowMultiInstance ?? "");

  vi.doMock("../electron/bridge.js", () => ({
    startShellBridge: async () => ({
      port: 41321,
      apiRequest: vi.fn(),
      close: async () => undefined,
    }),
  }));

  vi.doMock("electron", () => {
    class MockBrowserWindow {
      static getAllWindows() {
        return windows;
      }
      readonly webContents = {
        mainFrame: { url: "" },
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          clearCache: vi.fn(async () => undefined),
        },
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
      };
      constructor(options: Record<string, unknown> = {}) {
        windowOptions.push(options);
        windows.push(this);
      }
      isDestroyed() {
        return false;
      }
      removeMenu() {}
      setTitleBarOverlay() {}
      setBackgroundColor() {}
      on() {}
      async loadFile(filePath: string) {
        loadFileCalls.push(filePath);
        this.webContents.mainFrame.url = pathToFileURL(filePath).href;
      }
      async loadURL(url: string) {
        loadUrlCalls.push(url);
        this.webContents.mainFrame.url = url;
      }
    }

    return {
      app: {
        isPackaged: opts.isPackaged,
        getVersion: () => "0.3.0-test",
        getPath: () => userData,
        setPath: vi.fn(),
        setAppLogsPath: vi.fn(),
        getAppPath: () => process.cwd(),
        whenReady: async () => undefined,
        commandLine: { hasSwitch: () => false, appendSwitch },
        on: appOn,
        requestSingleInstanceLock,
        quit: vi.fn(),
        exit: vi.fn(),
      },
      BrowserWindow: MockBrowserWindow,
      crashReporter: { start: vi.fn() },
      dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })), showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
      ipcMain: { handle: ipcHandle },
      nativeTheme: { shouldUseDarkColors: true, themeSource: "dark" },
      powerMonitor: { on: vi.fn() },
      protocol: { registerSchemesAsPrivileged: vi.fn(), handle: protocolHandle },
      safeStorage: {},
      shell: { openPath: vi.fn(async () => ""), openExternal: vi.fn(async () => undefined) },
    };
  });

  const mod = await import("../electron/app.js");
  await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("activate", expect.any(Function)));

  const cleanup = () => {
    for (const [index, event] of events.entries()) {
      for (const listener of emitter.listeners(event)) {
        if (!beforeListeners[index]?.includes(listener)) {
          emitter.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
    vi.doUnmock("electron");
    vi.doUnmock("../electron/bridge.js");
    vi.resetModules();
  };

  return {
    mod,
    userData,
    appOn,
    appendSwitch,
    ipcHandle,
    protocolHandle,
    requestSingleInstanceLock,
    loadFileCalls,
    loadUrlCalls,
    windowOptions,
    windows,
    cleanup,
  };
}

describe("U-053: 生产态禁用 ELECTRON_RENDERER_URL 与研发开关，研发态仅允许回环地址", () => {
  it("resolveDevRendererUrl 与 resolveWindowPage 严格区分打包态与回环白名单", async () => {
    const boot = await bootElectronAppMock({ isPackaged: false });
    try {
      const { resolveDevRendererUrl, resolveWindowPage } = boot.mod;

      // 生产打包态：哪怕传入本机回环地址与 debug 开关也一律拒绝
      expect(resolveDevRendererUrl("http://127.0.0.1:5173", true)).toBeNull();
      expect(resolveDevRendererUrl("http://localhost:5173/", true)).toBeNull();
      expect(resolveDevRendererUrl("http://[::1]:5173", true)).toBeNull();
      expect(resolveWindowPage({ AVW_DESKTOP_WINDOW: "debug" }, true)).toBe("ui");

      // 非打包态：仅允许显式端口的 http 回环地址
      expect(resolveDevRendererUrl("http://127.0.0.1:5173", false)).toBe("http://127.0.0.1:5173");
      expect(resolveDevRendererUrl("http://127.0.0.1:5173/", false)).toBe("http://127.0.0.1:5173");
      expect(resolveDevRendererUrl("http://localhost:5173/", false)).toBe("http://localhost:5173");
      expect(resolveDevRendererUrl("http://[::1]:5173", false)).toBe("http://[::1]:5173");
      expect(resolveWindowPage({ AVW_DESKTOP_WINDOW: "debug" }, false)).toBe("debug");

      // 拒绝外部域名、https、凭据、子路径、查询串、无端口及危险协议
      for (const bad of [
        "",
        "https://evil.example",
        "http://evil.example:5173",
        "https://127.0.0.1:5173",
        "http://127.0.0.1.evil.example:5173",
        "http://user:pass@127.0.0.1:5173",
        "http://127.0.0.1:5173/subpath",
        "http://127.0.0.1:5173/?x=1",
        "http://127.0.0.1:5173/#frag",
        "http://127.0.0.1",
        "http://localhost",
        "http://0.0.0.0:5173",
        "file:///tmp/index.html",
        "javascript:alert(1)",
        "http://127.0.0.1:5173\n",
      ]) {
        expect(resolveDevRendererUrl(bad, false), `should reject ${bad}`).toBeNull();
      }
    } finally {
      boot.cleanup();
    }
  });

  it("app.isPackaged=true 时忽略 ELECTRON_RENDERER_URL / AVW_DESKTOP_WINDOW=debug / SMOKE / ALLOW_MULTI_INSTANCE", async () => {
    const boot = await bootElectronAppMock({
      isPackaged: true,
      rendererUrl: "http://127.0.0.1:5173",
      windowPage: "debug",
      smoke: "1",
      allowMultiInstance: "1",
    });
    try {
      // 生产态必须忽略 devUrl，走本地静态 ui 页面与直连代理，且保留单实例锁
      expect(boot.loadUrlCalls).toEqual([]);
      expect(boot.loadFileCalls).toHaveLength(1);
      expect(boot.windowOptions[0]?.title).toBe("CraneFilm");
      expect(boot.appendSwitch).toHaveBeenCalledWith("no-proxy-server");
      expect(boot.requestSingleInstanceLock).toHaveBeenCalledTimes(1);

      await vi.waitFor(async () => {
        const logText = await readFile(path.join(boot.userData, "application.jsonl"), "utf8");
        expect(logText).toContain("dev-renderer-url-rejected");
      });
    } finally {
      boot.cleanup();
    }
  });

  it("非打包态传入外部恶意 ELECTRON_RENDERER_URL 时拒绝加载并回退静态页", async () => {
    const boot = await bootElectronAppMock({
      isPackaged: false,
      rendererUrl: "https://evil.example/hijack",
    });
    try {
      expect(boot.loadUrlCalls).toEqual([]);
      expect(boot.loadFileCalls).toHaveLength(1);
      expect(boot.appendSwitch).toHaveBeenCalledWith("no-proxy-server");

      await vi.waitFor(async () => {
        const logText = await readFile(path.join(boot.userData, "application.jsonl"), "utf8");
        expect(logText).toContain("dev-renderer-url-rejected");
      });
    } finally {
      boot.cleanup();
    }
  });
});

describe("U-054: Electron Session 最小权限拦截与全局 web-contents-created / webview 护栏", () => {
  it("session-created 仅允许 clipboard-sanitized-write，拒绝敏感权限与所有设备权限", async () => {
    const boot = await bootElectronAppMock({ isPackaged: false });
    try {
      const sessionCreated = boot.appOn.mock.calls.find(([event]) => event === "session-created")?.[1] as
        | ((ses: Record<string, unknown>) => void)
        | undefined;
      expect(typeof sessionCreated).toBe("function");

      type PermRequestHandler = (wc: unknown, permission: string, cb: (allowed: boolean) => void) => void;
      type PermCheckHandler = (wc: unknown, permission: string) => boolean;
      type DevicePermHandler = (details: { deviceType?: string }) => boolean;
      let requestHandler: PermRequestHandler | null = null;
      let checkHandler: PermCheckHandler | null = null;
      let deviceHandler: DevicePermHandler | null = null;

      const fakeSession = {
        setSpellCheckerEnabled: vi.fn(),
        setSpellCheckerDictionaryDownloadURL: vi.fn(),
        setPermissionRequestHandler: vi.fn((fn: PermRequestHandler) => {
          requestHandler = fn;
        }),
        setPermissionCheckHandler: vi.fn((fn: PermCheckHandler) => {
          checkHandler = fn;
        }),
        setDevicePermissionHandler: vi.fn((fn: DevicePermHandler) => {
          deviceHandler = fn;
        }),
      };

      sessionCreated!(fakeSession);
      const reqH = requestHandler as PermRequestHandler | null;
      const chkH = checkHandler as PermCheckHandler | null;
      const devH = deviceHandler as DevicePermHandler | null;
      expect(reqH).not.toBeNull();
      expect(chkH).not.toBeNull();
      expect(devH).not.toBeNull();

      // 仅 clipboard-sanitized-write 获准
      const allowCb = vi.fn();
      reqH!({}, "clipboard-sanitized-write", allowCb);
      expect(allowCb).toHaveBeenCalledWith(true);
      expect(chkH!({}, "clipboard-sanitized-write")).toBe(true);

      // 其余全部敏感权限默认拒绝
      for (const denied of ["media", "geolocation", "notifications", "clipboard-read", "display-capture", "midi", "usb"]) {
        const denyCb = vi.fn();
        reqH!({}, denied, denyCb);
        expect(denyCb, `request ${denied}`).toHaveBeenCalledWith(false);
        expect(chkH!({}, denied), `check ${denied}`).toBe(false);
      }

      // 所有设备权限一律拒绝
      expect(devH!({ deviceType: "usb" })).toBe(false);
      expect(devH!({ deviceType: "serial" })).toBe(false);
      expect(devH!({ deviceType: "hid" })).toBe(false);
    } finally {
      boot.cleanup();
    }
  });

  it("web-contents-created 全局拦截 will-attach-webview、未受管新窗与越界导航", async () => {
    const boot = await bootElectronAppMock({ isPackaged: false, rendererUrl: "http://127.0.0.1:5173" });
    try {
      const wcCreated = boot.appOn.mock.calls.find(([event]) => event === "web-contents-created")?.[1] as
        | ((event: unknown, contents: Record<string, unknown>) => void)
        | undefined;
      expect(typeof wcCreated).toBe("function");

      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      type OpenHandler = (details: { url: string }) => { action: string };
      let openHandler: OpenHandler | null = null;
      const auxContents = {
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        setWindowOpenHandler: (fn: OpenHandler) => {
          openHandler = fn;
        },
      };

      wcCreated!({}, auxContents);

      // 1) will-attach-webview 必须 preventDefault
      const webviewEvent = { preventDefault: vi.fn() };
      expect(listeners.get("will-attach-webview")?.length).toBe(1);
      listeners.get("will-attach-webview")![0]!(webviewEvent);
      expect(webviewEvent.preventDefault).toHaveBeenCalledTimes(1);

      // 2) setWindowOpenHandler 默认拒绝
      const resolvedOpenHandler = openHandler as OpenHandler | null;
      expect(resolvedOpenHandler).not.toBeNull();
      expect(resolvedOpenHandler!({ url: "https://evil.example/popup" })).toEqual({ action: "deny" });

      // 3) 越界导航被拦截，合法入口地址放行
      const badNav = { url: "https://evil.example/phish", preventDefault: vi.fn() };
      listeners.get("will-navigate")![0]!(badNav, badNav.url);
      expect(badNav.preventDefault).toHaveBeenCalledTimes(1);

      const okNav = { url: "http://127.0.0.1:5173/ui/index.html#/overview", preventDefault: vi.fn() };
      listeners.get("will-navigate")![0]!(okNav, okNav.url);
      expect(okNav.preventDefault).not.toHaveBeenCalled();
    } finally {
      boot.cleanup();
    }
  });
});

describe("U-055: 方式乙 service-child 提前注册 disconnect/message 监听并兼容 connected===undefined", () => {
  const PROCESS_EVENTS = ["SIGTERM", "SIGINT", "disconnect", "uncaughtException", "unhandledRejection", "message"] as const;

  function snapshotProcessListeners() {
    const emitter = process as unknown as EventEmitter;
    const before = PROCESS_EVENTS.map((ev) => emitter.listeners(ev));
    return {
      newListeners(event: (typeof PROCESS_EVENTS)[number]) {
        const idx = PROCESS_EVENTS.indexOf(event);
        return emitter.listeners(event).filter((fn) => !before[idx]?.includes(fn));
      },
      restore() {
        for (const [idx, event] of PROCESS_EVENTS.entries()) {
          for (const listener of emitter.listeners(event)) {
            if (!before[idx]?.includes(listener)) {
              emitter.removeListener(event, listener as (...args: unknown[]) => void);
            }
          }
        }
      },
    };
  }

  function installScopedProcessSend(
    ipcMessages: Array<{ type?: string; port?: number }>,
  ): () => void {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "send");
    const originalSend = typeof process.send === "function" ? process.send.bind(process) : undefined;
    Object.defineProperty(process, "send", {
      value: (msg: unknown, ...rest: unknown[]) => {
        if (
          typeof msg === "object"
          && msg !== null
          && typeof (msg as { type?: unknown }).type === "string"
          && (msg as { type: string }).type.startsWith("avw-service-")
        ) {
          ipcMessages.push(msg as { type?: string; port?: number });
          return true;
        }
        if (originalSend) {
          return (originalSend as (...args: unknown[]) => boolean)(msg, ...rest);
        }
        return true;
      },
      configurable: true,
      writable: true,
    });
    return () => {
      if (originalDescriptor) {
        Object.defineProperty(process, "send", originalDescriptor);
      } else {
        delete (process as { send?: unknown }).send;
      }
    };
  }

  it("probeAvailability 挂起期间收到 SERVICE_CHILD_SHUTDOWN 立即退出且不启动服务、不发送 READY", async () => {
    const ipcMessages: Array<{ type?: string; port?: number }> = [];
    const originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const snap = snapshotProcessListeners();
    const restoreSend = installScopedProcessSend(ipcMessages);
    let releaseProbe!: () => void;
    const probeGate = new Promise<boolean>((resolve) => {
      releaseProbe = () => resolve(false);
    });
    const startDesktopServiceMock = vi.fn(async () => ({
      port: 49901,
      tokenSource: "internal" as const,
      close: vi.fn(async () => undefined),
    }));

    try {
      vi.resetModules();
      vi.stubEnv("AVW_SAFE_STORAGE_URL", "http://127.0.0.1:55551");
      vi.stubEnv("AVW_SAFE_STORAGE_TOKEN", "early-shutdown-safe-token");
      vi.stubEnv("AVW_SERVICE_PORT", "");

      Object.defineProperty(process, "connected", { value: true, configurable: true, writable: true });

      vi.doMock("../src/service/settings/secret-codec.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/settings/secret-codec.js")>();
        return {
          ...actual,
          createRemoteSecretCodec: (opts: { baseUrl: string; authToken: string }) => ({
            ...actual.createRemoteSecretCodec(opts),
            probeAvailability: () => probeGate,
          }),
        };
      });
      vi.doMock("../src/service/main.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/main.js")>();
        return {
          ...actual,
          startDesktopService: startDesktopServiceMock,
        };
      });

      const importPromise = import("../electron/service-child.js");
      await vi.waitFor(() => expect(snap.newListeners("message").length).toBeGreaterThan(0));

      // 在 probeAvailability 仍未返回时发送停机指令
      for (const listener of snap.newListeners("message")) {
        (listener as (msg: unknown) => void)({ type: SERVICE_CHILD_SHUTDOWN });
      }
      expect(exitSpy).toHaveBeenCalledWith(0);

      // 放行 probe 后仍不得启动服务或发送 READY
      releaseProbe();
      await importPromise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(startDesktopServiceMock).not.toHaveBeenCalled();
      expect(ipcMessages.some((m) => m.type === SERVICE_CHILD_READY)).toBe(false);
    } finally {
      restoreSend();
      if (originalConnected) Object.defineProperty(process, "connected", originalConnected);
      else delete (process as { connected?: unknown }).connected;
      snap.restore();
      vi.doUnmock("../src/service/main.js");
      vi.doUnmock("../src/service/settings/secret-codec.js");
      vi.resetModules();
      exitSpy.mockRestore();
    }
  });

  it("startDesktopService 挂起期间父进程 disconnect 时，起服返回后立刻 close() 并退出且不发 READY", async () => {
    const ipcMessages: Array<{ type?: string; port?: number }> = [];
    const originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const snap = snapshotProcessListeners();
    const restoreSend = installScopedProcessSend(ipcMessages);
    const closeSpy = vi.fn(async () => undefined);
    let resolveStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });

    try {
      vi.resetModules();
      vi.stubEnv("AVW_SAFE_STORAGE_URL", "");
      vi.stubEnv("AVW_SAFE_STORAGE_TOKEN", "");
      vi.stubEnv("AVW_SERVICE_PORT", "");

      Object.defineProperty(process, "connected", { value: true, configurable: true, writable: true });

      vi.doMock("../src/service/main.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/main.js")>();
        return {
          ...actual,
          startDesktopService: vi.fn(async () => {
            await startGate;
            return {
              port: 49902,
              tokenSource: "internal" as const,
              close: closeSpy,
            };
          }),
        };
      });

      const importPromise = import("../electron/service-child.js");
      await vi.waitFor(() => expect(snap.newListeners("disconnect").length).toBeGreaterThan(0));

      // 模拟父进程在 startDesktopService 期间断连
      Object.defineProperty(process, "connected", { value: false, configurable: true, writable: true });
      for (const listener of snap.newListeners("disconnect")) {
        (listener as () => void)();
      }
      expect(closeSpy).not.toHaveBeenCalled();

      resolveStart();
      await importPromise;
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      expect(ipcMessages.some((m) => m.type === SERVICE_CHILD_READY)).toBe(false);
    } finally {
      restoreSend();
      if (originalConnected) Object.defineProperty(process, "connected", originalConnected);
      else delete (process as { connected?: unknown }).connected;
      snap.restore();
      vi.doUnmock("../src/service/main.js");
      vi.resetModules();
      exitSpy.mockRestore();
    }
  });

  it("process.send 存在且 process.connected === undefined 时正常启动并回报 READY（兼容 D08-02 测试桩）", async () => {
    const ipcMessages: Array<{ type?: string; port?: number }> = [];
    const originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const snap = snapshotProcessListeners();
    const restoreSend = installScopedProcessSend(ipcMessages);

    try {
      vi.resetModules();
      vi.stubEnv("AVW_SAFE_STORAGE_URL", "");
      vi.stubEnv("AVW_SAFE_STORAGE_TOKEN", "");
      vi.stubEnv("AVW_SERVICE_PORT", "");

      vi.doMock("../src/service/main.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/main.js")>();
        return {
          ...actual,
          resolveStartupToken: (env: NodeJS.ProcessEnv) => {
            // 模块导入完成后、main() 判定父通道前模拟 process.connected === undefined
            Object.defineProperty(process, "connected", { value: undefined, configurable: true, writable: true });
            return actual.resolveStartupToken(env);
          },
          startDesktopService: vi.fn(async () => ({
            port: 49903,
            tokenSource: "internal" as const,
            close: vi.fn(async () => undefined),
          })),
        };
      });

      await import("../electron/service-child.js");
      await vi.waitFor(() => expect(ipcMessages.some((m) => m.type === SERVICE_CHILD_READY && m.port === 49903)).toBe(true));
    } finally {
      restoreSend();
      if (originalConnected) Object.defineProperty(process, "connected", originalConnected);
      else delete (process as { connected?: unknown }).connected;
      snap.restore();
      vi.doUnmock("../src/service/main.js");
      vi.resetModules();
    }
  });
});

describe("U-056: service-supervisor 手动 restart() 与 executeAutoRestart() 并发竞态隔离", () => {
  it("自动重启正在 start() 期间调用手动 restart()，新健康子进程不被旧 catch 误杀且后续崩溃仍可感知", async () => {
    const workDir = makeTempDirSync("p1-supervisor-race-");
    const modeFile = path.join(workDir, "mode.txt");
    const slowStartedFile = path.join(workDir, "slow-started.txt");
    const raceChildPath = path.join(workDir, "race-child.mjs");
    writeFileSync(modeFile, "fast", "utf8");
    writeFileSync(
      raceChildPath,
      `
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
process.on("message", (msg) => {
  if (msg?.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
process.on("disconnect", () => process.exit(0));
const startServer = () => {
  const srv = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
  });
  srv.listen(0, "127.0.0.1", () => {
    process.send?.({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port: srv.address().port, tokenSource: "internal" });
  });
};
if (mode === "slow") {
  writeFileSync(${JSON.stringify(slowStartedFile)}, String(process.pid), "utf8");
  setTimeout(startServer, 1500);
} else {
  startServer();
}
      `,
      "utf8",
    );

    const exits: ServiceChildExitInfo[] = [];
    const diagnostics: string[] = [];
    const handle = await startServiceChild({
      childScript: raceChildPath,
      readyTimeoutMs: 6_000,
      autoRestart: { maxAttempts: 1, delayMs: 25, steadyResetMs: 60_000 },
      onExit: (info) => exits.push(info),
      onDiagnostic: (ev) => diagnostics.push(ev),
    });
    activeHandles.push(handle);

    // 1) 切 slow 模式并击毙初启子进程，触发 executeAutoRestart() 进入慢速 start()
    writeFileSync(modeFile, "slow", "utf8");
    handle.child?.kill();
    await waitUntil(() => existsSync(slowStartedFile), 8_000, 20);
    const slowPid = Number(readFileSync(slowStartedFile, "utf8").trim());
    expect(slowPid).toBeGreaterThan(0);

    // 2) 在 executeAutoRestart() 尚未就绪时切换回 fast 并触发手动 restart()（模拟休眠唤醒并发重启）
    writeFileSync(modeFile, "fast", "utf8");
    await handle.restart();
    const freshPid = handle.child?.pid;
    expect(handle.running).toBe(true);
    expect(freshPid).toBeGreaterThan(0);
    expect(freshPid).not.toBe(slowPid);

    // 3) 稍候确认旧 executeAutoRestart() 的 catch 分支绝不误杀 freshPid，也不误报 restartScheduled=false
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(handle.running).toBe(true);
    expect(handle.child?.pid).toBe(freshPid);
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(res.status).toBe(200);
    expect(exits.some((info) => info.restartScheduled === false)).toBe(false);
    expect(diagnostics).not.toContain("service-restart-exhausted");
    expect(diagnostics).not.toContain("service-restart-failed");

    // 4) 再次击毙 freshPid：验证 restarting 旗标未被锁死，handleExit 能正常感知并拉起下一个子进程
    if (existsSync(slowStartedFile)) unlinkSync(slowStartedFile);
    handle.child?.kill();
    await waitUntil(() => handle.running && handle.child !== null && handle.child.pid !== freshPid, 8_000, 30);
    const recoveredRes = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(recoveredRes.status).toBe(200);
  }, 25_000);
});
