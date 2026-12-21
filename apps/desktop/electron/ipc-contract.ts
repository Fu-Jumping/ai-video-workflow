// E0 壳 —— IPC 契约：通道名常量与载荷类型（纯类型 + 常量，无运行时依赖）。
// 主进程、预加载与测试三方共用；渲染层只经此契约访问主进程，启动令牌不在契约内（不进渲染层）。
import type {
  ProjectFilesChangedCategory,
  ProjectFilesChangedEvent,
} from "../src/service/project/project-watcher.js";

export type { ProjectFilesChangedCategory, ProjectFilesChangedEvent };

/** IPC 通道名。 */
export type RevealProjectTarget = { target: "project" | "diagnostics"; projectKey?: string };

/** 原生文件选择过滤项。 */
export interface FileFilterOption {
  name: string;
  extensions: string[];
}

/** 原生文件/图片选择对话框参数。 */
export interface SelectFilesOptions {
  title?: string;
  multiple?: boolean;
  filters?: FileFilterOption[];
}

export type WindowTheme = "dark" | "light" | "system";
export type ResolvedWindowTheme = "dark" | "light";

export const IPC = {
  /** 查询服务状态快照（端口、健康、令牌来源、运行模式概况）。 */
  getStatus: "desktop:get-status",
  /** 渲染层经主进程代理调用本地服务 API（主进程附加 Bearer 启动令牌，令牌值不进渲染层）。 */
  apiRequest: "desktop:api-request",
  /** 打开原生文件夹选择对话框，返回所选绝对路径；取消为 null。 */
  selectDirectory: "desktop:select-directory",
  /** 打开原生文件/图片选择对话框，返回所选绝对路径数组；取消为空数组。 */
  selectFiles: "desktop:select-files",
  /** 在系统资源管理器里打开当前项目文件夹（路径由主进程自己记录，渲染层不传路径）。 */
  revealProject: "desktop:reveal-project",
  /** 在系统默认浏览器打开经过主进程校验的外部网页链接（仅 http/https）。 */
  openExternalUrl: "desktop:open-external-url",
  /** 同步窗口主题模式（允许 "dark" | "light" | "system"，同步更新 nativeTheme.themeSource、标题栏覆盖色与背景底色）。 */
  setWindowTheme: "desktop:set-window-theme",
  /** 主进程→预加载单向内部事件：项目切换时通知渲染进程调用 webFrame.clearCache() 清空 Blink MemoryCache（不暴露给页面 window.desktop）。 */
  clearRendererCache: "desktop:clear-renderer-cache",
  /** 主进程→渲染层单向只读事件：外部修改项目文件后通知界面按需刷新（仅含类别与脱敏相对路径）。 */
  projectFilesChanged: "desktop:project-files-changed",
} as const;

/** 桥接层代理 API 请求允许的 HTTP 方法（渲染层可控面收敛到服务既有端点所需的四个；PUT 为 E8 顺序表整表写）。 */
export type ApiRequestMethod = "GET" | "HEAD" | "POST" | "PUT";

/** 主进程代理请求的结果：HTTP 状态码 + 响应 JSON 体；网络层失败时 status 为 0、body 为结构化错误。 */
export interface ApiRequestResult {
  status: number;
  body: unknown;
}

/** 服务健康探针结果（主进程代渲染层探测，渲染层不直连 HTTP）。 */
export type ServiceHealth = { ok: true; service: string } | { ok: false; error: string };

/** 服务运行方式：甲=服务跑在 Electron 主进程内；乙=服务跑在独立子进程（AVW_SERVICE_MODE=child）。 */
export type ServiceMode = "甲-主进程内" | "乙-独立子进程";

/** 服务状态快照（渲染层调试页顶部展示用；不含令牌值）。 */
export interface DesktopStatus {
  /** 本地服务端口（缺省为操作系统分配的随机端口；乙模式可经 AVW_SERVICE_PORT 覆盖）。 */
  servicePort: number;
  /** GET /api/health 探测结果；探测本身失败时 error 携带原因。 */
  health: ServiceHealth | null;
  /** 服务运行方式（甲/乙）。 */
  serviceMode: ServiceMode;
  /** 启动令牌来源（env=环境变量注入 / internal=内部随机生成）；只报来源不报值。 */
  tokenSource: "env" | "internal";
  /** 当前运行模式标识（V6 为 external-agent）。 */
  requestedModelId: string;
  /** 是否就绪。 */
  modelReady: boolean;
  /** 运行模式说明。 */
  modelMessage: string;
}
