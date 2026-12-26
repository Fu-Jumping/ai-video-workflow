import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

import { createProjectSession, type ProjectSession } from "./project/session.js";
import type { ProjectFilesChangedEvent } from "./project/project-watcher.js";
import { collabMethods, handleCollabRoutes } from "./routes/collab-routes.js";
import { deliveryMethods, handleDeliveryRoutes } from "./routes/delivery-routes.js";
import { generationMethods, handleGenerationRoutes } from "./routes/generation-routes.js";
import { handleProjectRoutes, PROJECT_SWITCH_ORDER_HEADER, projectSwitchEndpoint } from "./routes/project-routes.js";
import { handlePromptRoutes, promptMethods } from "./routes/prompt-routes.js";
import { handleReviewRoutes, reviewMethods } from "./routes/review-routes.js";
import { handleSettingsRoutes } from "./routes/settings-routes.js";
import {
  PROPOSAL_ACTION_PATTERN,
  PROPOSAL_ITEM_PATTERN,
  readEmptyJsonObjectBody,
  RequestAbortedError,
  STRUCTURE_PREVIEW_PATTERN,
  STRUCTURE_RECEIPT_PATTERN,
  TASK_CANCEL_PATTERN,
  TASK_ITEM_PATTERN,
  writeJson,
  type RouteContext,
} from "./routes/types.js";
import { acquireTemporaryRedactedSecret, redactSecrets } from "./log/secret-redactor.js";
import { registerForbiddenLocalPort, unregisterForbiddenLocalPort } from "./settings/provider-fetch.js";
import type { TrashItemFn } from "./references/trash.js";
import { createSettingsRuntime, resolveSettingsDirectory } from "./settings/store.js";
import { SETTINGS_DIR_ENV_VAR, type SettingsRuntime } from "./settings/types.js";

export { PROJECT_SWITCH_ORDER_HEADER, projectSwitchEndpoint };

export type TokenSource = "env" | "internal";

export const TOKEN_ENV_VAR = "AVW_DESKTOP_TOKEN";

export function generateStartupToken(): string {
  return randomBytes(32).toString("base64url");
}

export function resolveStartupToken(env: NodeJS.ProcessEnv = process.env): {
  token: string;
  source: TokenSource;
} {
  const injected = env[TOKEN_ENV_VAR];
  if (typeof injected === "string" && injected.length > 0) {
    return { token: injected, source: "env" };
  }
  return { token: generateStartupToken(), source: "internal" };
}

export interface AccessInput {
  method: string;
  path: string;
  origin: string | null;
  authorization: string | null;
  host?: string | null;
}

export interface AccessConfig {
  token: string;
  allowedOrigins: readonly string[];
  allowedHosts?: readonly string[];
}

const LOOPBACK_HOST_HEADER_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/iu;

function isAllowedHostHeader(host: string | null, allowedHosts?: readonly string[]): boolean {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (allowedHosts !== undefined) {
    return allowedHosts.some((entry) => entry.trim().toLowerCase() === normalized);
  }
  return LOOPBACK_HOST_HEADER_PATTERN.test(normalized);
}

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; status: 400 | 401 | 403 | 404 | 405; reason: string };

function safeEquals(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db);
}

function parseBearerToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  const matched = authorization.trim().match(/^Bearer\s+(.+)$/i);
  return matched ? matched[1] ?? null : null;
}

