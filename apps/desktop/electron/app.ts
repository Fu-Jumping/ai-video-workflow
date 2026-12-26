import { lstat, mkdir, realpath, stat } from "node:fs/promises";
// E0 壳 —— Electron 主进程应用模块：服务获取方式按 AVW_SERVICE_MODE 二选一。
//   甲（默认）：服务跑在主进程内（startShellBridge 自起 startDesktopService）；
//   乙（AVW_SERVICE_MODE=child）：服务跑在独立子进程（service-supervisor spawn
//      out/main/service-child.mjs），主进程持句柄；子进程崩溃可感知并自动重启（有限次）。
// 渲染层一律只经 IPC 契约访问主进程：正式界面经 apiRequest 代理通道
// 调服务端点（Authorization 由主进程附加，令牌不进渲染层、不打印、不落盘）。
// 窗口页面双入口并存：默认加载正式界面（out/renderer/ui/index.html），
// AVW_DESKTOP_WINDOW=debug 切回 E0 调试页（out/renderer/renderer/index.html）。
// 方式乙的启动令牌由主进程按既有规则解析（环境变量优先，否则内部随机生成）并经
// AVW_DESKTOP_TOKEN 注入子进程环境——同一令牌主子两侧各持一份，桥接层代理请求才能附加鉴权。
import path from "node:path";
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, nativeTheme, powerMonitor, protocol, safeStorage, shell, type MenuItemConstructorOptions, type Session } from "electron";
import { materialKind, prepareHumanMaterial } from "./human-materials.js";
import {
  buildMacAppMenuTemplate,
  getMainProcessStrings,
  parseStoredLocaleMode,
  translateMainDynamicText,
  type MainProcessStrings,
} from "./i18n-main.js";
import { startShellBridge, type ShellBridge } from "./bridge.js";
import { createAvwMediaHandler } from "./media-protocol.js";
import { probeAndRecoverAfterResume } from "./resume-recovery.js";
import { createRuntimeLog, clearRuntimeIncident, readRuntimeIncident, recordRuntimeIncident, type IncidentKind } from "./runtime-log.js";
import { startSafeStorageProxy, type SafeStorageProxyHandle } from "./safe-storage-proxy.js";
import { isAllowedAppNavigation, sanitizeSelectFilesOptions, sanitizeUrlForLog, validateExternalUrl } from "./security.js";
import {
  IPC,
  type ApiRequestResult,
  type ProjectFilesChangedEvent,
  type ResolvedWindowTheme,
  type WindowTheme,
} from "./ipc-contract.js";
import { registerRedactedSecret } from "../src/service/log/secret-redactor.js";
import { resolveDiagnosticsDirectory } from "../src/service/log/diagnostic-pack.js";
import { projectSwitchEndpoint, resolveStartupToken, TOKEN_ENV_VAR } from "../src/service/main.js";
import { registerForbiddenLocalPort, unregisterForbiddenLocalPort } from "../src/service/settings/provider-fetch.js";
import { createSafeStorageSecretCodec } from "../src/service/settings/secret-codec.js";
import { SETTINGS_DIR_ENV_VAR, type LocaleMode } from "../src/service/settings/types.js";
import {
  FORBIDDEN_LOCAL_PORTS_ENV_VAR,
  SAFE_STORAGE_TOKEN_ENV_VAR,
  SAFE_STORAGE_URL_ENV_VAR,
} from "./service-child-protocol.js";
import {
  DEFAULT_RESTART_BACKOFF_MS,
  DEFAULT_STEADY_RESET_MS,
  SERVICE_MODE_ENV_VAR,
  SERVICE_MODE_VALUE_CHILD,
  resolveServiceMode,
  startServiceChild,
  type ServiceChildHandle,
} from "./service-supervisor.js";

export { probeAndRecoverAfterResume };

