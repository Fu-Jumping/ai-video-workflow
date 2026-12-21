// E0 壳 —— 服务子进程与主进程 supervisor 之间的消息契约（纯常量 + 类型，无运行时依赖）。
// 通道：spawn 的 ipc stdio（process.send / child.on("message")）。
// 端口不是敏感信息可明文回报；启动令牌绝不经此通道或日志传递。
import type { ProjectFilesChangedEvent } from "./ipc-contract.js";

// 就绪回报（端口 + 令牌来源）：
export const SERVICE_CHILD_READY = "avw-service-child-ready";

// 启动失败回报（附原因文本，不含令牌）：
export const SERVICE_CHILD_ERROR = "avw-service-child-error";

// 父进程 → 子进程的优雅停机指令（子进程收后关闭服务并退出；父进程死亡另有 disconnect 兜底）：
export const SERVICE_CHILD_SHUTDOWN = "avw-service-child-shutdown";

// 子进程 → 父进程的单向项目文件变更事件（仅含类别与脱敏相对路径，不含正文与凭据）：
export const SERVICE_CHILD_PROJECT_EVENT = "avw-service-project-event";

/** 子进程监听端口的环境变量名（方式乙端口覆盖；未设置或非法时仍用随机端口）。 */
export const SERVICE_PORT_ENV_VAR = "AVW_SERVICE_PORT";

/** 方式乙安全存储主进程代管回调 URL（127.0.0.1 随机端口）。 */
export const SAFE_STORAGE_URL_ENV_VAR = "AVW_SAFE_STORAGE_URL";
/** 方式乙安全存储主进程代管 Bearer 令牌（随机 32 字节 hex）。 */
export const SAFE_STORAGE_TOKEN_ENV_VAR = "AVW_SAFE_STORAGE_TOKEN";
/** 禁止 SSRF 访问的本机内部端口列表（逗号分隔；如 safeStorage 代理端口）。 */
export const FORBIDDEN_LOCAL_PORTS_ENV_VAR = "AVW_FORBIDDEN_LOCAL_PORTS";

/** 子进程 → 父进程：就绪回报（端口 + 令牌来源；令牌值绝不在消息里）。 */
export interface ServiceChildReadyMessage {
  type: typeof SERVICE_CHILD_READY;
  port: number;
  tokenSource: "env" | "internal";
}

/** 子进程 → 父进程：启动失败回报。 */
export interface ServiceChildErrorMessage {
  type: typeof SERVICE_CHILD_ERROR;
  message: string;
}

/** 子进程 → 父进程：单向项目文件外部变更通知。 */
export interface ServiceChildProjectEventMessage {
  type: typeof SERVICE_CHILD_PROJECT_EVENT;
  event: ProjectFilesChangedEvent;
}

/** 子进程 → 父进程的全部消息。 */
export type ServiceChildToParentMessage =
  | ServiceChildReadyMessage
  | ServiceChildErrorMessage
  | ServiceChildProjectEventMessage;

/** 父进程 → 子进程：优雅停机指令。 */
export interface ServiceParentShutdownMessage {
  type: typeof SERVICE_CHILD_SHUTDOWN;
}
