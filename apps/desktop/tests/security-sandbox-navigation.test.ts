// B0-B —— C-21（沙箱/导航白名单）+ C-24（openExternalUrl 主进程校验）+ C-20（selectFiles 入参清洗与对话契约）回归测试。
import type { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import viteConfig from "../electron.vite.config.js";
import { IPC } from "../electron/ipc-contract.js";
import {
  isAllowedAppNavigation,
  sanitizeSelectFilesOptions,
  sanitizeUrlForLog,
  validateExternalUrl,
} from "../electron/security.js";

const harness = vi.hoisted(() => ({
  appOn: vi.fn(),
  getPath: vi.fn(),
  handle: vi.fn(),
  showOpenDialog: vi.fn(),
  openExternal: vi.fn(),
  setTitleBarOverlay: vi.fn(),
  setBackgroundColor: vi.fn(),
  nativeTheme: { shouldUseDarkColors: true, themeSource: "system" as "dark" | "light" | "system" },
  windows: [] as object[],
  webContentsListeners: new Map<string, Array<(...args: unknown[]) => void>>(),
}));

vi.mock("electron", () => {
  class MockBrowserWindow {
    static getAllWindows() { return harness.windows; }
    readonly webContents = {
      mainFrame: { url: "" },
      setWindowOpenHandler() {},
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = harness.webContentsListeners.get(event) ?? [];
        list.push(listener);
        harness.webContentsListeners.set(event, list);
      },
    };
    constructor() { harness.windows.push(this); }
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
      whenReady: () => Promise.resolve(),
      commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() },
      on: harness.appOn,
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showMessageBox: vi.fn(), showOpenDialog: harness.showOpenDialog },
    ipcMain: { handle: harness.handle },
    nativeTheme: harness.nativeTheme,
    net: { fetch: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    safeStorage: {},
    shell: { openPath: vi.fn(), openExternal: harness.openExternal },
  };
});

vi.mock("../electron/bridge.js", () => ({
  startShellBridge: async () => ({ apiRequest: vi.fn() }),
}));

