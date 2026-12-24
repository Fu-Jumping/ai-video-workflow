// E1 界面 —— 桌面桥（预加载 contextBridge 暴露面）的渲染层类型与访问器。
// 只声明渲染层真正用到的能力；形状与 electron/preload.ts 的 DesktopApi 保持一致
// （tests/preload-surface.test.ts 会校验暴露面按键，防止两侧漂移）。
// 令牌纪律：暴露面里没有令牌——API 请求经 apiRequest 代理，Authorization 由主进程附加。
import type {
  ApiRequestMethod,
  ApiRequestResult,
  ProjectFilesChangedCategory,
  ProjectFilesChangedEvent,
  RevealProjectTarget,
  SelectFilesOptions,
  WindowTheme,
} from "../../../electron/ipc-contract.js";

export type { ProjectFilesChangedCategory, ProjectFilesChangedEvent };

export interface DesktopBridge {
  getStatus(): Promise<unknown>;
  apiRequest(method: ApiRequestMethod, path: string, body?: unknown): Promise<ApiRequestResult>;
  selectDirectory(): Promise<string | null>;
  /** 在系统资源管理器里打开当前项目文件夹；没有已打开的项目或打开失败时返回 false。 */
  revealProject(target?: RevealProjectTarget): Promise<boolean>;
  /** C-20 —— 原生多选文件对话框。 */
  selectFiles(options?: SelectFilesOptions): Promise<string[]>;
  /** 读取拖拽文件在沙盒渲染层受保护的磁盘路径。 */
  getPathForFile?(file: File): string | null;
  /** C-24 —— 经主进程安全校验后在系统默认浏览器打开外部 HTTP/HTTPS 网址。 */
  openExternalUrl(url: string): Promise<boolean>;
  /** 同步窗口标题栏覆盖色与背景底色（"dark" | "light"）。 */
  setWindowTheme?(theme: WindowTheme): Promise<void>;
  /** 订阅项目文件外部变更只读事件（可选，兼容既有 UI 测试桩）。 */
  onProjectFilesChanged?(listener: (event: ProjectFilesChangedEvent) => void): () => void;
}

declare global {
  interface Window {
    desktop?: DesktopBridge;
  }
}

/** 取桌面桥；未注入（如在普通浏览器里打开）时给出可读错误，不裸崩。 */
export function getDesktopBridge(): DesktopBridge {
  const bridge = window.desktop;
  if (bridge === undefined) {
    throw new Error("请在 CraneFilm 桌面应用窗口内使用");
  }
  return bridge;
}