// C-22: 在 app.whenReady() 之前注册受控只读媒体协议（支持标准 URL、安全源、Fetch API 与 Range 流）。
protocol.registerSchemesAsPrivileged([
  {
    scheme: "avw-media",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

const DEV_LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DEV_URL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const ALLOWED_SESSION_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write"]);

export function isAppPackaged(electronApp: { isPackaged?: unknown } = app): boolean {
  return electronApp?.isPackaged === true;
}

/**
 * 解析研发态渲染层服务地址（U-053）：
 * - 生产打包态（isPackaged === true）无条件忽略 ELECTRON_RENDERER_URL；
 * - 非打包态也仅放行无凭据、无查询串/片段、明确端口（1–65535）的本机回环 http:// 地址。
 */
export function resolveDevRendererUrl(
  rawUrl: string | undefined = process.env.ELECTRON_RENDERER_URL,
  packaged: boolean = isAppPackaged(),
): string | null {
  if (packaged) return null;
  if (typeof rawUrl !== "string") return null;
  if (DEV_URL_CONTROL_CHAR_RE.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (!DEV_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (!/^\d{1,5}$/u.test(parsed.port)) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return null;
  return parsed.origin;
}

const initialDevRendererUrl = resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, isAppPackaged());

// 两个 Chromium 网络上下文都可能在窗口加载前启动系统代理自动发现。
// 在 Electron 初始化网络上下文前给默认桌面壳设置直连，保留显式代理和研发渲染服务的设置。
// 本地服务和模型请求走 Node fetch，不使用这条 Chromium 代理配置。
if (
  !initialDevRendererUrl &&
  !["no-proxy-server", "proxy-server", "proxy-pac-url", "proxy-auto-detect"].some((flag) => app.commandLine.hasSwitch(flag))
) {
  app.commandLine.appendSwitch("no-proxy-server");
}

// 资源锚点：out/ 下产物的布局无关解析（preload.mjs / renderer/index.html）。
// 双入口构建会把应用代码拆进 out/main/chunks/，import.meta.url 直接锚定会错位；
// 而 electron.exe 直启 out/main/main.js（冒烟/探针）时 app.getAppPath() 又不可靠。
// 两个候选都试：getAppPath/out/<rel>（dev 与打包均正确）→ 从模块目录逐级向上找 out/<rel>。
function resolveOutAsset(relative: string): string {
  const candidates = [path.join(app.getAppPath(), "out", relative)];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(path.join(dir, "out", relative));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] as string;
}

const PRELOAD_PATH = resolveOutAsset(path.join("preload", "preload.cjs"));
/** 正式界面（E1）与 E0 调试页两个渲染层入口（root=src 双 html 布局：renderer/ 与 ui/）。 */
const UI_INDEX = path.join("renderer", "ui", "index.html");
const DEBUG_INDEX = path.join("renderer", "renderer", "index.html");
/** 窗口页面选择：仅非打包态允许 AVW_DESKTOP_WINDOW=debug 切调试页；生产态与默认始终加载正式界面。 */
type WindowPage = "ui" | "debug";
export function resolveWindowPage(
  env: NodeJS.ProcessEnv = process.env,
  packaged: boolean = isAppPackaged(),
): WindowPage {
  return !packaged && env.AVW_DESKTOP_WINDOW === "debug" ? "debug" : "ui";
}
/** 按页面选入口：请求页优先，缺文件时回退另一页（静态文件模式有意义；都缺时返回请求页让报错可诊断）。 */
function resolvePageAsset(page: WindowPage): { relative: string; page: WindowPage } {
  const ui = { relative: UI_INDEX, page: "ui" as const };
  const debug = { relative: DEBUG_INDEX, page: "debug" as const };
  const ordered = page === "ui" ? [ui, debug] : [debug, ui];
  for (const candidate of ordered) {
    if (existsSync(resolveOutAsset(candidate.relative))) return candidate;
  }
  return ordered[0];
}
/** 冒烟模式：仅非打包态生效；被自动化测试 spawn，就绪后打一行标记并自动退出（不进交互）。 */
const SMOKE = !isAppPackaged() && process.env.AVW_DESKTOP_SMOKE === "1";
// 自动化冒烟不读取用户已保存的设置/凭据；主进程和服务子进程沿用同一临时目录。
if (SMOKE) {
  const smokeProfile = mkdtempSync(path.join(tmpdir(), "avw-smoke-profile-"));
  app.setPath("userData", smokeProfile);
  app.setAppLogsPath(path.join(smokeProfile, "logs"));
}
const runtimeLog = createRuntimeLog(SMOKE && process.env.AVW_DESKTOP_LOG_DIR ? process.env.AVW_DESKTOP_LOG_DIR : app.getPath("logs"));
if (typeof process.env.ELECTRON_RENDERER_URL === "string" && process.env.ELECTRON_RENDERER_URL.trim().length > 0 && !initialDevRendererUrl) {
  runtimeLog.write("warn", "dev-renderer-url-rejected", {
    packaged: isAppPackaged(),
    url: sanitizeUrlForLog(process.env.ELECTRON_RENDERER_URL),
  });
}
if (process.env.AVW_DESKTOP_TOKEN) {
  runtimeLog.addSecret(process.env.AVW_DESKTOP_TOKEN);
  registerRedactedSecret(process.env.AVW_DESKTOP_TOKEN);
}
const allowMultiInstance = SMOKE || (!isAppPackaged() && process.env.AVW_DESKTOP_ALLOW_MULTI_INSTANCE === "1");
const hasSingleInstanceLock =
  allowMultiInstance || typeof app.requestSingleInstanceLock !== "function"
    ? true
    : app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit?.();
} else if (typeof app.requestSingleInstanceLock === "function") {
  app.on("second-instance", () => {
    const win = mainWindow ?? BrowserWindow.getAllWindows()[0] ?? null;
    if (!win || win.isDestroyed()) return;
    if (typeof (win as { isMinimized?: () => boolean }).isMinimized === "function" && win.isMinimized()) {
      win.restore();
    }
    if (typeof (win as { show?: () => void }).show === "function") {
      win.show();
    }
    if (typeof (win as { focus?: () => void }).focus === "function") {
      win.focus();
    }
  });
}
/**
 * 切断内置拼写检查的词典下载：Electron 不带词典，Session 构造时就按系统语言去 Chromium CDN 取 .bdic，
 * 这条下载不受 webPreferences.spellcheck 与 setSpellCheckerEnabled 控制（Electron 45 源码行为）。
 * 把下载基址指到用户数据目录下的本地路径（API 要求尾斜杠，最终 URL = 基址 + 小写文件名），
 * 请求不离开本机。基址是全局静态值，必须在词典加载任务执行前设置，故挂在 session-created。
 */
const hardenedSessions = new WeakSet<object>();
const hardenedWebContents = new WeakSet<object>();

/**
 * 构造主进程响应头 CSP（U-204）：与渲染层 <meta> CSP 互为双保险，并补充 <meta> 无法生效的 frame-ancestors 'none'。
 * 仅在非打包态且存在合法回环 dev server 时保留本地研发 connect-src，生产打包态始终收紧为 connect-src 'self'。
 */
export function buildResponseHeaderCsp(allowDevLoopback: boolean): string {
  const connectSrc = allowDevLoopback
    ? "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:* http://127.0.0.1:* http://localhost:* http://[::1]:*"
    : "connect-src 'self'";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: avw-media:",
    "media-src 'self' avw-media: blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    connectSrc,
  ].join("; ");
}

/**
 * 最小权限收口（U-054）与文档响应头 CSP 加固（U-204）：仅允许安全剪贴板写入（clipboard-sanitized-write），
 * 默认拒绝摄像头、麦克风、定位、通知、录屏、剪贴板读取及 USB/串口/蓝牙等设备权限；
 * 若 Session 暴露 webRequest.onHeadersReceived，则为 mainFrame/subFrame 文档响应注入含 frame-ancestors 'none' 的 CSP 响应头。
 */
export function hardenSessionPermissions(
  ses: Partial<Session> | null | undefined,
  onDenied?: (event: string, details: Record<string, unknown>) => void,
  options?: { allowDevLoopback?: boolean },
): void {
  if (!ses || typeof ses !== "object" || hardenedSessions.has(ses)) return;
  hardenedSessions.add(ses);
  try {
    if (typeof ses.setPermissionRequestHandler === "function") {
      ses.setPermissionRequestHandler((_webContents, permission, callback) => {
        const allowed = ALLOWED_SESSION_PERMISSIONS.has(permission);
        if (!allowed) {
          onDenied?.("permission-request-denied", { permission });
        }
        callback(allowed);
      });
    }
    if (typeof ses.setPermissionCheckHandler === "function") {
      ses.setPermissionCheckHandler((_webContents, permission) => {
        return ALLOWED_SESSION_PERMISSIONS.has(permission);
      });
    }
    if (typeof ses.setDevicePermissionHandler === "function") {
      ses.setDevicePermissionHandler((details) => {
        onDenied?.("device-permission-denied", {
          deviceType: typeof details?.deviceType === "string" ? details.deviceType : "unknown",
        });
        return false;
      });
    }
    const webRequest = ses.webRequest;
    if (webRequest && typeof webRequest.onHeadersReceived === "function") {
      const allowDevLoopback =
        options?.allowDevLoopback
        ?? (!isAppPackaged() && resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, isAppPackaged()) !== null);
      const headerCsp = buildResponseHeaderCsp(allowDevLoopback);
      webRequest.onHeadersReceived((details, callback) => {
        const resourceType = details?.resourceType;
        if (resourceType !== "mainFrame" && resourceType !== "subFrame") {
          callback(details?.responseHeaders ? { responseHeaders: details.responseHeaders } : {});
          return;
        }
        const nextHeaders: Record<string, string | string[]> = {};
        if (details.responseHeaders && typeof details.responseHeaders === "object") {
          for (const [key, value] of Object.entries(details.responseHeaders)) {
            if (key.toLowerCase() === "content-security-policy") continue;
            nextHeaders[key] = value;
          }
        }
        nextHeaders["Content-Security-Policy"] = [headerCsp];
        callback({ responseHeaders: nextHeaders });
      });
    }
  } catch (error: unknown) {
    onDenied?.("session-permission-hardening-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface HardenableWebContents {
  setWindowOpenHandler?: (handler: (details: { url: string }) => { action: "deny" }) => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

/**
 * 全局 WebContents 兜底护栏（U-054）：
 * - 统一拦截 will-attach-webview；
 * - 默认拒绝新窗打开（主窗口后续在 createWindow 中按需覆写 avw-material://）；
 * - 拦截任何目标不在应用白名单入口内的 will-navigate / will-frame-navigate / will-redirect。
 */
export function hardenWebContents(
  contents: HardenableWebContents | null | undefined,
  getAllowedEntryUrls: () => readonly string[],
  onBlocked?: (event: string, details: Record<string, unknown>) => void,
): void {
  if (!contents || typeof contents !== "object" || hardenedWebContents.has(contents)) return;
  hardenedWebContents.add(contents);
  contents.on?.("will-attach-webview", (event: unknown) => {
    const ev = event as { preventDefault?: () => void } | undefined;
    ev?.preventDefault?.();
    onBlocked?.("webview-attach-blocked", {});
  });
  contents.setWindowOpenHandler?.(({ url }) => {
    onBlocked?.("window-open-blocked", { url: sanitizeUrlForLog(typeof url === "string" ? url : "") });
    return { action: "deny" };
  });
  const blockDisallowed = (event: unknown, targetUrl: string, kind: string): void => {
    const allowed = getAllowedEntryUrls();
    if (allowed.length === 0 || !isAllowedAppNavigation(targetUrl, allowed)) {
      const ev = event as { preventDefault?: () => void } | undefined;
      ev?.preventDefault?.();
      onBlocked?.("navigation-blocked", { kind, url: sanitizeUrlForLog(targetUrl) });
    }
  };
  contents.on?.("will-navigate", (details: unknown, argUrl: unknown) => {
    const ev = details as { url?: string; preventDefault?: () => void } | undefined;
    const targetUrl = typeof argUrl === "string" && argUrl.length > 0 ? argUrl : ev?.url ?? "";
    blockDisallowed(ev, targetUrl, "will-navigate");
  });
  contents.on?.("will-frame-navigate", (details: unknown) => {
    const ev = details as { url?: string; preventDefault?: () => void } | undefined;
    blockDisallowed(ev, ev?.url ?? "", "will-frame-navigate");
  });
  contents.on?.("will-redirect", (details: unknown, argUrl: unknown) => {
    const ev = details as { url?: string; preventDefault?: () => void } | undefined;
    const targetUrl = typeof argUrl === "string" && argUrl.length > 0 ? argUrl : ev?.url ?? "";
    blockDisallowed(ev, targetUrl, "will-redirect");
  });
}

function disableSpellcheckNetwork(ses: Session): void {
  try {
    ses.setSpellCheckerEnabled(false);
    ses.setSpellCheckerDictionaryDownloadURL(
      `${pathToFileURL(path.join(app.getPath("userData"), "spellcheck-disabled")).href}/`,
    );
  } catch (error: unknown) {
    runtimeLog.write("warn", "spellcheck-offline-unavailable", error);
  }
}
app.on("session-created", (ses) => {
  disableSpellcheckNetwork(ses);
  hardenSessionPermissions(ses, (event, details) => runtimeLog.write("warn", event, details));
});
app.on("web-contents-created", (_event, contents) => {
  hardenWebContents(
    contents as unknown as HardenableWebContents,
    () => allowedAppEntryUrls,
    (event, details) => runtimeLog.write("warn", event, details),
  );
});

let handlingFatal = false;
let openedProjectRoot: string | null = null;
let projectMediaAbortController = new AbortController();

function setOpenedProjectRoot(nextRoot: string | null): boolean {
  if (openedProjectRoot === nextRoot) return false;
  openedProjectRoot = nextRoot;
  const previousAbort = projectMediaAbortController;
  projectMediaAbortController = new AbortController();
  previousAbort.abort();
  return true;
}

async function handleIncident(kind: IncidentKind, error: unknown, recoverable: boolean): Promise<void> {
  if (!recoverable && handlingFatal) return;
  if (!recoverable) {
    handlingFatal = true;
    setOpenedProjectRoot(null);
    // U-142: 致命异常先释放项目锁与关闭本地服务/代理，再弹错误提示，避免 8 秒强退计时器打断锁释放。
    const cleanupExitTimer = setTimeout(() => app.exit?.(1), 8000);
    cleanupExitTimer.unref?.();
    await Promise.allSettled([
      recordRuntimeIncident(runtimeLog, kind, error, false, getMainStrings().runtimeIncidentRecordedMessage),
      shutdownShellResources(),
    ]);
    clearTimeout(cleanupExitTimer);
    if (!SMOKE) {
      const s = getMainStrings();
      try { await dialog.showMessageBox({ type: "error", title: s.incidentTitle, message: s.incidentFatalMessage, detail: s.incidentDetail, buttons: [s.acknowledgeButton] }); } catch {}
    }
    app.exit?.(1);
    return;
  }
  await recordRuntimeIncident(runtimeLog, kind, error, true, getMainStrings().runtimeIncidentRecordedMessage);
  if (!SMOKE) {
    const s = getMainStrings();
    try { await dialog.showMessageBox({ type: "error", title: s.incidentTitle, message: s.incidentRecoverableMessage, detail: s.incidentDetail, buttons: [s.acknowledgeButton] }); } catch {}
  }
}
process.on("uncaughtException", (error) => { void handleIncident("main-exception", error, false); });
process.on("unhandledRejection", (error) => { void handleIncident("unhandled-rejection", error, true); });

let bridge: ShellBridge | null = null;
let serviceChild: ServiceChildHandle | null = null;
let safeStorageProxy: SafeStorageProxyHandle | null = null;
let mainWindow: BrowserWindow | null = null;
let allowedAppEntryUrls: string[] = [];

function assertTrustedIpcSender(event: Electron.IpcMainInvokeEvent | undefined): void {
  const win = mainWindow;
  if (!win || win.isDestroyed?.()) {
    throw new Error("未受信任的 IPC 调用：主窗口不存在。");
  }
  const sender = event?.sender;
  const senderFrame = event?.senderFrame;
  if (!sender || sender !== win.webContents) {
    runtimeLog.write("warn", "ipc-sender-rejected", { reason: "unexpected-webcontents" });
    throw new Error("未受信任的 IPC 调用来源。");
  }
  if (!senderFrame || senderFrame !== win.webContents.mainFrame) {
    runtimeLog.write("warn", "ipc-sender-rejected", { reason: "non-main-frame" });
    throw new Error("拒绝来自子框架的 IPC 调用。");
  }
  if (allowedAppEntryUrls.length === 0 || !isAllowedAppNavigation(senderFrame.url, allowedAppEntryUrls)) {
    runtimeLog.write("warn", "ipc-sender-rejected", {
      reason: "disallowed-url",
      url: sanitizeUrlForLog(senderFrame.url ?? ""),
    });
    throw new Error("未受信任的页面地址发起 IPC 调用，已拦截。");
  }
}

type StoredThemeMode = WindowTheme;

const WINDOW_THEME_OVERLAY: Record<ResolvedWindowTheme, { color: string; symbolColor: string; height: number }> = {
  dark: { color: "#040507", symbolColor: "#f2f4f8", height: 38 },
  light: { color: "#d0d7e3", symbolColor: "#111318", height: 38 },
};

let currentThemeMode: WindowTheme = "dark";
let currentWindowTheme: ResolvedWindowTheme = "dark";
let currentLocaleMode: LocaleMode = "system";

function readElectronPreferredLanguages(): string[] {
  const langs: string[] = [];
  try {
    const preferred = (app as { getPreferredSystemLanguages?: () => string[] }).getPreferredSystemLanguages?.();
    if (Array.isArray(preferred)) {
      for (const item of preferred) {
        if (typeof item === "string" && item.trim().length > 0) langs.push(item);
      }
    }
  } catch {
    // fallback below
  }
  try {
    const primary = (app as { getLocale?: () => string }).getLocale?.();
    if (typeof primary === "string" && primary.trim().length > 0 && !langs.includes(primary)) {
      langs.push(primary);
    }
  } catch {
    // ignore
  }
  return langs.length > 0 ? langs : ["en"];
}

function getMainStrings(): MainProcessStrings {
  return getMainProcessStrings(currentLocaleMode, readElectronPreferredLanguages());
}

function syncApplicationMenu(): void {
  if (process.platform !== "darwin") return;
  if (typeof Menu?.buildFromTemplate !== "function" || typeof Menu?.setApplicationMenu !== "function") return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(buildMacAppMenuTemplate(getMainStrings()) as MenuItemConstructorOptions[]),
  );
}

function readPersistedLocaleMode(settingsDirectory: string): LocaleMode {
  try {
    const settingsFile = path.join(settingsDirectory, "settings.json");
    if (!existsSync(settingsFile)) return "system";
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { localeMode?: unknown } | null;
    return parseStoredLocaleMode(parsed?.localeMode);
  } catch {
    return "system";
  }
}

function readPersistedThemeMode(settingsDirectory: string): StoredThemeMode {
  try {
    const settingsFile = path.join(settingsDirectory, "settings.json");
    if (!existsSync(settingsFile)) return "dark";
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { themeMode?: unknown } | null;
    const mode = parsed?.themeMode;
    return mode === "light" || mode === "dark" || mode === "system" ? mode : "dark";
  } catch {
    return "dark";
  }
}

function resolveExistingDirectoryPath(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function readPersistedDefaultWorkspaceDir(settingsDirectory: string): string | undefined {
  try {
    const settingsFile = path.join(settingsDirectory, "settings.json");
    if (!existsSync(settingsFile)) return undefined;
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { defaultWorkspaceDir?: unknown } | null;
    return resolveExistingDirectoryPath(parsed?.defaultWorkspaceDir);
  } catch {
    return undefined;
  }
}

async function clearRendererSessionCaches(): Promise<void> {
  const allWindows = typeof BrowserWindow.getAllWindows === "function" ? BrowserWindow.getAllWindows() : [];
  const targets = mainWindow && !allWindows.includes(mainWindow) ? [...allWindows, mainWindow] : allWindows;
  const seenSessions = new Set<unknown>();
  const tasks: Array<Promise<void>> = [];
  for (const win of targets) {
    if (!win || win.isDestroyed?.()) continue;
    const contents = win.webContents as
      | {
          session?: { clearCache?: () => Promise<void> };
          send?: (channel: string, ...args: unknown[]) => void;
        }
      | undefined;
    // D1-02: 通知各窗口预加载层调用 webFrame.clearCache() 清理 Blink MemoryCache（纵深加固）。
    try {
      contents?.send?.(IPC.clearRendererCache);
    } catch (error: unknown) {
      runtimeLog.write("warn", "renderer-clear-cache-ipc-failed", error);
    }
    const ses = contents?.session;
    if (!ses || typeof ses.clearCache !== "function" || seenSessions.has(ses)) continue;
    seenSessions.add(ses);
    const clearCache = ses.clearCache.bind(ses);
    tasks.push(
      Promise.resolve()
        .then(() => clearCache())
        .catch((error: unknown) => {
          runtimeLog.write("warn", "session-clear-cache-failed", error);
        }),
    );
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

function resolveEffectiveWindowTheme(mode: StoredThemeMode): ResolvedWindowTheme {
  if (mode === "light") return "light";
  if (mode === "dark") return "dark";
  return nativeTheme?.shouldUseDarkColors === false ? "light" : "dark";
}

function applyWindowTheme(mode: WindowTheme): void {
  currentThemeMode = mode;
  if (nativeTheme && typeof nativeTheme === "object") {
    nativeTheme.themeSource = mode;
  }
  const effective = resolveEffectiveWindowTheme(mode);
  currentWindowTheme = effective;
  const overlay = WINDOW_THEME_OVERLAY[effective];
  const allWindows = typeof BrowserWindow.getAllWindows === "function" ? BrowserWindow.getAllWindows() : [];
  const targets = mainWindow && !allWindows.includes(mainWindow) ? [...allWindows, mainWindow] : allWindows;
  for (const win of targets) {
    if (!win || win.isDestroyed?.()) continue;
    win.setTitleBarOverlay?.(overlay);
    win.setBackgroundColor?.(overlay.color);
  }
}


function resolveAppIconPath(): string | undefined {
  const candidates: string[] = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath.length > 0) {
    candidates.push(path.join(process.resourcesPath, "icon.png"));
  }
  candidates.push(path.join(app.getAppPath(), "build", "icon.png"));
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(path.join(dir, "build", "icon.png"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function createWindow(initialTheme: ResolvedWindowTheme = currentWindowTheme): BrowserWindow {
  const page = resolveWindowPage();
  const overlay = WINDOW_THEME_OVERLAY[initialTheme];
  const appIcon = resolveAppIconPath();
  // 开发模式：仅非打包态且校验通过的本机回环 dev server；生产与构建后始终加载打包静态页。
  const devUrl = resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, isAppPackaged());
  const pageAsset = resolvePageAsset(page);
  const devEntryUrl = devUrl ? `${devUrl}/${pageAsset.page === "ui" ? "ui" : "renderer"}/index.html` : null;
  const allowedEntryUrls = devUrl
    ? [
        `${devUrl}/ui/index.html`,
        `${devUrl}/renderer/index.html`,
        `${devUrl}/ui/index.html`.replace("//localhost:", "//[::1]:"),
        `${devUrl}/renderer/index.html`.replace("//localhost:", "//[::1]:"),
      ]
    : [
        pathToFileURL(resolveOutAsset(UI_INDEX)).href,
        pathToFileURL(resolveOutAsset(DEBUG_INDEX)).href,
      ];
  allowedAppEntryUrls = allowedEntryUrls;

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 780,
    minHeight: 560,
    title: page === "ui" ? "CraneFilm" : "CraneFilm Debug (E0)",
    ...(appIcon ? { icon: appIcon } : {}),
    backgroundColor: overlay.color,
    // 隐藏系统默认标题栏，右上角保留原生窗口控制按钮；
    // 应用框架自带顶栏（-webkit-app-region: drag）承担拖动与标题显示。
    titleBarStyle: "hidden",
    // 与应用自绘顶栏 --wb-gutter 同色，避免右上原生控制区出现色差；高度与 38px 顶栏一致。
    titleBarOverlay: { ...overlay },
    webPreferences: {
      // C-21: CommonJS 预加载（out/preload/preload.cjs）+ 开启沙箱与上下文隔离。
      preload: PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 内置拼写检查默认开启；本产品为中文界面且无随包词典（离线拼写本不可用），直接关渲染层。
      spellcheck: false,
    },
  });
  mainWindow = win;
  hardenSessionPermissions(
    (win.webContents as { session?: Partial<Session> } | undefined)?.session,
    (event, details) => runtimeLog.write("warn", event, details),
  );
  hardenWebContents(
    win.webContents as unknown as HardenableWebContents,
    () => allowedAppEntryUrls,
    (event, details) => runtimeLog.write("warn", event, details),
  );
  // 去掉 Electron 默认应用菜单栏（File / Edit / View / …），导航由应用内左侧栏承担。
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    const kind = materialKind(url);
    if (kind && openedProjectRoot) {
      const projectRoot = openedProjectRoot;
      void prepareHumanMaterial(projectRoot, kind).then(async ({ target, receipts }) => {
        if (openedProjectRoot !== projectRoot) return;
        if (win.isDestroyed()) return;
        if (!target) {
          runtimeLog.write("warn", "material-projection-unavailable", { kind, receipts });
          const s = getMainStrings();
          await dialog.showMessageBox(win, { message: s.materialNotReadyMessage, detail: s.materialNotReadyDetail, buttons: [s.acknowledgeButton] });
          return;
        }
        const error = await shell.openPath(target);
        if (error) throw new Error(error);
      }).catch((error: unknown) => {
        runtimeLog.write("warn", "material-open-failed", error);
        const s = getMainStrings();
        if (!win.isDestroyed()) dialog.showErrorBox(s.materialOpenFailedTitle, s.materialOpenFailedDetail);
      });
    }
    return { action: "deny" };
  });
  win.webContents.on("render-process-gone", (_event, details) => { void handleIncident("renderer-gone", { reason: details.reason, exitCode: details.exitCode }, true); });
  win.webContents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (code !== -3 && isMainFrame && !devUrl) void handleIncident("renderer-load", { code }, true);
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  // 调试便利：渲染层控制台（含报错）转发到主进程 stdout（仅警告及以上）。
  win.webContents.on("console-message", (event) => {
    const { level, message, sourceId, lineNumber } = event as {
      level: string;
      message: string;
      sourceId: string;
      lineNumber: number;
    };
    if (level !== "info") {
      runtimeLog.write("warn", "renderer-console", { level, message, sourceId, lineNumber });
    }
  });

  win.webContents.on("did-finish-load", () => {
    console.log(
      `[cranefilm-desktop] 渲染层已加载（${devEntryUrl ? "dev" : "file"} 模式，页面：${pageAsset.page === "ui" ? "正式界面" : "调试页"}）`,
    );
  });
  if (devEntryUrl) {
    loadRendererWithRetry(win, devEntryUrl);
  } else {
    void win.loadFile(resolveOutAsset(pageAsset.relative)).catch((error: unknown) => { runtimeLog.write("error", "renderer-load-rejected", error); });
  }
  return win;
}

/**
 * 开发模式加载渲染层，失败自动换址重试：
 * electron-vite 的 dev server 可能先于窗口就绪或只绑定单栈（实测本机只听 [::1]，
 * 而 Chromium 把 localhost 解析为 127.0.0.1，首载报 ERR_CONNECTION_REFUSED）。
 * 候选顺序：原址（覆盖启动竞态）→ IPv6 [::1] 变体；有限次重试后放弃并打印。
 */
function loadRendererWithRetry(win: BrowserWindow, devUrl: string): void {
  const candidates = [devUrl, devUrl.replace("//localhost:", "//[::1]:")];
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
  const tryLoad = (): void => {
    if (win.isDestroyed()) return;
    void win.loadURL(candidates[attempt % candidates.length] as string).catch(() => undefined);
  };
  win.on("closed", clearRetryTimer);
  win.webContents.on("did-fail-load", (_event, errorCode, _desc, _validatedURL, isMainFrame) => {
    // -3 = ABORTED（重载/竞态取消），不当作失败。
    if (errorCode === -3 || !isMainFrame || win.isDestroyed()) return;
    if (attempt >= 6) {
      clearRetryTimer();
      void handleIncident("renderer-load", { errorCode }, true);
      return;
    }
    attempt += 1;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      tryLoad();
    }, 800);
  });
  tryLoad();
}