describe("electron/security 纯函数安全边界", () => {
  it("isAllowedAppNavigation 仅放行同源同路径入口（忽略 #hash），拦截外部站/越界 file/危险协议", () => {
    const devEntries = ["http://127.0.0.1:5173/ui/index.html"];
    expect(isAllowedAppNavigation("http://127.0.0.1:5173/ui/index.html", devEntries)).toBe(true);
    expect(isAllowedAppNavigation("http://127.0.0.1:5173/ui/index.html#/steps/settings", devEntries)).toBe(true);
    expect(isAllowedAppNavigation("http://127.0.0.1:5173/other.html", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("http://127.0.0.1:5174/ui/index.html", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("https://evil.example/phish", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("http://user:pass@127.0.0.1:5173/ui/index.html", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("javascript:alert(1)", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("data:text/html,<script>alert(1)</script>", devEntries)).toBe(false);
    expect(isAllowedAppNavigation("file:///C:/Windows/win.ini", devEntries)).toBe(false);

    const winFileEntries = ["file:///E:/app/out/renderer/ui/index.html"];
    expect(isAllowedAppNavigation("file:///e:/app/out/renderer/ui/index.html#/review", winFileEntries, "win32")).toBe(true);
    expect(isAllowedAppNavigation("file:///E:/app/out/renderer/ui/other.html", winFileEntries, "win32")).toBe(false);
    expect(isAllowedAppNavigation("file:///E:/secrets/id_rsa", winFileEntries, "win32")).toBe(false);
  });

  it("validateExternalUrl 仅允许无凭据且有界的 http/https 网址", () => {
    expect(validateExternalUrl("https://example.com/docs?q=1")).toEqual({
      ok: true,
      url: "https://example.com/docs?q=1",
    });
    expect(validateExternalUrl("http://example.com/page").ok).toBe(true);

    expect(validateExternalUrl("file:///C:/Windows/system32").ok).toBe(false);
    expect(validateExternalUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateExternalUrl("data:text/html,hi").ok).toBe(false);
    expect(validateExternalUrl("https://user:secret@example.com/").ok).toBe(false);
    expect(validateExternalUrl(`https://example.com/${"a".repeat(2050)}`).ok).toBe(false);
    expect(validateExternalUrl("https://example.com/\nfoo").ok).toBe(false);
  });

  it("sanitizeSelectFilesOptions 清洗扩展名、全部控制字符与数量上限", () => {
    const cleaned = sanitizeSelectFilesOptions({
      title: " \u0001选择\u0007参考\u001f图片\u0000 ",
      multiple: true,
      filters: [
        { name: "\u0002Im\u0007ag\u001fes\u007f", extensions: [".PNG", "jpg", "../exe", "mp4", "PNG", "bad ext!"] },
        { name: "EmptyAfterFilter", extensions: ["../../bad", ""] },
      ],
    });
    expect(cleaned).toEqual({
      title: "选择参考图片",
      multiple: true,
      filters: [{ name: "Images", extensions: ["png", "jpg", "mp4"] }],
    });
  });

  it("sanitizeUrlForLog 剥离凭据与查询参数", () => {
    const safe = sanitizeUrlForLog("https://admin:topsecret@example.com/login?token=abc#sec");
    expect(safe).not.toContain("topsecret");
    expect(safe).not.toContain("token=abc");
    expect(safe).toContain("https://example.com/login");
  });
});

describe("app.ts 主进程导航拦截、openExternalUrl 与 selectFiles IPC", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "avw-sec-nav-"));
    vi.stubEnv("AVW_DESKTOP_SMOKE", "");
    vi.stubEnv("AVW_SERVICE_MODE", "in-process");
    vi.stubEnv("ELECTRON_RENDERER_URL", "http://127.0.0.1:5173/");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function bootApp(): Promise<Map<string, (...args: unknown[]) => unknown>> {
    vi.resetModules();
    harness.appOn.mockClear();
    harness.handle.mockClear();
    harness.showOpenDialog.mockReset();
    harness.openExternal.mockReset();
    harness.setTitleBarOverlay.mockReset();
    harness.setBackgroundColor.mockReset();
    harness.windows.length = 0;
    harness.webContentsListeners.clear();
    harness.getPath.mockReturnValue(directory);

    const events = ["uncaughtException", "unhandledRejection"] as const;
    const before = events.map((event) => (process as EventEmitter).listeners(event));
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

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    for (const [channel, fn] of harness.handle.mock.calls as Array<[string, (...args: unknown[]) => unknown]>) {
      handlers.set(channel, fn);
    }
    return handlers;
  }

  it("will-navigate / will-frame-navigate / will-redirect 阻断外部地址、file:// 与 javascript:，放行同入口 #hash（含尾斜杠规范化）", async () => {
    await bootApp();
    const navListeners = harness.webContentsListeners.get("will-navigate") ?? [];
    const frameNavListeners = harness.webContentsListeners.get("will-frame-navigate") ?? [];
    const redirListeners = harness.webContentsListeners.get("will-redirect") ?? [];
    expect(navListeners.length).toBeGreaterThan(0);
    expect(frameNavListeners.length).toBeGreaterThan(0);
    expect(redirListeners.length).toBeGreaterThan(0);

    const allowed = { url: "http://127.0.0.1:5173/ui/index.html#/review", preventDefault: vi.fn() };
    navListeners[0]!(allowed, "http://127.0.0.1:5173/ui/index.html#/review");
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    const frameAllowed = { url: "http://127.0.0.1:5173/ui/index.html#/review", preventDefault: vi.fn() };
    frameNavListeners[0]!(frameAllowed);
    expect(frameAllowed.preventDefault).not.toHaveBeenCalled();

    for (const bad of ["https://evil.com/steal", "file:///C:/secret.txt", "javascript:alert(1)", "data:text/html,xss"]) {
      const ev = { url: bad, preventDefault: vi.fn() };
      navListeners[0]!(ev, bad);
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);

      const evFrame = { url: bad, preventDefault: vi.fn() };
      frameNavListeners[0]!(evFrame);
      expect(evFrame.preventDefault).toHaveBeenCalledTimes(1);

      const evRedir = { url: bad, preventDefault: vi.fn() };
      redirListeners[0]!(evRedir, bad);
      expect(evRedir.preventDefault).toHaveBeenCalledTimes(1);
    }
  });

  it("开发与构建期 CSP 均包含 frame-src 'none' 与 object-src 'none' 且生产期剥离 dev 连接源", async () => {
    const uiSourceHtml = await readFile(path.resolve(process.cwd(), "src/ui/index.html"), "utf8");
    const debugSourceHtml = await readFile(path.resolve(process.cwd(), "src/renderer/index.html"), "utf8");
    expect(uiSourceHtml).toContain("frame-src 'none'");
    expect(uiSourceHtml).toContain("object-src 'none'");

    const plugins = ((viteConfig as { renderer?: { plugins?: unknown[] } }).renderer?.plugins ?? []).flat();
    const cspPlugin = plugins.find(
      (item): item is { name: string; transformIndexHtml: (html: string) => string } =>
        typeof item === "object" && item !== null && (item as { name?: string }).name === "avw:tighten-production-csp",
    );
    expect(cspPlugin).toBeDefined();

    for (const rawHtml of [uiSourceHtml, debugSourceHtml]) {
      const builtHtml = cspPlugin!.transformIndexHtml(rawHtml);
      expect(builtHtml).toContain("frame-src 'none'");
      expect(builtHtml).toContain("object-src 'none'");
      expect(builtHtml).not.toContain("ws://127.0.0.1:*");
      expect(builtHtml).not.toContain("http://localhost:*");
    }
  });

  function trustedEvent(): { sender: unknown; senderFrame: unknown } {
    const win = harness.windows[0] as { webContents: { mainFrame: unknown } };
    return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  }

  it("IPC.openExternalUrl 仅对校验通过的 http/https 调用 shell.openExternal，并拒绝非受信任来源", async () => {
    const handlers = await bootApp();
    const handler = handlers.get(IPC.openExternalUrl);
    expect(handler).toBeDefined();

    await expect(handler!({}, "https://example.com/guide")).rejects.toThrow(/未受信任/);

    await expect(handler!(trustedEvent(), "file:///C:/Windows/notepad.exe")).resolves.toBe(false);
    await expect(handler!(trustedEvent(), "javascript:alert(1)")).resolves.toBe(false);
    await expect(handler!(trustedEvent(), "https://u:p@example.com/")).resolves.toBe(false);
    expect(harness.openExternal).not.toHaveBeenCalled();

    harness.openExternal.mockResolvedValueOnce(undefined);
    await expect(handler!(trustedEvent(), "https://example.com/guide")).resolves.toBe(true);
    expect(harness.openExternal).toHaveBeenCalledWith("https://example.com/guide");
  });

  it("IPC.selectFiles 清洗过滤参数并透传 dialog.showOpenDialog，取消时返回空数组", async () => {
    const handlers = await bootApp();
    const handler = handlers.get(IPC.selectFiles);
    expect(handler).toBeDefined();

    harness.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["E:/proj/a.png", "E:/proj/b.jpg"] });
    const picked = await handler!(trustedEvent(), {
      title: "挑选参考图",
      multiple: true,
      filters: [{ name: "图片", extensions: [".PNG", "jpg", "../bad"] }],
    });
    expect(picked).toEqual(["E:/proj/a.png", "E:/proj/b.jpg"]);
    // U-172: mock app omits OS locale, so empty-OS fallback resolves to "en" ("图片" -> "Images").
    expect(harness.showOpenDialog).toHaveBeenCalledWith(expect.any(Object), {
      title: "挑选参考图",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Images", extensions: ["png", "jpg"] }],
    });

    harness.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: ["E:/proj/ignored.png"] });
    await expect(handler!(trustedEvent(), {})).resolves.toEqual([]);
  });

  it("IPC.setWindowTheme 放行 dark/light/system 并拒绝非法载荷", async () => {
    const handlers = await bootApp();
    const handler = handlers.get(IPC.setWindowTheme);
    expect(handler).toBeDefined();

    await expect(Promise.resolve().then(() => handler!(trustedEvent(), "light"))).resolves.toBeUndefined();
    expect(harness.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#d0d7e3", symbolColor: "#111318", height: 38 });
    expect(harness.setBackgroundColor).toHaveBeenLastCalledWith("#d0d7e3");

    await expect(Promise.resolve().then(() => handler!(trustedEvent(), "dark"))).resolves.toBeUndefined();
    expect(harness.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: "#040507", symbolColor: "#f2f4f8", height: 38 });
    expect(harness.setBackgroundColor).toHaveBeenLastCalledWith("#040507");

    await expect(Promise.resolve().then(() => handler!(trustedEvent(), "system"))).resolves.toBeUndefined();

    harness.setTitleBarOverlay.mockClear();
    expect(() => handler!(trustedEvent(), "blue")).toThrow(/Invalid window theme/);
    expect(() => handler!(trustedEvent(), { theme: "dark" })).toThrow(/Invalid window theme/);
    expect(harness.setTitleBarOverlay).not.toHaveBeenCalled();
  });
});
