import { CliUserError } from "../cli-errors.js";
import type { LibTvBackend } from "./backend.js";
import { STRUCTURAL_PARAM_KEYS } from "./http-backend.js";
import type { LibTvGenerationProgress, LibTvNodeDetail } from "./types.js";

export interface RunNodeGenerationOptions {
  projectUuid: string;
  node: LibTvNodeDetail;
  modelKey: string;
  prompt: string;
  taskType: "image" | "video" | "audio" | "text";
  params?: Record<string, unknown>;
  existingTaskId?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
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
    const created = await backend.createGeneration({
      projectUuid: options.projectUuid,
      nodeId: options.node.nodeKey,
      modelKey: options.modelKey,
      prompt: options.prompt,
      taskType: options.taskType,
      params: mergedParams
    });
    if (!created.taskId) {
      throw new LibTvGenerationError("generation-failed", "生成任务未返回 taskId", created.nodeId);
    }
    taskId = created.taskId;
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
  for (;;) {
    let progresses: LibTvGenerationProgress[];
    try {
      progresses = await backend.getGenerationProgress([taskId]);
    } catch (error) {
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