function resolveAppSettingsDirectory(): string {
  if (!SMOKE) {
    const override = process.env[SETTINGS_DIR_ENV_VAR]?.trim();
    if (override !== undefined && override.length > 0) {
      return path.resolve(override);
    }
  }
  return path.join(app.getPath("userData"), "settings");
}

function sameProject(a: string, b: string): boolean {
  const norm = (value: string) => {
    let canonical: string;
    try {
      canonical = realpathSync(value);
    } catch {
      canonical = path.resolve(value);
    }
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  return norm(a) === norm(b);
}

function forwardProjectFilesChanged(event: ProjectFilesChangedEvent): void {
  const allWindows = typeof BrowserWindow.getAllWindows === "function" ? BrowserWindow.getAllWindows() : [];
  const targets = mainWindow && !allWindows.includes(mainWindow) ? [...allWindows, mainWindow] : allWindows;
  for (const win of targets) {
    if (!win || win.isDestroyed?.()) continue;
    const contents = win.webContents as
      | {
          isDestroyed?: () => boolean;
          send?: (channel: string, ...args: unknown[]) => void;
        }
      | undefined;
    if (!contents || contents.isDestroyed?.()) continue;
    try {
      contents.send?.(IPC.projectFilesChanged, event);
    } catch (error: unknown) {
      runtimeLog.write("warn", "project-files-changed-ipc-failed", error);
    }
  }
}

function notifyRendererServiceRestarted(_port?: number): void {
  setOpenedProjectRoot(null);
  void clearRendererSessionCaches().finally(() => {
    if (SMOKE) return;
    const allWindows = typeof BrowserWindow.getAllWindows === "function" ? BrowserWindow.getAllWindows() : [];
    const targets = mainWindow && !allWindows.includes(mainWindow) ? [...allWindows, mainWindow] : allWindows;
    for (const win of targets) {
      if (!win || win.isDestroyed?.()) continue;
      const contents = win.webContents as { reload?: () => void } | undefined;
      if (typeof contents?.reload === "function") {
        contents.reload();
      }
    }
  });
}

async function isNonSymlinkDirectoryIfExists(targetDir: string): Promise<boolean> {
  try {
    const info = await lstat(targetDir);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
  }
}

async function prepareSafeDiagnosticsDir(settingsDirectory: string): Promise<string | null> {
  const resolvedSettings = path.resolve(settingsDirectory);
  const diagnosticsDir = path.resolve(resolveDiagnosticsDirectory(resolvedSettings));
  const rel = path.relative(resolvedSettings, diagnosticsDir);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  if (!(await isNonSymlinkDirectoryIfExists(resolvedSettings))) {
    return null;
  }
  let cursor = resolvedSettings;
  for (const segment of rel.split(path.sep).filter((part) => part.length > 0)) {
    cursor = path.join(cursor, segment);
    if (!(await isNonSymlinkDirectoryIfExists(cursor))) {
      return null;
    }
  }
  await mkdir(diagnosticsDir, { recursive: true });
  const settingsInfo = await lstat(resolvedSettings);
  if (!settingsInfo.isDirectory() || settingsInfo.isSymbolicLink()) return null;
  const diagInfo = await lstat(diagnosticsDir);
  if (!diagInfo.isDirectory() || diagInfo.isSymbolicLink()) return null;
  const realSettings = await realpath(resolvedSettings);
  const realDiag = await realpath(diagnosticsDir);
  const realRel = path.relative(realSettings, realDiag);
  if (realRel === "" || realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    return null;
  }
  return diagnosticsDir;
}

async function resolveSafeProjectDirectoryForReveal(targetPath: string): Promise<string | null> {
  try {
    const resolved = path.resolve(targetPath);
    const directInfo = await lstat(resolved);
    if (directInfo.isDirectory() && !directInfo.isSymbolicLink()) {
      return resolved;
    }
    const followed = await stat(resolved);
    if (!followed.isDirectory()) return null;
    const canonical = await realpath(resolved);
    const canonicalInfo = await lstat(canonical);
    if (!canonicalInfo.isDirectory() || canonicalInfo.isSymbolicLink()) return null;
    return canonical;
  } catch {
    return null;
  }
}

const WHITESPACE_OR_CONTROL_PATTERN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;

export function validateStrictExternalHttpsUrl(
  rawUrl: unknown,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "non-string-url" };
  }
  if (rawUrl !== rawUrl.trim() || WHITESPACE_OR_CONTROL_PATTERN.test(rawUrl)) {
    return { ok: false, reason: "whitespace-or-control-characters" };
  }
  const checked = validateExternalUrl(rawUrl);
  if (!checked.ok) {
    return checked;
  }
  let parsed: URL;
  try {
    parsed = new URL(checked.url);
  } catch {
    return { ok: false, reason: "malformed-url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https-required" };
  }
  const labels = parsed.hostname.toLowerCase().split(".");
  if (labels.some((label) => label.startsWith("xn--"))) {
    return { ok: false, reason: "punycode-idn-blocked" };
  }
  return { ok: true, url: parsed.href };
}

