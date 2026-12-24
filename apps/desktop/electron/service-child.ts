// E0 壳 —— 方式乙子进程入口（纯 Node：不 import electron，可被裸 node 或
// ELECTRON_RUN_AS_NODE 的 Electron 二进制运行）。
// 职责：登记禁止 SSRF 端口，按环境配置接通主进程 safeStorage 代管代理（如提供）并预热异步解密，
// 经既有导出 startDesktopService 起本地服务，经 IPC 契约向父进程回报端口后常驻；
// 父进程死亡（disconnect）或收到停机指令/SIGTERM 时收服自清。
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  FORBIDDEN_LOCAL_PORTS_ENV_VAR,
  SAFE_STORAGE_TOKEN_ENV_VAR,
  SAFE_STORAGE_URL_ENV_VAR,
  SERVICE_CHILD_ERROR,
  SERVICE_CHILD_PROJECT_EVENT,
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
  SERVICE_PORT_ENV_VAR,
  type ServiceChildToParentMessage,
} from "./service-child-protocol.js";

// 与 main.ts 同款 argv[1] 引导：捆绑产物与 src/service 的模块直跑块共用同一文件，
// 其 isMainModule 判定（argv[1] 与 import.meta.url 同文件）会误触发第二个服务实例。
// 必须在动态加载 src/service 之前使判定失配。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.argv[1] = "(cranefilm-desktop-service-child)";
}

// 动态加载：先改 argv[1]，再加载服务模块。
const { resolveStartupToken, startDesktopService, TOKEN_ENV_VAR } = await import("../src/service/main.js");
const { redactSecrets, registerRedactedSecret } = await import("../src/service/log/secret-redactor.js");
const { registerForbiddenLocalPort } = await import("../src/service/settings/provider-fetch.js");
const { createRemoteSecretCodec } = await import("../src/service/settings/secret-codec.js");
const { createSettingsRuntime, resolveSettingsDirectory } = await import("../src/service/settings/store.js");
const { SETTINGS_DIR_ENV_VAR } = await import("../src/service/settings/types.js");

/** 经 IPC 通道向父进程回报（通道已断时静默，交给 disconnect 收尾）。 */
function report(message: ServiceChildToParentMessage): void {
  if (typeof process.send === "function") {
    try {
      process.send(message);
    } catch {
      /* 通道已断开 */
    }
  }
}

async function main(): Promise<void> {
  // 登记主进程注入的禁止访问端口（如 safeStorage 代理端口），防止模型配置 SSRF 回调。
  const rawForbiddenPorts = process.env[FORBIDDEN_LOCAL_PORTS_ENV_VAR];
  if (typeof rawForbiddenPorts === "string" && rawForbiddenPorts.trim().length > 0) {
    for (const part of rawForbiddenPorts.split(",")) {
      const parsedPort = Number.parseInt(part.trim(), 10);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        registerForbiddenLocalPort(parsedPort);
      }
    }
  }

  // 先把 safeStorage 代管令牌与启动令牌读入局部变量，再立即从 process.env 清除，
  // 防止后续衍生的外部子进程继承敏感口令；随后再初始化设置运行时与 HTTP 服务。
  const safeStorageUrl = process.env[SAFE_STORAGE_URL_ENV_VAR]?.trim();
  const safeStorageToken = process.env[SAFE_STORAGE_TOKEN_ENV_VAR]?.trim();
  const startup = resolveStartupToken(process.env);
  delete process.env[SAFE_STORAGE_TOKEN_ENV_VAR];
  delete process.env[TOKEN_ENV_VAR];
  if (safeStorageToken) registerRedactedSecret(safeStorageToken);
  if (startup.token) registerRedactedSecret(startup.token);

  let settings: ReturnType<typeof createSettingsRuntime> | undefined;
  if (safeStorageUrl && safeStorageToken) {
    const secretCodec = createRemoteSecretCodec({ baseUrl: safeStorageUrl, authToken: safeStorageToken });
    await secretCodec.probeAvailability?.();
    const configuredDir = process.env[SETTINGS_DIR_ENV_VAR]?.trim();
    const directory = configuredDir && configuredDir.length > 0 ? resolveSettingsDirectory(process.env) : null;
    settings = createSettingsRuntime({ directory, env: process.env, secretCodec });
    await settings.load();
  }

