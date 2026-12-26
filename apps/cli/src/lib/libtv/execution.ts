import { createHash } from "node:crypto";
import { CliUserError } from "../cli-errors.js";
import { extractNetworkErrorCode, isTransientPollError, LibTvApiError } from "./api.js";
import type { LibTvBackend } from "./backend.js";
import { STRUCTURAL_PARAM_KEYS } from "./http-backend.js";
import type { LibTvGenerationProgress, LibTvGenerationResult, LibTvNodeDetail } from "./types.js";

const DEFINITE_PRECONNECT_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN"
]);

const UNCERTAIN_NETWORK_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED"
]);

const UNCERTAIN_SUBMIT_HTTP_STATUSES = new Set([408, 502, 503, 504]);

function isDefinitePreconnectErrorCode(code: string): boolean {
  return DEFINITE_PRECONNECT_ERROR_CODES.has(code) || code.startsWith("CERT_") || code.startsWith("ERR_TLS_");
}

/**
 * 基于稳定作用域字符串派生标准 36 字符 UUIDv5 形态的确定性 requestId，
 * 提交前落盘以便在发单超时或网关 504 后按原幂等键核对。
 */
export function deriveDeterministicRequestId(scope: string): string {
  const digest = createHash("sha256").update(`cranefilm:libtv:gen:v1:${scope}`, "utf8").digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 判断 createGeneration 发单异常是否属于"远端可能已受理并扣费"的不确定状态：
 * - 超时 / Abort、连接后断连（ECONNRESET/EPIPE/UND_ERR_*）、无明确连接前错误码的网络异常、
 *   无业务 apiCode 的 HTTP 408/502/503/504 -> true（归入 remote-unknown，禁止盲目重试）；
 * - 明确连接前失败（ENOTFOUND/EAI_AGAIN/ECONNREFUSED/TLS 错）、3xx 重定向拒绝、
 *   HTTP 4xx（除 408）及业务信封 code !== 0 -> false（归入 remote-failed）。
 */
export function isSubmissionUncertainError(error: unknown): boolean {
  if (error instanceof LibTvGenerationError) {
    return error.reason === "timeout" || error.reason === "remote-unknown";
  }
  if (error instanceof LibTvApiError) {
    if (error.isRedirectRefused) return false;
    if (error.apiCode !== undefined) return false;
    if (error.isTimeout) return true;
    if (error.httpStatus !== undefined) {
      return UNCERTAIN_SUBMIT_HTTP_STATUSES.has(error.httpStatus);
    }
    if (error.networkCode) {
      if (isDefinitePreconnectErrorCode(error.networkCode)) return false;
      if (UNCERTAIN_NETWORK_ERROR_CODES.has(error.networkCode)) return true;
      return error.isNetworkError;
    }
    return error.isNetworkError;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  const code = extractNetworkErrorCode(error);
  if (code) {
    if (isDefinitePreconnectErrorCode(code)) return false;
    if (UNCERTAIN_NETWORK_ERROR_CODES.has(code)) return true;
  }
  return false;
}

/**
 * 在提交或续查前，只读检查画布节点 data.taskInfo.taskId 以及可选的 requestId 进度查询，
 * 尝试找回远端已受理的 taskId，避免发单超时/状态丢失后重复下单扣费。
 */
export async function discoverRemoteTaskId(
  backend: LibTvBackend,
  node: LibTvNodeDetail | null,
  pendingRequestId?: string
): Promise<string | undefined> {
  if (pendingRequestId?.trim() && typeof backend.lookupGenerationByRequestId === "function") {
    try {
      const progress = await backend.lookupGenerationByRequestId(pendingRequestId.trim());
      const byReq = typeof progress?.taskId === "string" ? progress.taskId.trim() : "";
      if (byReq.length > 0) {
        return byReq;
      }
    } catch {
      // 查询失败时不做假设，继续检查画布节点 taskInfo，仍找不到则由调用方维持 unknown。
    }
  }
  const nodeTaskId = typeof node?.data?.taskInfo?.taskId === "string" ? node.data.taskInfo.taskId.trim() : "";
  if (nodeTaskId.length > 0) {
    return nodeTaskId;
  }
  return undefined;
}

export interface RunNodeGenerationOptions {
  projectUuid: string;
  node: LibTvNodeDetail;
  modelKey: string;
  prompt: string;
  taskType: "image" | "video" | "audio" | "text";
  params?: Record<string, unknown>;
  existingTaskId?: string;
  /** 确定性请求幂等键；未传时按 projectUuid + nodeKey 派生。 */
  requestId?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** 在发起 createGeneration 之前调用，用于先把 pendingRequestId 落盘。 */
  onBeforeSubmit?: (requestId: string) => void | Promise<void>;
  onTaskCreated?: (taskId: string) => void | Promise<void>;
  onProgress?: (progress: LibTvGenerationProgress) => void | Promise<void>;
}

export interface RunNodeGenerationResult {
  node: LibTvNodeDetail;
  taskId: string;
  progress: LibTvGenerationProgress;
}

export class LibTvGenerationError extends Error {
  readonly reason: string;
  readonly taskId?: string;

  constructor(reason: string, message: string, taskId?: string) {
    super(message);
    this.name = "LibTvGenerationError";
    this.reason = reason;
    this.taskId = taskId;
  }
}

export class LibTvGenerationTimeoutError extends LibTvGenerationError {
  constructor(taskId: string, timeoutMs: number) {
    super("timeout", `生成超时: ${taskId} (${timeoutMs}ms)`, taskId);
    this.name = "LibTvGenerationTimeoutError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function terminalMessage(progress: LibTvGenerationProgress): string {
  if (typeof progress.errorMessage === "string" && progress.errorMessage) {
    return progress.errorMessage;
  }
  if (typeof progress.taskResult === "string" && progress.taskResult) {
    return progress.taskResult.slice(0, 500);
  }
  return `generation status=${progress.status ?? "unknown"}`;
}

export async function runNodeGeneration(
  backend: LibTvBackend,
  options: RunNodeGenerationOptions
): Promise<RunNodeGenerationResult> {
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 1200000;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new CliUserError(`无效的轮询间隔 pollIntervalMs: ${String(options.pollIntervalMs)}，必须为正数`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CliUserError(`无效的超时时间 timeoutMs: ${String(options.timeoutMs)}，必须为正数`);
  }

  let taskId = options.existingTaskId;
  if (!taskId) {
    const nodeParams = (options.node.data?.params ?? {}) as Record<string, unknown>;
    const callerParams = options.params ?? {};
    const nodeSettings =
      nodeParams.settings !== null && typeof nodeParams.settings === "object" && !Array.isArray(nodeParams.settings)
        ? (nodeParams.settings as Record<string, unknown>)
        : {};
    const callerSettings =
      callerParams.settings !== null && typeof callerParams.settings === "object" && !Array.isArray(callerParams.settings)
        ? (callerParams.settings as Record<string, unknown>)
        : {};
    const callerFlatSettings: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(callerParams)) {
      if (!STRUCTURAL_PARAM_KEYS.has(key) && value !== undefined) {
        callerFlatSettings[key] = value;
      }
    }
    const cleanCallerSettings: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(callerSettings)) {
      if (value !== undefined) {
        cleanCallerSettings[key] = value;
      }
    }
    const mergedSettings: Record<string, unknown> = {
      ...nodeSettings,
      ...callerFlatSettings,
      ...cleanCallerSettings
    };
    const mergedParams: Record<string, unknown> = {
      ...nodeParams,
      ...callerParams,
      ...(Object.keys(mergedSettings).length > 0 ? { settings: mergedSettings } : {})
    };
    const requestId =
      options.requestId?.trim() ||
      deriveDeterministicRequestId(`${options.projectUuid}:${options.node.nodeKey}:0`);
    await options.onBeforeSubmit?.(requestId);
    let created: LibTvGenerationResult;
    try {
      created = await backend.createGeneration({
        projectUuid: options.projectUuid,
        nodeId: options.node.nodeKey,
        modelKey: options.modelKey,
        prompt: options.prompt,
        taskType: options.taskType,
        params: mergedParams,
        requestId
      });
    } catch (error) {
      if (isSubmissionUncertainError(error)) {
        throw new LibTvGenerationError(
          "remote-unknown",
          `提交生成任务结果不确定（requestId: ${requestId}，平台可能已受理，请先核实状态，切勿盲目重试）：${error instanceof Error ? error.message : String(error)}`
        );
      }
      throw error;
    }
    const returnedTaskId = typeof created.taskId === "string" ? created.taskId.trim() : "";
    if (!returnedTaskId) {
      throw new LibTvGenerationError(
        "remote-unknown",
        `生成任务未返回 taskId（requestId: ${requestId}，平台可能已受理，请先核实任务状态）`
      );
    }
    taskId = returnedTaskId;
    try {
      await options.onTaskCreated?.(taskId);
    } catch (error) {
      throw new LibTvGenerationError(
        "remote-unknown",
        `任务已创建但保存任务状态失败 (${taskId}): ${error instanceof Error ? error.message : String(error)}`,
        taskId
      );
    }
  }

  const deadline = Date.now() + timeoutMs;
  const maxConsecutivePollErrors = 3;
  let consecutivePollErrors = 0;
  for (;;) {
    let progresses: LibTvGenerationProgress[];
    try {
      progresses = await backend.getGenerationProgress([taskId]);
      consecutivePollErrors = 0;
    } catch (error) {
      if (isTransientPollError(error) && consecutivePollErrors < maxConsecutivePollErrors && Date.now() < deadline) {
        consecutivePollErrors += 1;
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await sleep(Math.min(pollIntervalMs, remaining));
          continue;
        }
      }
      throw new LibTvGenerationError(
        "remote-unknown",
        `查询生成进度失败 (${taskId}): ${error instanceof Error ? error.message : String(error)}`,
        taskId
      );
    }
    const current = progresses[0];
    if (!current) {
      throw new LibTvGenerationError("remote-unknown", `无法查询生成进度: ${taskId}`, taskId);
    }
    try {
      await options.onProgress?.(current);
    } catch (error) {
      throw new LibTvGenerationError(
        "remote-unknown",
        `保存生成进度失败 (${taskId}): ${error instanceof Error ? error.message : String(error)}`,
        taskId
      );
    }

    if (current.status === 2) {
      let saved: LibTvNodeDetail;
      try {
        saved = await backend.saveGenerationResult({
          projectUuid: options.projectUuid,
          node: options.node,
          progress: current
        });
      } catch (error) {
        throw new LibTvGenerationError(
          "remote-unknown",
          `远端任务已完成但回写结果失败 (${taskId}): ${error instanceof Error ? error.message : String(error)}`,
          taskId
        );
      }
      let node: LibTvNodeDetail | null = null;
      try {
        node = await backend.getNode(options.projectUuid, options.node.nodeKey);
      } catch {
        // saveGenerationResult already succeeded; return the saved node instead of treating a billed completed task as failed.
        node = saved;
      }
      return { node: node ?? saved, taskId, progress: current };
    }

    if (current.status === 3) {
      throw new LibTvGenerationError("generation-failed", terminalMessage(current), taskId);
    }

    if (Date.now() >= deadline) {
      throw new LibTvGenerationTimeoutError(taskId, timeoutMs);
    }

    await sleep(pollIntervalMs);
  }
}

export function requireGenerationPermission(allowGeneration: boolean | undefined): void {
  if (allowGeneration !== true) {
    throw new CliUserError("关键帧/视频生成会触发真实生成，必须显式传入 --allow-generation");
  }
}