const API_METHOD_WHITELIST: ReadonlyMap<string, readonly string[]> = new Map([
  ["/api/health", ["GET", "HEAD"]],
  ["/api/system/resume", ["POST"]],
  ["/api/project/open", ["POST"]],
  ["/api/project/create", ["POST"]],
  ["/api/project/check-recent", ["POST"]],
  ["/api/project/overview", ["GET", "HEAD"]],
  ["/api/project/media-status", ["GET", "HEAD"]],
  ["/api/project/recheck", ["GET", "HEAD"]],
  ["/api/project/structure", ["GET", "HEAD"]],
  ["/api/project/structure/draft", ["GET", "HEAD"]],
  ["/api/project/structure/preview", ["POST"]],
  ["/api/media/assets", ["GET", "HEAD"]],
  ["/api/media/review", ["POST"]],
  ["/api/media/select", ["POST"]],
  ["/api/review/queue", ["GET", "HEAD"]],
  ["/api/review/peek", ["GET", "HEAD"]],
  ["/api/project/refresh", ["POST"]],
  ["/api/health-check", ["POST"]],
  ["/api/extensions/generation/status", ["GET", "HEAD"]],
  ["/api/extensions/generation/models", ["GET", "HEAD"]],
  ["/api/extensions/generation/dreamina/auth", ["GET", "HEAD"]],
  ["/api/extensions/generation/dreamina/auth/start", ["POST"]],
  ["/api/extensions/generation/dreamina/auth/wait", ["POST"]],
  ["/api/extensions/generation/dreamina/canvas", ["GET", "HEAD"]],
  ["/api/extensions/generation/dreamina/canvas/bind", ["POST"]],
  ["/api/extensions/generation/libtv/credentials", ["POST"]],
  ["/api/extensions/generation/libtv/credentials/clear", ["POST"]],
  ["/api/extensions/generation/libtv/test-connection", ["POST"]],
  ["/api/extensions/generation/quote", ["POST"]],
  ["/api/extensions/generation/dispatch", ["POST"]],
  ["/api/generation/platform-status", ["GET", "HEAD"]],
  ["/api/generation/catalog", ["GET", "HEAD"]],
  ["/api/generation/picking-queue", ["GET", "HEAD"]],
  ["/api/generation/duration-check", ["POST"]],
  ["/api/generation/ledger", ["GET", "HEAD"]],
  ["/api/generation/ledger/export", ["GET", "HEAD"]],
  ["/api/task-history", ["GET", "HEAD"]],
  ["/api/task-history/clear", ["POST"]],
  ["/api/settings", ["GET", "HEAD", "PUT"]],
  ["/api/settings/write-mode", ["GET", "HEAD"]],
  ["/api/settings/about", ["GET", "HEAD"]],
  ["/api/settings/ffmpeg-probe", ["POST"]],
  ["/api/settings/check-update", ["POST"]],
  ["/api/diagnostics/preview", ["GET", "HEAD"]],
  ["/api/diagnostics/export", ["POST"]],
  ["/api/project/generation-config", ["GET", "HEAD", "PUT"]],
  ["/api/project/settings/propose", ["POST"]],
  ["/api/project/settings/rename-preview", ["POST"]],
  ["/api/project/settings/rename-apply", ["POST"]],
  ["/api/project/document-content", ["GET", "HEAD"]],
  ["/api/project/setting-media", ["GET", "HEAD"]],
  ["/api/sequence", ["GET", "HEAD", "PUT"]],
  ["/api/static-preview", ["GET", "HEAD"]],
  ["/api/export", ["POST"]],
  ["/api/tasks", ["GET", "HEAD"]],
  ["/api/proposals", ["GET", "HEAD"]],
  ["/api/project/documents", ["GET", "HEAD"]],
  ["/api/project/storyboard", ["GET", "HEAD"]],
  ["/api/project/storyboard/save", ["POST"]],
  ["/api/project/storyboard/resolve-dangling", ["POST"]],
  ["/api/project/storyboard/setting-ref", ["POST"]],
  ["/api/project/planning/save", ["POST"]],
  ["/api/project/planning/resolve-conflict", ["POST"]],
  ["/api/project/planning/create", ["POST"]],
  ["/api/project/planning/research-toggle", ["PUT"]],
  ["/api/project/planning/impact", ["POST"]],
]);

function allowedMethodsForPath(requestPath: string): readonly string[] {
  const exact =
    collabMethods(requestPath) ??
    reviewMethods(requestPath) ??
    generationMethods(requestPath) ??
    promptMethods(requestPath) ??
    deliveryMethods(requestPath) ??
    API_METHOD_WHITELIST.get(requestPath);
  if (exact !== undefined) {
    return exact;
  }
  if (
    TASK_CANCEL_PATTERN.test(requestPath) ||
    PROPOSAL_ACTION_PATTERN.test(requestPath) ||
    requestPath.match(STRUCTURE_PREVIEW_PATTERN)?.[2] === "apply" ||
    requestPath.match(STRUCTURE_RECEIPT_PATTERN)?.[2] === "restore"
  ) {
    return ["POST"];
  }
  if (
    TASK_ITEM_PATTERN.test(requestPath) ||
    PROPOSAL_ITEM_PATTERN.test(requestPath) ||
    STRUCTURE_PREVIEW_PATTERN.test(requestPath) ||
    STRUCTURE_RECEIPT_PATTERN.test(requestPath)
  ) {
    return ["GET", "HEAD"];
  }
  return ["GET", "HEAD"];
}

export function evaluateAccess(input: AccessInput, config: AccessConfig): AccessDecision {
  const { method, path: requestPath, origin, authorization } = input;

  if (!requestPath.startsWith("/api/")) {
    return { allowed: false, status: 404, reason: "not found" };
  }

  if (input.host !== undefined && !isAllowedHostHeader(input.host, config.allowedHosts)) {
    return { allowed: false, status: 403, reason: "host not allowed" };
  }

  if (origin !== null && !config.allowedOrigins.includes(origin)) {
    return { allowed: false, status: 403, reason: "origin not allowed" };
  }

  if (requestPath === "/api/health") {
    if (method === "GET" || method === "HEAD") {
      return { allowed: true };
    }
    return { allowed: false, status: 405, reason: "method not allowed" };
  }

  const bearer = parseBearerToken(authorization);
  if (bearer === null || !safeEquals(bearer, config.token)) {
    return { allowed: false, status: 401, reason: "missing or invalid startup token" };
  }

  if (!allowedMethodsForPath(requestPath).includes(method)) {
    return { allowed: false, status: 405, reason: "method not allowed" };
  }

  return { allowed: true };
}