const TRASH_IPC_TIMEOUT_MS = 10_000;

function createSupervisorTrashItem(
  pendingTrash: Map<string, (ok: boolean) => void>,
): ((absolutePath: string) => Promise<boolean>) | undefined {
  if (typeof process.send !== "function") return undefined;
  const send = process.send.bind(process);
  return (absolutePath: string) => {
    if (!process.connected) {
      return Promise.resolve(false);
    }
    const id = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        pendingTrash.delete(id);
        resolve(false);
      }, TRASH_IPC_TIMEOUT_MS);
      pendingTrash.set(id, (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      });
      try {
        send({ type: "avw-service-trash-request", id, path: absolutePath });
      } catch {
        clearTimeout(timer);
        pendingTrash.delete(id);
        resolve(false);
      }
    });
  };
}

  // 端口覆盖：AVW_SERVICE_PORT 设置为 1-65535 的整数时用固定端口，否则随机。
  const raw = process.env[SERVICE_PORT_ENV_VAR];
  const parsed = raw !== undefined && raw !== "" ? Number.parseInt(raw, 10) : Number.NaN;
  const fixedPort =
    Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;

  const pendingTrash = new Map<string, (ok: boolean) => void>();
  const trashItem = createSupervisorTrashItem(pendingTrash);

  const service = await startDesktopService({
    ...(fixedPort === undefined ? {} : { port: fixedPort }),
    ...(settings === undefined ? {} : { settings }),
    ...(trashItem === undefined ? {} : { trashItem }),
    onProjectEvent: (event) => report({ type: SERVICE_CHILD_PROJECT_EVENT, event }),
    token: startup.token,
    tokenSource: startup.source,
  });
  report({ type: SERVICE_CHILD_READY, port: service.port, tokenSource: service.tokenSource });

  const SHUTDOWN_FORCE_EXIT_MS = 5_000;
  let closing = false;
  const shutdown = (exitCode = 0): void => {
    for (const resolvePending of pendingTrash.values()) {
      resolvePending(false);
    }
    pendingTrash.clear();
    if (closing) return;
    closing = true;
    const forceExitTimer = setTimeout(() => process.exit(exitCode), SHUTDOWN_FORCE_EXIT_MS);
    forceExitTimer.unref?.();
    void service
      .close()
      .catch((error: unknown) => {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        console.error("[service-child] 服务关闭失败", message);
      })
      .finally(() => {
        clearTimeout(forceExitTimer);
        process.exit(exitCode);
      });
  };
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  // 父进程死亡时 IPC 通道关闭：孤儿自清，不留僵尸服务。
  process.on("disconnect", () => shutdown(0));
  process.on("uncaughtException", (error: unknown) => {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    console.error("[service-child] 未捕获异常", message);
    report({ type: SERVICE_CHILD_ERROR, message });
    shutdown(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const message = redactSecrets(reason instanceof Error ? reason.message : String(reason));
    console.error("[service-child] 未处理的 Promise 拒绝", message);
    report({ type: SERVICE_CHILD_ERROR, message });
  });
  process.on("message", (message: unknown) => {
    const msg = message as { type?: string; id?: unknown; ok?: unknown } | null;
    if (msg?.type === SERVICE_CHILD_SHUTDOWN) {
      shutdown(0);
      return;
    }
    if (msg?.type === "avw-service-trash-response" && typeof msg.id === "string") {
      const resolvePending = pendingTrash.get(msg.id);
      if (resolvePending) {
        pendingTrash.delete(msg.id);
        resolvePending(msg.ok === true);
      }
    }
  });
}

main().catch((error: unknown) => {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  console.error("[service-child] 服务启动失败", message);
  report({
    type: SERVICE_CHILD_ERROR,
    message,
  });
  // 不立即 exit：留出 IPC 消息冲刷时间，无存活句柄时进程自然退出。
  process.exitCode = 1;
});