export async function openExternalSafely(rawUrl: unknown): Promise<boolean> {
  const checked = validateStrictExternalHttpsUrl(rawUrl);
  if (!checked.ok) {
    runtimeLog.write("warn", "external-url-blocked", {
      reason: checked.reason,
      url: typeof rawUrl === "string" ? sanitizeUrlForLog(rawUrl) : "[non-string]",
    });
    return false;
  }
  try {
    await shell.openExternal(checked.url);
    return true;
  } catch (error: unknown) {
    runtimeLog.write("warn", "open-external-url-failed", error);
    return false;
  }
}

function registerIpc(settingsDirectory: string): void {
  ipcMain.handle(IPC.getStatus, async (event) => {
    assertTrustedIpcSender(event);
    if (!bridge) throw new Error(getMainStrings().serviceNotStartedTitle);
    return bridge.getStatus();
  });
  let projectRequestSequence = 0;
  let lastOpenedProjectRequest = 0;
  // 渲染层不直连 HTTP：API 请求经此代理，由桥接层附加 Bearer 启动令牌（令牌值不出主进程）。
  ipcMain.handle(IPC.apiRequest, async (event, method: unknown, path: unknown, body: unknown): Promise<ApiRequestResult> => {
    assertTrustedIpcSender(event);
    if (!bridge) {
      return { status: 0, body: { ok: false, error: { code: "service-unreachable", message: getMainStrings().serviceNotStartedTitle } } };
    }
    const projectEndpoint = projectSwitchEndpoint(path);
    const requestId = projectEndpoint !== null && method === "POST" ? ++projectRequestSequence : null;
    const observedProjectSeq = lastOpenedProjectRequest;
    const startedAt = projectEndpoint !== null ? performance.now() : null;
    const result = await bridge.apiRequest(method as never, path as string, body, requestId ?? undefined);
    if (startedAt !== null) {
      runtimeLog.write("info", "api-project-duration", { path: projectEndpoint, durationMs: Math.round(performance.now() - startedAt), status: result.status });
    }
    // 只有成功的项目切换更新资源管理器目标。刷新和失败不会改变当前项目。
    const payload = result.body as { ok?: boolean; data?: { projectRoot?: unknown; localeMode?: unknown }; error?: { code?: unknown } } | null;
    if (
      payload?.ok === true
      && typeof path === "string"
      && (path === "/api/settings" || path.startsWith("/api/settings?"))
      && (method === "GET" || method === "PUT")
      && payload.data?.localeMode !== undefined
    ) {
      currentLocaleMode = parseStoredLocaleMode(payload.data.localeMode);
      syncApplicationMenu();
    }
    const previousProjectRoot = openedProjectRoot;
    let switchedProjectRoot = false;
    // D3-05: 仅当请求发出至今没有更新的项目切换成功（序号未变）时，not-open 才允许清空 openedProjectRoot，
    // 彻底杜绝乱序旧请求抹零新打开项目导致 avw-media:// 全线 403。
    if (
      payload?.ok === false
      && payload.error?.code === "not-open"
      && observedProjectSeq === lastOpenedProjectRequest
    ) {
      setOpenedProjectRoot(null);
      if (previousProjectRoot !== null) {
        switchedProjectRoot = true;
      }
    }
    if (requestId !== null && requestId > lastOpenedProjectRequest) {
      if (payload?.ok === true && typeof payload.data?.projectRoot === "string") {
        setOpenedProjectRoot(payload.data.projectRoot);
        lastOpenedProjectRequest = requestId;
        switchedProjectRoot = true;
      }
    }
    if (switchedProjectRoot) {
      await clearRendererSessionCaches();
    }
    return result;
  });
  // 原生文件夹选择对话框（操作系统目录选择窗）；取消或未选返回 null，路径校验交给服务端点。
  ipcMain.handle(IPC.selectDirectory, async (event, rawOptions?: unknown): Promise<string | null> => {
    assertTrustedIpcSender(event);
    const rawWin = mainWindow ?? BrowserWindow.getAllWindows()[0] ?? undefined;
    const win = rawWin && !rawWin.isDestroyed?.() ? rawWin : undefined;
    const explicitDefaultPath =
      typeof rawOptions === "object" && rawOptions !== null && !Array.isArray(rawOptions)
        ? resolveExistingDirectoryPath((rawOptions as { defaultPath?: unknown }).defaultPath)
        : undefined;
    const defaultPath = explicitDefaultPath ?? readPersistedDefaultWorkspaceDir(settingsDirectory);
    const s = getMainStrings();
    const dialogOptions = {
      title: s.selectProjectFolderTitle,
      buttonLabel: s.selectProjectFolderButton,
      properties: ["openDirectory" as const],
      ...(defaultPath ? { defaultPath } : {}),
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });
  // C-20: 原生文件/图片选择对话框；主进程校验并过滤扩展名列表，取消返回 []。
  ipcMain.handle(IPC.selectFiles, async (event, rawOptions: unknown): Promise<string[]> => {
    assertTrustedIpcSender(event);
    const options = sanitizeSelectFilesOptions(rawOptions);
    const rawWin = mainWindow ?? BrowserWindow.getAllWindows()[0] ?? undefined;
    const win = rawWin && !rawWin.isDestroyed?.() ? rawWin : undefined;
    const properties: Array<"openFile" | "multiSelections"> = options.multiple
      ? ["openFile", "multiSelections"]
      : ["openFile"];
    const s = getMainStrings();
    const preferredLangs = readElectronPreferredLanguages();
    const localizedFilters = options.filters.map((filter) => ({
      ...filter,
      name: translateMainDynamicText(filter.name, currentLocaleMode, preferredLangs),
    }));
    const dialogOptions = {
      title: options.title
        ? translateMainDynamicText(options.title, currentLocaleMode, preferredLangs)
        : s.selectFilesDefaultTitle,
      properties,
      ...(localizedFilters.length > 0 ? { filters: localizedFilters } : {}),
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled) return [];
    return result.filePaths;
  });
  // C-24 & F-P1-43: 在系统浏览器打开外部网页链接（强制 https:、拒绝 xn-- 仿冒域与空白/控制字符）。
  ipcMain.handle(IPC.openExternalUrl, async (event, rawUrl: unknown): Promise<boolean> => {
    assertTrustedIpcSender(event);
    return openExternalSafely(rawUrl);
  });
  // 在资源管理器里打开当前项目文件夹或设置诊断目录：路径只取主进程自己记录的目标，渲染层不传路径。
  ipcMain.handle(IPC.revealProject, async (event, input: unknown): Promise<boolean> => {
    assertTrustedIpcSender(event);
    if (
      input !== undefined &&
      typeof input === "object" &&
      input !== null &&
      !Array.isArray(input) &&
      (input as { target?: unknown }).target === "diagnostics"
    ) {
      if (Object.keys(input).some((key) => key !== "target")) return false;
      try {
        const diagnosticsDir = await prepareSafeDiagnosticsDir(settingsDirectory);
        if (diagnosticsDir === null) {
          runtimeLog.write("warn", "reveal-diagnostics-blocked", { reason: "unsafe-or-symlink-directory" });
          return false;
        }
        const openError = await shell.openPath(diagnosticsDir);
        if (openError) {
          runtimeLog.write("warn", "reveal-diagnostics-failed", { error: openError });
          return false;
        }
        return true;
      } catch {
        return false;
      }
    }
    const root = openedProjectRoot;
    if (root === null) return false;
    const target = root;
    if (input !== undefined) {
      if (typeof input !== "object" || input === null || Array.isArray(input)
          || Object.keys(input).some((key) => key !== "target" && key !== "projectKey")) return false;
      const { target: kind, projectKey } = input as { target?: unknown; projectKey?: unknown };
      if (kind !== "project") return false;
      if (projectKey !== undefined && (typeof projectKey !== "string" || !sameProject(root, projectKey))) return false;
    }
    const safeProjectDir = await resolveSafeProjectDirectoryForReveal(target);
    if (safeProjectDir === null) {
      runtimeLog.write("warn", "reveal-project-blocked", { reason: "not-a-valid-directory" });
      return false;
    }
    if (openedProjectRoot !== root) return false;
    const error = await shell.openPath(safeProjectDir);
    if (error) {
      runtimeLog.write("warn", "reveal-project-failed", { error });
      return false;
    }
    return true;
  });
  // 运行时切换窗口主题模式（允许 "dark" | "light" | "system"，同步更新 nativeTheme.themeSource、标题栏控制区与底色）。
  ipcMain.handle(IPC.setWindowTheme, (event, rawTheme: unknown): void => {
    assertTrustedIpcSender(event);
    if (rawTheme !== "dark" && rawTheme !== "light" && rawTheme !== "system") {
      throw new Error(`Invalid window theme: ${String(rawTheme)}`);
    }
    applyWindowTheme(rawTheme);
  });
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  try {
    crashReporter?.start?.({ submitURL: "", uploadToServer: false });
  } catch (error: unknown) {
    runtimeLog.write("warn", "crash-reporter-start-failed", error);
  }
  runtimeLog.write("info", "app-start", { version: app.getVersion(), packaged: app.isPackaged });
  const devRendererOrigins = (() => {
    const devOrigin = resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, isAppPackaged());
    if (!devOrigin) return [];
    const origins = [devOrigin];
    if (devOrigin.includes("//localhost:")) {
      origins.push(devOrigin.replace("//localhost:", "//[::1]:"));
    }
    return origins;
  })();
  protocol.handle(
    "avw-media",
    createAvwMediaHandler({
      getProjectRoot: () => openedProjectRoot,
      getProjectAbortSignal: () => projectMediaAbortController.signal,
      allowedOrigins: devRendererOrigins,
      onBlocked: (reason, details) => runtimeLog.write("warn", "media-protocol-blocked", { reason, details }),
    }),
  );
  const serviceMode = resolveServiceMode(process.env);
  console.log(
    `[cranefilm-desktop] 服务方式：${serviceMode}` +
      (serviceMode === "乙-独立子进程"
        ? `（${SERVICE_MODE_ENV_VAR}=${SERVICE_MODE_VALUE_CHILD}）`
        : ""),
  );
  // 设置目录优先跟随 AVW_DESKTOP_APP_DATA_DIR，否则落在 userData/settings（应用级本机配置，绝不写创作项目目录）。
  // 密钥编解码只用系统安全存储（Windows 走 DPAPI）；本层不打印、不记录、不落盘任何密钥材料。
  const settingsDirectory = resolveAppSettingsDirectory();
  currentLocaleMode = readPersistedLocaleMode(settingsDirectory);
  syncApplicationMenu();
  const settingsSecretCodec = createSafeStorageSecretCodec(safeStorage);
  try {
    if (serviceMode === "乙-独立子进程") {
      // 方式乙：服务在独立子进程。启动令牌由主进程按既有规则解析（env 优先，否则内部随机生成），
      // 经 AVW_DESKTOP_TOKEN 注入子进程环境（子进程内 resolveStartupToken 同规则认领），
      // 主进程持同值供桥接层代理请求附加 Bearer；同时启动本机 safeStorage 代理供子进程代管加解密。
      const resolvedToken = resolveStartupToken(process.env);
      runtimeLog.addSecret(resolvedToken.token);
      registerRedactedSecret(resolvedToken.token);
      delete process.env[TOKEN_ENV_VAR];
      safeStorageProxy = await startSafeStorageProxy({ codec: settingsSecretCodec });
      runtimeLog.addSecret(safeStorageProxy.authToken);
      registerRedactedSecret(safeStorageProxy.authToken);
      registerForbiddenLocalPort(safeStorageProxy.port);
      const inheritedForbidden = (process.env[FORBIDDEN_LOCAL_PORTS_ENV_VAR] ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      const forbiddenPortsEnv = [...new Set([...inheritedForbidden, String(safeStorageProxy.port)])].join(",");
      let serviceChildStartedOnce = false;
      serviceChild = await startServiceChild({
        getAllowedTrashRoot: () => openedProjectRoot,
        onProjectEvent: forwardProjectFilesChanged,
        onDiagnostic: (event, details) => {
          runtimeLog.write("info", event, details);
          if (event === "service-ready") {
            if (serviceChildStartedOnce) {
              const restartedPort =
                typeof (details as { port?: unknown } | undefined)?.port === "number"
                  ? (details as { port: number }).port
                  : undefined;
              notifyRendererServiceRestarted(restartedPort);
            } else {
              serviceChildStartedOnce = true;
            }
          }
        },
        env: {
          [TOKEN_ENV_VAR]: resolvedToken.token,
          [SETTINGS_DIR_ENV_VAR]: settingsDirectory,
          AVW_DESKTOP_LOG_DIR: runtimeLog.directory,
          [SAFE_STORAGE_URL_ENV_VAR]: safeStorageProxy.baseUrl,
          [SAFE_STORAGE_TOKEN_ENV_VAR]: safeStorageProxy.authToken,
          [FORBIDDEN_LOCAL_PORTS_ENV_VAR]: forbiddenPortsEnv,
        },
        autoRestart: {
          maxAttempts: 3,
          backoffMs: DEFAULT_RESTART_BACKOFF_MS,
          steadyResetMs: DEFAULT_STEADY_RESET_MS,
        },
        onExit: (info) => {
          setOpenedProjectRoot(null);
          void clearRendererSessionCaches();
          void recordRuntimeIncident(runtimeLog, "service-exit", info, true, getMainStrings().runtimeIncidentRecordedMessage);
          if (!info.restartScheduled && !SMOKE) {
            const s = getMainStrings();
            void dialog.showMessageBox({ type: "warning", title: s.serviceStoppedTitle, message: s.serviceStoppedMessage, buttons: [s.acknowledgeButton] }).catch(() => undefined);
          }
          // 只记端口与退出码/信号，不涉令牌。
          console.error(
            `[cranefilm-desktop] 服务子进程退出：code=${info.code} signal=${info.signal ?? "-"}（存活 ${info.uptimeMs}ms）` +
              (info.restartScheduled ? "；已安排自动重启" : ""),
          );
        },
      });
      // 句柄包装：port/close 活取子进程当前值；tokenSource/getToken 报主进程解析结果（值的真实来源）。
      const child = serviceChild;
      bridge = await startShellBridge({
        serviceHandle: {
          get port() {
            return child.port;
          },
          get tokenSource() {
            return resolvedToken.source;
          },
          getToken: () => resolvedToken.token,
          close: () => child.close(),
        },
        serviceMode,
        logsDirectory: runtimeLog.directory,
        onDiagnostic: (event, details) => runtimeLog.write("warn", event, details),
      });
    } else {
      // 方式甲：设置运行时由桥接层按同一目录建在本进程，密钥走系统安全存储（完整可用）；
      // 读取启动令牌进内存后立即从 process.env 删除，避免透传给衍生外部子进程。
      const rawModeAToken = process.env[TOKEN_ENV_VAR];
      const modeAEnv: NodeJS.ProcessEnv = { ...process.env };
      delete process.env[TOKEN_ENV_VAR];
      if (typeof rawModeAToken === "string" && rawModeAToken.length > 0) {
        runtimeLog.addSecret(rawModeAToken);
        registerRedactedSecret(rawModeAToken);
        modeAEnv[TOKEN_ENV_VAR] = rawModeAToken;
      }
      try {
        bridge = await startShellBridge({
          announce: true,
          env: modeAEnv,
          serviceMode,
          settings: { directory: settingsDirectory, secretCodec: settingsSecretCodec },
          logsDirectory: runtimeLog.directory,
          trashItem: (absPath) => shell.trashItem(absPath),
          onProjectEvent: forwardProjectFilesChanged,
          onDiagnostic: (event, details) => runtimeLog.write("warn", event, details),
        });
      } finally {
        delete modeAEnv[TOKEN_ENV_VAR];
      }
    }
  } catch (error) {
    await recordRuntimeIncident(runtimeLog, "service-start", error, false, getMainStrings().runtimeIncidentRecordedMessage);
    if (!SMOKE) {
      const s = getMainStrings();
      dialog.showErrorBox(s.serviceNotStartedTitle, s.serviceNotStartedDetail);
    }
    await shutdownShellResources();
    app.quit();
    return;
  }
  registerIpc(settingsDirectory);
  const initialThemeMode = readPersistedThemeMode(settingsDirectory);
  if (nativeTheme && typeof nativeTheme === "object") {
    nativeTheme.themeSource = initialThemeMode;
  }
  currentThemeMode = initialThemeMode;
  const initialWindowTheme = resolveEffectiveWindowTheme(initialThemeMode);
  currentWindowTheme = initialWindowTheme;
  const win = createWindow(initialWindowTheme);
  (nativeTheme as { on?: (event: string, listener: () => void) => void } | undefined)?.on?.("updated", () => {
    if (currentThemeMode === "system") {
      applyWindowTheme("system");
    }
  });
  runtimeLog.write("info", "service-and-window-ready", { serviceMode });
  if (!SMOKE) {
    const previousIncident = await readRuntimeIncident(runtimeLog.directory);
    if (previousIncident && !win.isDestroyed()) {
      const s = getMainStrings();
      void dialog.showMessageBox(win, { type: "warning", title: s.previousIncidentTitle, message: s.previousIncidentMessage, buttons: [s.previousIncidentContinueButton] })
        .then(() => clearRuntimeIncident(runtimeLog.directory, previousIncident))
        .catch(() => undefined);
    }
  }

  if (SMOKE) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("smoke-renderer-timeout")), 20000);
      win.webContents.once("did-finish-load", () => { clearTimeout(timer); resolve(); });
      win.webContents.once("did-fail-load", () => { clearTimeout(timer); reject(new Error("smoke-renderer-load")); });
    });
    const fault = process.env.AVW_DESKTOP_SMOKE_FAULT;
    if (fault === "main-exception") { setTimeout(() => { throw new Error("controlled-smoke-fault"); }, 0); return; }
    if (fault === "unhandled-rejection") void Promise.reject(new Error("controlled-smoke-rejection"));
    if (fault === "renderer-gone") win.webContents.forcefullyCrashRenderer();
    if (fault === "renderer-load") await win.loadFile(path.join(app.getPath("temp"), "avw-smoke-nonexistent", "index.html")).catch(() => undefined);
    if (fault === "service-exit" && serviceChild?.child) {
      const priorPid = serviceChild.child.pid;
      serviceChild.child.kill();
      const deadline = Date.now() + 12000;
      await new Promise<void>((resolve, reject) => {
        const timer = setInterval(() => {
          if (serviceChild?.running && serviceChild.child?.pid !== priorPid) { clearInterval(timer); resolve(); }
          else if (Date.now() > deadline) { clearInterval(timer); reject(new Error("smoke-service-restart-timeout")); }
        }, 100);
      });
    }
    await runtimeLog.flush();
    // 冒烟：就绪标记只含端口（非敏感），供测试断言；随后自动退出。
    console.log(`[smoke] ready port=${bridge.port}`);
    setTimeout(() => app.quit(), 500);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  let resumeRecoveryInFlight: Promise<void> | null = null;
  powerMonitor?.on?.("resume", () => {
    const activeChild = serviceChild;
    if (!activeChild) {
      if (bridge) {
        void bridge
          .apiRequest("POST", "/api/system/resume")
          .then((res) => {
            runtimeLog.write("info", "power-resume-in-process-refreshed", { status: res.status });
          })
          .catch((error: unknown) => {
            runtimeLog.write("warn", "power-resume-in-process-refresh-failed", error);
          });
      }
      return;
    }
    // D3-13: 串行合并系统唤醒恢复探测，防止连续 resume 事件并发触发服务子进程重启竞态。
    if (resumeRecoveryInFlight !== null) return;
    resumeRecoveryInFlight = probeAndRecoverAfterResume({
      port: () => activeChild.port,
      restartService: () => activeChild.restart(),
      onLog: (level, event, details) => runtimeLog.write(level, event, details),
    })
      .then((outcome) => {
        if (outcome.recovered) {
          setOpenedProjectRoot(null);
          void clearRendererSessionCaches();
        } else if (outcome.healthy && bridge) {
          void bridge.apiRequest("POST", "/api/system/resume").catch(() => undefined);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        resumeRecoveryInFlight = null;
      });
  });
}).catch((error: unknown) => handleIncident("main-exception", error, false));