const SETTINGS_WRITE_PATHS: ReadonlySet<string> = new Set([
  "/api/settings",
  "/api/extensions/generation/libtv/credentials",
  "/api/extensions/generation/libtv/credentials/clear",
]);

const MAX_PENDING_SETTINGS_WRITES = 64;
const settingsWriteTails = new WeakMap<ProjectSession, Promise<void>>();
const settingsWritePendingCounts = new WeakMap<ProjectSession, number>();

function enqueueSettingsWrite(
  session: ProjectSession,
  req: IncomingMessage,
  res: ServerResponse,
  task: () => Promise<void>,
): boolean {
  const currentPending = settingsWritePendingCounts.get(session) ?? 0;
  if (currentPending >= MAX_PENDING_SETTINGS_WRITES) {
    return false;
  }
  settingsWritePendingCounts.set(session, currentPending + 1);
  // D3-10: 记录排队等待期间已断开的客户端请求，轮到执行时立刻跳过，防止断连请求卡死 settingsWriteTails 串行链。
  let disconnectedWhileQueued = false;
  const onPrematureAbort = (): void => {
    disconnectedWhileQueued = true;
  };
  const onPrematureClose = (): void => {
    if (!req.complete || res.destroyed || !res.writableEnded) {
      disconnectedWhileQueued = true;
    }
  };
  req.once("aborted", onPrematureAbort);
  res.once("close", onPrematureClose);
  const runGuarded = async (): Promise<void> => {
    req.off("aborted", onPrematureAbort);
    res.off("close", onPrematureClose);
    try {
      if (disconnectedWhileQueued || req.aborted || req.destroyed || res.destroyed || res.writableEnded) {
        return;
      }
      await task();
    } finally {
      const nextPending = Math.max(0, (settingsWritePendingCounts.get(session) ?? 1) - 1);
      settingsWritePendingCounts.set(session, nextPending);
    }
  };
  const previous = settingsWriteTails.get(session) ?? Promise.resolve();
  const settled = previous.then(runGuarded, runGuarded).catch(() => undefined);
  settingsWriteTails.set(session, settled);
  return true;
}

export interface RequestHandlerMeta {
  logsDirectory?: string | null;
  servicePort?: number | null;
  trashItem?: TrashItemFn;
}

export function createRequestHandler(
  config: AccessConfig,
  session: ProjectSession = createProjectSession(),
  meta: RequestHandlerMeta = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req: IncomingMessage, res: ServerResponse): void => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJson(res, 400, { ok: false, error: { code: "invalid-url", message: "请求地址格式无效。" } });
      return;
    }
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const decision = evaluateAccess(
      {
        method,
        path: pathname,
        origin: req.headers.origin ?? null,
        authorization: req.headers.authorization ?? null,
        host: req.headers.host ?? null,
      },
      config,
    );
    if (!decision.allowed) {
      const headers = decision.status === 401 ? { "www-authenticate": "Bearer" } : undefined;
      writeJson(res, decision.status, { ok: false, error: decision.reason }, headers);
      return;
    }
    if (
      (method === "PUT" || method === "DELETE" || method === "POST")
      && SETTINGS_WRITE_PATHS.has(pathname)
    ) {
      const queued = enqueueSettingsWrite(session, req, res, () =>
        handleAuthorizedRequest(req, res, url, pathname, method, session, meta),
      );
      if (!queued) {
        writeJson(res, 429, { ok: false, error: { code: "too-many-requests", message: "设置写入队列已满，请稍后重试。" } });
      }
      return;
    }
    void handleAuthorizedRequest(req, res, url, pathname, method, session, meta);
  };
}

