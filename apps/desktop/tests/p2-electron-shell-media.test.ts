// Stage 3 Wave C1 (S3-6) regression tests for U-137, U-138, U-139, U-142, U-143.
import type { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IPC, type ApiRequestResult } from "../electron/ipc-contract.js";
import { createAvwMediaHandler } from "../electron/media-protocol.js";
import { computeProjectMediaScopeToken, extractMediaQueryScopeToken } from "../src/shared/media-scope.js";
import { mediaFileUrl, projectMediaScopeToken } from "../src/ui/lib/media-files.js";

const harness = vi.hoisted(() => ({
  getPath: vi.fn(),
  whenReady: vi.fn(async () => {}),
  appOn: vi.fn(),
  handle: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  apiRequest: vi.fn(),
  bridgeClose: vi.fn(async () => {}),
  serviceChildRestart: vi.fn(async () => {}),
  serviceChildClose: vi.fn(async () => {}),
  safeStorageProxyClose: vi.fn(async () => {}),
  openPath: vi.fn(async () => ""),
  openExternal: vi.fn(async () => {}),
  powerMonitorOn: vi.fn(),
  appExit: vi.fn(),
  appQuit: vi.fn(),
  webContentsSend: vi.fn(),
  webContentsExecuteJavaScript: vi.fn(async () => undefined),
  webContentsReload: vi.fn(),
  sessionClearCache: vi.fn(async () => {}),
  protocolHandle: vi.fn(),
  startServiceChildCalls: [] as Array<{
    onDiagnostic?: (event: string, details?: unknown) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; restartScheduled: boolean; uptimeMs: number }) => void;
  }>,
  windows: [] as object[],
}));