const SHELL_SHUTDOWN_TIMEOUT_MS = 6_500;
let shellShutdownPromise: Promise<void> | null = null;
function shutdownShellResources(): Promise<void> {
  if (shellShutdownPromise !== null) return shellShutdownPromise;
  const activeBridge = bridge;
  bridge = null;
  const activeChild = serviceChild;
  serviceChild = null;
  const proxy = safeStorageProxy;
  safeStorageProxy = null;
  if (proxy) unregisterForbiddenLocalPort(proxy.port);
  const cleanupWork = Promise.allSettled([
    activeBridge?.close().catch((error: unknown) => runtimeLog.write("error", "service-close", error)),
    activeChild?.close().catch((error: unknown) => runtimeLog.write("error", "service-child-close", error)),
    proxy?.close().catch((error: unknown) => runtimeLog.write("error", "safe-storage-proxy-close", error)),
    runtimeLog.flush().catch(() => undefined),
  ]).then(() => undefined);
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const timeoutGuard = new Promise<void>((resolve) => {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      resolve();
    }, SHELL_SHUTDOWN_TIMEOUT_MS);
    timeoutTimer.unref?.();
  });
  shellShutdownPromise = Promise.race([cleanupWork, timeoutGuard]).finally(() => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  });
  return shellShutdownPromise;
}

let shutdownCompleted = false;
app.on("before-quit", (event) => {
  if (shutdownCompleted) return;
  event?.preventDefault?.();
  void shutdownShellResources().finally(() => {
    shutdownCompleted = true;
    app.quit?.();
  });
});

app.on("window-all-closed", () => {
  void shutdownShellResources().finally(() => {
    shutdownCompleted = true;
    app.quit?.();
  });
});