async function handleAuthorizedRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  session: ProjectSession,
  meta: RequestHandlerMeta,
): Promise<void> {
  try {
    if (pathname === "/api/health") {
      writeJson(res, 200, { ok: true, service: "cranefilm-desktop" });
      return;
    }

    if (pathname === "/api/system/resume") {
      if (!(await readEmptyJsonObjectBody(req, res, "/api/system/resume"))) return;
      await session.refreshAfterResume?.();
      writeJson(res, 200, { ok: true });
      return;
    }

    const ctx: RouteContext = {
      req,
      res,
      url,
      pathname,
      method,
      session,
      logsDirectory: meta.logsDirectory ?? null,
      servicePort: meta.servicePort ?? null,
      ...(meta.trashItem === undefined ? {} : { trashItem: meta.trashItem }),
    };

    if (await handleProjectRoutes(ctx)) return;
    if (await handleCollabRoutes(ctx)) return;
    if (await handleSettingsRoutes(ctx)) return;
    if (await handleReviewRoutes(ctx)) return;
    if (await handleGenerationRoutes(ctx)) return;
    if (await handlePromptRoutes(ctx)) return;
    if (await handleDeliveryRoutes(ctx)) return;

    writeJson(res, 404, { ok: false, error: "not found" });
  } catch (error: unknown) {
    if (error instanceof RequestAbortedError || res.writableEnded || res.destroyed) return;
    const rawMessage = error instanceof Error ? error.message : String(error);
    console.error("[cranefilm-desktop] 未捕获请求异常", redactSecrets(rawMessage));
    writeJson(res, 500, {
      ok: false,
      error: { code: "internal-error", message: "本地服务处理请求时发生内部异常，请稍后重试或查看应用日志。" },
    });
  }
}

export interface RunningService {
  server: Server;
  port: number;
  getToken(): string;
  tokenSource: TokenSource;
  session: ProjectSession;
  close(): Promise<void>;
}

export interface StartOptions {
  token?: string;
  tokenSource?: TokenSource;
  announce?: boolean;
  port?: number;
  env?: NodeJS.ProcessEnv;
  settings?: SettingsRuntime;
  logsDirectory?: string | null;
  trashItem?: TrashItemFn;
  generationPollIntervalMs?: number;
  /** 项目文件外部变更回调（模块 2D：供主进程桥接或方式乙子进程转发给渲染层）。 */
  onProjectEvent?: (event: ProjectFilesChangedEvent) => void;
}

export async function startDesktopService(options: StartOptions = {}): Promise<RunningService> {
  const resolved = options.token
    ? { token: options.token, source: options.tokenSource ?? ("env" as TokenSource) }
    : resolveStartupToken(options.env);
  const releaseTokenLease = acquireTemporaryRedactedSecret(resolved.token);

  const server = createServer();
  server.headersTimeout = 15_000;
  server.requestTimeout = 180_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  registerForbiddenLocalPort(port);
  let portRegistered = true;
  const releaseRegisteredPort = (): void => {
    if (!portRegistered) return;
    portRegistered = false;
    unregisterForbiddenLocalPort(port);
  };

  const config: AccessConfig = {
    token: resolved.token,
    allowedOrigins: [`http://127.0.0.1:${port}`],
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`],
  };

  const env = options.env ?? process.env;
  const configuredSettingsDir = env[SETTINGS_DIR_ENV_VAR]?.trim();
  const configuredLogsDir = env.AVW_DESKTOP_LOG_DIR?.trim();
  const logsDirectory =
    options.logsDirectory !== undefined
      ? options.logsDirectory
      : configuredLogsDir && configuredLogsDir.length > 0
        ? configuredLogsDir
        : null;

  let settings: SettingsRuntime;
  let session: ProjectSession;
  try {
    settings =
      options.settings ??
      createSettingsRuntime({
        directory:
          configuredSettingsDir !== undefined && configuredSettingsDir.length > 0
            ? resolveSettingsDirectory(env)
            : null,
        env,
      });
    session = createProjectSession({
      ...(options.env === undefined ? {} : { env: options.env }),
      settings,
      generationPollIntervalMs: options.generationPollIntervalMs ?? 2_000,
      ...(options.onProjectEvent === undefined ? {} : { onProjectEvent: options.onProjectEvent }),
    });
  } catch (error: unknown) {
    releaseTokenLease();
    releaseRegisteredPort();
    server.closeAllConnections();
    server.close();
    throw error;
  }

  server.removeAllListeners("request");
  server.on(
    "request",
    createRequestHandler(config, session, {
      logsDirectory,
      servicePort: port,
      ...(options.trashItem === undefined ? {} : { trashItem: options.trashItem }),
    }),
  );

  if (options.announce !== false) {
    const originHint = resolved.source === "env" ? `环境变量 ${TOKEN_ENV_VAR}` : "内部随机生成";
    console.log(
      `[cranefilm-desktop] 本地服务已启动 http://127.0.0.1:${port} ｜ 启动令牌来源：${originHint}（令牌仅经内部通道下发，不打印、不落盘）`,
    );
  }

  return {
    server,
    port,
    getToken: () => resolved.token,
    tokenSource: resolved.source,
    session,
    close: async () => {
      await session.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        releaseRegisteredPort();
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }).finally(() => {
        releaseTokenLease();
      });
    },
  };
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  startDesktopService()
    .then((running) => {
      const stop = () => {
        void running.close().finally(() => process.exit(0));
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((error: unknown) => {
      console.error("[cranefilm-desktop] 服务启动失败", error);
      process.exitCode = 1;
    });
}