vi.mock("electron", () => {
  class MockBrowserWindow {
    static getAllWindows() {
      return harness.windows;
    }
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
    isDestroyed() {
      return false;
    }
    removeMenu() {}
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    on() {}
    async loadFile(filePath: string) {
      this.webContents.mainFrame.url = pathToFileURL(filePath).href;
    }
    async loadURL(url: string) {
      this.webContents.mainFrame.url = url;
    }
  }
  return {
    app: {
      getVersion: () => "0.3.0-p2-test",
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
  startShellBridge: async () => ({
    port: 43210,
    apiRequest: harness.apiRequest,
    close: harness.bridgeClose,
  }),
}));

vi.mock("../electron/safe-storage-proxy.js", () => ({
  startSafeStorageProxy: async () => ({
    port: 43211,
    baseUrl: "http://127.0.0.1:43211",
    authToken: "proxy-token-p2",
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
    opts.onDiagnostic?.("service-ready", { port: 43212 });
    return {
      port: 43212,
      tokenSource: "internal",
      running: true,
      child: null,
      restart: harness.serviceChildRestart,
      close: harness.serviceChildClose,
    };
  },
}));

vi.mock("../electron/resume-recovery.js", () => ({
  probeAndRecoverAfterResume: vi.fn(async () => ({ healthy: false, recovered: true })),
}));

let sandboxDir = "";

beforeEach(async () => {
  sandboxDir = await mkdtemp(path.join(tmpdir(), "avw-p2-electron-shell-"));
  vi.stubEnv("AVW_DESKTOP_SMOKE", "");
  vi.stubEnv("AVW_SERVICE_MODE", "in-process");
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  harness.windows.length = 0;
  harness.startServiceChildCalls.length = 0;
  harness.appOn.mockClear();
  harness.handle.mockClear();
  harness.showMessageBox.mockReset();
  harness.showMessageBox.mockResolvedValue({ response: 0 });
  harness.apiRequest.mockReset();
  harness.bridgeClose.mockReset();
  harness.bridgeClose.mockResolvedValue(undefined);
  harness.serviceChildRestart.mockReset();
  harness.serviceChildRestart.mockResolvedValue(undefined);
  harness.serviceChildClose.mockReset();
  harness.serviceChildClose.mockResolvedValue(undefined);
  harness.safeStorageProxyClose.mockReset();
  harness.safeStorageProxyClose.mockResolvedValue(undefined);
  harness.openPath.mockReset();
  harness.openPath.mockResolvedValue("");
  harness.openExternal.mockClear();
  harness.powerMonitorOn.mockClear();
  harness.appExit.mockClear();
  harness.appQuit.mockClear();
  harness.webContentsSend.mockClear();
  harness.webContentsExecuteJavaScript.mockClear();
  harness.webContentsReload.mockClear();
  harness.sessionClearCache.mockReset();
  harness.sessionClearCache.mockResolvedValue(undefined);
  harness.protocolHandle.mockClear();
  harness.getPath.mockReturnValue(sandboxDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function launchApp(): Promise<{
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

function trustedEvent(): { sender: unknown; senderFrame: unknown } {
  const win = harness.windows[0] as { webContents: { mainFrame: unknown } };
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

describe("U-137 & U-138: avw-media:// scope token, stream abort, single FileHandle & fail-closed CORS", () => {
  it("U-137: rejects stale project ?v=p<hash> tokens with 403 even for missing paths and accepts Junction/realpath tokens", async () => {
    const projectA = path.join(sandboxDir, "proj-a");
    const projectB = path.join(sandboxDir, "proj-b");
    const projectALink = path.join(sandboxDir, "proj-a-link");
    await mkdir(path.join(projectA, "outputs"), { recursive: true });
    await mkdir(path.join(projectB, "outputs"), { recursive: true });
    await writeFile(path.join(projectA, "outputs", "clip.mp4"), Buffer.from("PROJECT-A-BYTES!"));
    await writeFile(path.join(projectB, "outputs", "clip.mp4"), Buffer.from("PROJECT-B-BYTES!"));
    await symlink(projectA, projectALink, process.platform === "win32" ? "junction" : "dir");

    const tokenA = projectMediaScopeToken(projectA);
    const tokenB = projectMediaScopeToken(projectB);
    expect(tokenA).toBe(computeProjectMediaScopeToken(projectA));
    expect(tokenA).not.toBe(tokenB);
    expect(extractMediaQueryScopeToken(`?v=${tokenA}_rev3`)).toBe(tokenA);
    expect(extractMediaQueryScopeToken("?v=12345")).toBeNull();

    const blockedReasons: string[] = [];
    let currentRoot: string | null = projectALink;
    const handler = createAvwMediaHandler({
      getProjectRoot: () => currentRoot,
      onBlocked: (reason) => blockedReasons.push(reason),
    });

    // Both Junction-derived token and canonical realpath token succeed on Project A.
    const realProjectA = await realpath(projectA);
    const urlByLink = mediaFileUrl("outputs/clip.mp4", projectALink, { cacheKey: "v1" });
    const urlByReal = mediaFileUrl("outputs/clip.mp4", realProjectA, { cacheKey: "v1" });
    expect((await handler(new Request(urlByLink))).status).toBe(200);
    expect((await handler(new Request(urlByReal))).status).toBe(200);

    // Switch to Project B -> Project A scoped URLs are blocked with 403 (never reading B or probing 404).
    currentRoot = projectB;
    const staleClipRes = await handler(new Request(urlByReal));
    expect(staleClipRes.status).toBe(403);
    const staleMissingRes = await handler(
      new Request(`avw-media://project/outputs/only-in-a.png?v=${tokenA}`),
    );
    expect(staleMissingRes.status).toBe(403);
    expect(blockedReasons).toContain("project-scope-mismatch");

    // Project B scoped URL and unscoped legacy URLs still succeed on Project B.
    const urlB = mediaFileUrl("outputs/clip.mp4", projectB);
    const okB = await handler(new Request(urlB));
    expect(okB.status).toBe(200);
    expect(await okB.text()).toBe("PROJECT-B-BYTES!");
    expect((await handler(new Request("avw-media://project/outputs/clip.mp4?v=legacy123"))).status).toBe(200);
  });

  it("U-137: aborts in-flight media streams immediately when project switches via AbortController", async () => {
    const projectA = path.join(sandboxDir, "stream-a");
    const projectB = path.join(sandboxDir, "stream-b");
    await mkdir(path.join(projectA, "outputs"), { recursive: true });
    await mkdir(path.join(projectB, "outputs"), { recursive: true });
    // Large enough file (> 512KB) so multiple read chunks stay in flight.
    await writeFile(path.join(projectA, "outputs", "large.mp4"), Buffer.alloc(1024 * 1024, 0x41));
    await writeFile(path.join(projectB, "outputs", "large.mp4"), Buffer.alloc(1024, 0x42));

    let currentRoot: string | null = projectA;
    let projectAbort = new AbortController();
    const handler = createAvwMediaHandler({
      getProjectRoot: () => currentRoot,
      getProjectAbortSignal: () => projectAbort.signal,
    });

    const res = await handler(new Request(mediaFileUrl("outputs/large.mp4", projectA)));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    // Switch project & trigger project-level abort while stream is still open.
    currentRoot = projectB;
    projectAbort.abort();
    projectAbort = new AbortController();

    // Remaining read must terminate cleanly (either erroring or ending early) without hanging or leaking handles.
    let totalBytes = firstChunk.value?.byteLength ?? 0;
    let terminatedEarly = false;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        totalBytes += next.value.byteLength;
      }
      if (totalBytes < 1024 * 1024) {
        terminatedEarly = true;
      }
    } catch {
      terminatedEarly = true;
    } finally {
      reader.releaseLock();
    }
    expect(terminatedEarly).toBe(true);
  });

  it("U-138: single FileHandle open prevents FD leaks across HEAD/416/499/empty/GET/Range and enforces fail-closed Origin: null", async () => {
    const proj = path.join(sandboxDir, "u138-proj");
    await mkdir(path.join(proj, "outputs"), { recursive: true });
    const clipPath = path.join(proj, "outputs", "clip.mp4");
    const emptyPath = path.join(proj, "outputs", "empty.mp4");
    await writeFile(clipPath, Buffer.from("0123456789abcdef"));
    await writeFile(emptyPath, Buffer.alloc(0));

    const handler = createAvwMediaHandler({
      getProjectRoot: () => proj,
      allowedOrigins: ["http://127.0.0.1:5173"],
    });

    // Fail-closed Origin: null without Sec-Fetch-Dest.
    const noDest = await handler(new Request("avw-media://project/outputs/clip.mp4", { headers: { Origin: "null" } }));
    expect(noDest.status).toBe(200);
    expect(noDest.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await noDest.text()).toBe("0123456789abcdef");

    // Allowed Sec-Fetch-Dest: video -> returns Access-Control-Allow-Origin: null.
    const videoDest = await handler(
      new Request("avw-media://project/outputs/clip.mp4", {
        headers: { Origin: "null", "Sec-Fetch-Dest": "video" },
      }),
    );
    expect(videoDest.headers.get("Access-Control-Allow-Origin")).toBe("null");
    await videoDest.arrayBuffer();

    // Exercise HEAD, 416, empty GET, pre-aborted 499, and Range 206.
    expect((await handler(new Request("avw-media://project/outputs/clip.mp4", { method: "HEAD" }))).status).toBe(200);
    expect(
      (await handler(new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=99-100" } }))).status,
    ).toBe(416);
    expect((await handler(new Request("avw-media://project/outputs/empty.mp4"))).status).toBe(200);
    const preAborted = new AbortController();
    preAborted.abort();
    expect((await handler(new Request("avw-media://project/outputs/clip.mp4", { signal: preAborted.signal }))).status).toBe(499);
    const rangeRes = await handler(
      new Request("avw-media://project/outputs/clip.mp4", { headers: { Range: "bytes=4-7" } }),
    );
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe("4567");

    // All handles must be closed cleanly so immediate removal succeeds on Windows without EBUSY.
    await expect(rm(proj, { recursive: true, force: true })).resolves.toBeUndefined();
  });
});

describe("U-139, U-142, U-143: Electron IPC.revealProject safety, fatal incident lock release & Mode B restart cleanup", () => {
  it("U-139: IPC.revealProject blocks regular files/dangling symlinks, resolves valid Junctions, and blocks symlinked settings/diagnostics before mkdir", async () => {
    const { handlers } = await launchApp();
    const apiHandler = handlers.get(IPC.apiRequest) as (
      _event: unknown,
      method: string,
      endpoint: string,
      body?: unknown,
    ) => Promise<ApiRequestResult>;
    const revealHandler = handlers.get(IPC.revealProject) as (
      _event: unknown,
      input?: unknown,
    ) => Promise<boolean>;

    const realProjDir = path.join(sandboxDir, "real-project");
    const junctionProj = path.join(sandboxDir, "junction-project");
    const fakeScriptPath = path.join(sandboxDir, "replaced-script.bat");
    await mkdir(realProjDir, { recursive: true });
    await symlink(realProjDir, junctionProj, process.platform === "win32" ? "junction" : "dir");
    await writeFile(fakeScriptPath, "@echo off\n", "utf8");

    // 1. Project root replaced by regular file -> blocked, shell.openPath NEVER invoked.
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: fakeScriptPath } } });
    await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: fakeScriptPath });
    await expect(revealHandler(trustedEvent())).resolves.toBe(false);
    expect(harness.openPath).not.toHaveBeenCalled();

    // 2. Valid Junction pointing to a real directory -> resolved to canonical realpath directory before openPath.
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: junctionProj } } });
    await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: junctionProj });
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);
    expect(harness.openPath).toHaveBeenLastCalledWith(await realpath(realProjDir));

    // 3. Symlinked settingsDirectory for diagnostics -> blocked BEFORE mkdir touches symlink target.
    const outsideTarget = path.join(sandboxDir, "outside-settings-target");
    const settingsDir = path.join(sandboxDir, "settings");
    await mkdir(outsideTarget, { recursive: true });
    await symlink(outsideTarget, settingsDir, process.platform === "win32" ? "junction" : "dir");
    harness.openPath.mockClear();
    await expect(revealHandler(trustedEvent(), { target: "diagnostics" })).resolves.toBe(false);
    expect(harness.openPath).not.toHaveBeenCalled();
  });

  it("U-142: fatal handleIncident closes bridge/serviceChild/safeStorageProxy BEFORE dialog.showMessageBox resolves", async () => {
    vi.stubEnv("AVW_SERVICE_MODE", "child");
    const { uncaughtListeners } = await launchApp();

    let releaseDialog!: () => void;
    const dialogGate = new Promise<{ response: number }>((resolve) => {
      releaseDialog = () => resolve({ response: 0 });
    });
    const order: string[] = [];
    harness.bridgeClose.mockImplementation(async () => {
      order.push("bridge.close");
    });
    harness.serviceChildClose.mockImplementation(async () => {
      order.push("serviceChild.close");
    });
    harness.safeStorageProxyClose.mockImplementation(async () => {
      order.push("safeStorageProxy.close");
    });
    harness.showMessageBox.mockImplementation(async () => {
      order.push("dialog.showMessageBox");
      return dialogGate;
    });

    uncaughtListeners[0]!(new Error("fatal-lock-release-check"));
    await vi.waitFor(() => expect(harness.showMessageBox).toHaveBeenCalledTimes(1));

    // Resources MUST ALREADY be closed while the modal dialog is still open on screen!
    expect(harness.bridgeClose).toHaveBeenCalledTimes(1);
    expect(harness.serviceChildClose).toHaveBeenCalledTimes(1);
    expect(harness.safeStorageProxyClose).toHaveBeenCalledTimes(1);
    expect(order.indexOf("bridge.close")).toBeLessThan(order.indexOf("dialog.showMessageBox"));
    expect(order.indexOf("serviceChild.close")).toBeLessThan(order.indexOf("dialog.showMessageBox"));
    expect(order.indexOf("safeStorageProxy.close")).toBeLessThan(order.indexOf("dialog.showMessageBox"));
    expect(harness.appExit).not.toHaveBeenCalled();

    releaseDialog();
    await vi.waitFor(() => expect(harness.appExit).toHaveBeenCalledWith(1));
  });

  it("U-143: Mode B powerMonitor resume recovery clears openedProjectRoot and flushes renderer session caches", async () => {
    vi.stubEnv("AVW_SERVICE_MODE", "child");
    const { handlers, resumeListeners } = await launchApp();
    const apiHandler = handlers.get(IPC.apiRequest) as (
      _event: unknown,
      method: string,
      endpoint: string,
      body?: unknown,
    ) => Promise<ApiRequestResult>;
    const revealHandler = handlers.get(IPC.revealProject) as (_event: unknown) => Promise<boolean>;

    const projectDir = path.join(sandboxDir, "resume-proj");
    await mkdir(projectDir, { recursive: true });
    harness.apiRequest.mockResolvedValueOnce({ status: 200, body: { ok: true, data: { projectRoot: projectDir } } });
    await apiHandler(trustedEvent(), "POST", "/api/project/open", { path: projectDir });
    await expect(revealHandler(trustedEvent())).resolves.toBe(true);

    harness.sessionClearCache.mockClear();
    harness.webContentsSend.mockClear();
    expect(resumeListeners.length).toBeGreaterThan(0);
    resumeListeners[0]!();

    await vi.waitFor(() => expect(harness.sessionClearCache).toHaveBeenCalledTimes(1));
    await expect(revealHandler(trustedEvent())).resolves.toBe(false);
    expect(harness.webContentsSend).toHaveBeenCalledWith(IPC.clearRendererCache);
    expect(harness.webContentsExecuteJavaScript).not.toHaveBeenCalled();
  });
});
