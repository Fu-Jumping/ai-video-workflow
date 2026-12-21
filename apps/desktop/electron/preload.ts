// E0 壳 —— 预加载：contextBridge 最小暴露（CommonJS 打包，运行于 sandbox: true 渲染进程）。
// 九个受控能力：查状态、经主进程代理调服务 API（令牌由主进程附加）、
// 原生文件夹选择对话框、原生文件/图片选择对话框、读取拖拽文件受保护路径、
// 在资源管理器里打开项目文件夹、打开经确认的外部网页、同步窗口标题栏主题色、
// 订阅项目文件外部变更只读回调；
// 启动令牌不在暴露面内（令牌只留在主进程内存，渲染层经代理请求间接使用）。
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import {
  IPC,
  type ApiRequestMethod,
  type ApiRequestResult,
  type ProjectFilesChangedEvent,
  type RevealProjectTarget,
  type SelectFilesOptions,
  type WindowTheme,
} from "./ipc-contract.js";

const desktopApi = {
  /** 查询服务状态快照（端口、健康、令牌来源、模式概况；不含令牌值）。 */
  getStatus: (): Promise<unknown> => ipcRenderer.invoke(IPC.getStatus),
  /** 经主进程代理调用本地服务 API：method/path/body 透传，Authorization 由主进程附加。 */
  apiRequest: (method: ApiRequestMethod, path: string, body?: unknown): Promise<ApiRequestResult> =>
    ipcRenderer.invoke(IPC.apiRequest, method, path, body),
  /** 打开原生文件夹选择对话框（操作系统原样的目录选择窗），取消返回 null。 */
  selectDirectory: (): Promise<string | null> => ipcRenderer.invoke(IPC.selectDirectory),
  /** 打开原生文件/图片选择对话框，取消返回空数组。 */
  selectFiles: (options?: SelectFilesOptions): Promise<string[]> =>
    options === undefined ? ipcRenderer.invoke(IPC.selectFiles) : ipcRenderer.invoke(IPC.selectFiles, options),
  /** 读取拖拽文件在沙盒渲染层受保护的磁盘路径。 */
  getPathForFile: (file: File): string | null => {
    try {
      const resolved = webUtils.getPathForFile(file);
      return typeof resolved === "string" && resolved.length > 0 ? resolved : null;
    } catch {
      return null;
    }
  },
  /** 在系统资源管理器里打开当前项目文件夹；返回是否成功（没有已打开的项目时为 false）。 */
  revealProject: (target?: RevealProjectTarget): Promise<boolean> =>
    target === undefined ? ipcRenderer.invoke(IPC.revealProject) : ipcRenderer.invoke(IPC.revealProject, target),
  /** 在系统默认浏览器打开经过主进程校验的外部网页链接（仅 http/https，无内嵌凭据）。 */
  openExternalUrl: (url: string): Promise<boolean> => ipcRenderer.invoke(IPC.openExternalUrl, url),
  /** 同步窗口原生主题、标题栏控制区与底色（允许 "dark" | "light" | "system"）。 */
  setWindowTheme: (theme: WindowTheme): Promise<void> => {
    if (theme !== "dark" && theme !== "light" && theme !== "system") {
      return Promise.reject(new Error(`Invalid window theme: ${String(theme)}`));
    }
    return ipcRenderer.invoke(IPC.setWindowTheme, theme);
  },
  /** 订阅项目文件外部变更只读事件（返回取消订阅函数；遵循 contextIsolation 边界，不派发跨世界 CustomEvent）。 */
  onProjectFilesChanged: (listener: (event: ProjectFilesChangedEvent) => void): (() => void) => {
    if (typeof listener !== "function" || typeof ipcRenderer?.on !== "function") {
      return () => undefined;
    }
    const wrapped = (_ipcEvent: unknown, payload: unknown): void => {
      if (
        payload !== null &&
        typeof payload === "object" &&
        typeof (payload as { projectRoot?: unknown }).projectRoot === "string" &&
        Array.isArray((payload as { categories?: unknown }).categories) &&
        Array.isArray((payload as { relPaths?: unknown }).relPaths) &&
        typeof (payload as { at?: unknown }).at === "string"
      ) {
        listener(payload as ProjectFilesChangedEvent);
      }
    };
    ipcRenderer.on(IPC.projectFilesChanged, wrapped);
    return () => {
      if (typeof ipcRenderer?.removeListener === "function") {
        ipcRenderer.removeListener(IPC.projectFilesChanged, wrapped);
      }
    };
  },
};

contextBridge.exposeInMainWorld("desktop", desktopApi);

// D1-02: 主进程项目切换时经受控单向通道触发 Blink 渲染进程 MemoryCache 清理，
// 防止不同项目的同相对路径图片（avw-media://project/...）被解码缓存误复用；不改动 window.desktop 公开桥接面。
if (typeof ipcRenderer?.on === "function") {
  ipcRenderer.on(IPC.clearRendererCache, () => {
    try {
      if (typeof webFrame?.clearCache === "function") {
        webFrame.clearCache();
      }
    } catch {
      // 渲染进程缓存清理失败不阻断项目切换
    }
  });
}

export type DesktopApi = typeof desktopApi;
