// E2 —— health-check 体检编排：扫描项目 → 四层比对 → 影响面重算 → 汇总「这次先看什么」。
// 核心复用 CLI 既有代码（工作区依赖 cranefilm/lib/<模块>，子路径导入不带扩展名，见
// apps/desktop/docs/q5-cli-reference-notes.md）：
// - 四层比对 = CLI verifyProject 全量校验（覆盖 Step 3/4 四层对齐、内容树一致性、链接与媒体记录等全部机器检查）；
// - 影响面重算 = 用 CLI buildShotGraph 的镜头图把每条问题落到镜头（analyzeImpact 的关键词式入口
//   面向「按词查影响」交互，不适配体检「逐条问题定影响面」的形状，故按同一数据源自算映射，见阶段报告）。
// 阶段推进经 onStageUpdate 回调落盘（一行一事）；取消在阶段边界生效（verify 单次调用不可抢占）。
import { access, realpath } from "node:fs/promises";
import path from "node:path";

import { resolveContentMode, shotIdFromDirectory } from "cranefilm/lib/content-tree";
import { DEFAULT_PACK } from "cranefilm/lib/constants";
import { buildShotGraph, shotIdFromFileName, type ShotGraph } from "cranefilm/lib/shot-graph";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { verifyProject } from "cranefilm/lib/verify";
import type { ContentMode, VerificationIssue } from "cranefilm/lib/types";

import type { StageStatus, TaskResult, TaskStage } from "./types.js";

/** 体检步骤清单（任务书口径的四步）。 */
export const HEALTH_CHECK_STAGE_NAMES = ["scan-project", "layer-alignment", "impact-recalc", "summary"] as const;

export function initialHealthCheckStages(): TaskStage[] {
  return HEALTH_CHECK_STAGE_NAMES.map((name) => ({ name, status: "pending" as StageStatus }));
}

/** 阶段推进回调：调用方（TaskManager）负责把 stages 快照追加落盘。 */
export type StageUpdateHandler = (stages: TaskStage[], progressHint: string) => Promise<void> | void;

export interface HealthCheckRunContext {
  projectRoot: string;
  signal: AbortSignal;
  onStageUpdate: StageUpdateHandler;
}

/** 在阶段边界抛出、由 TaskManager 折叠为「取消」终态的哨兵错误。 */
export class TaskCancelledError extends Error {
  constructor() {
    super("任务在执行中被取消。");
    this.name = "TaskCancelledError";
  }
}

/** 「这次先看什么」的单条问题：CLI verify 的一条 issue + 影响面重算落到的镜头。 */
export interface HealthCheckIssueItem {
  code: string;
  message: string;
  path?: string;
  /** 本条问题落到哪些镜头；空数组表示不落到具体镜头（如配置、IDE 运行时）。 */
  shotIds: string[];
}

/** 体检汇总：首页「这次先看什么」卡的数据形状。 */
export interface HealthCheckSummary {
  checkedAt: string;
  projectName: string;
  projectRoot: string;
  /** 正文读取模式（与打开摘要同口径）。 */
  mode: ContentMode;
  /** 一句话概览。 */
  headline: string;
  buckets: {
    /** 哪里对不上：结构、链接、合同比对类问题。 */
    mismatches: HealthCheckIssueItem[];
    /** 哪些改完没重看：正文/执行文件过期、自动区块被手改等「改完没有重新整理」类问题。 */
    needsRecheck: HealthCheckIssueItem[];
    /** 待办：缺文件、缺配置、缺运行时等「缺了要补」的问题。 */
    todos: HealthCheckIssueItem[];
  };
  /** 影响面重算：受本批问题波及的镜头（去重升序）。 */
  affectedShots: string[];
  stats: {
    issueCount: number;
    acceptedDeviationCount: number;
    shotCount: number;
    durationMs: number;
  };
}

/**
 * 「改完没重看」族错误码：正文改过但自动区块/执行文件没跟着刷新（与 CLI content assemble 的口径一致）。
 * E5 写入执行器的缩范围自检复用该族口径（汇总层 = 镜头汇总自动区块 + 执行文件）。
 */
export const NEEDS_RECHECK_CODES: ReadonlySet<string> = new Set([
  "content-summary-stale",
  "content-summary-manual-drift",
  "content-execution-stale",
  "content-summary-execution-mismatch",
]);

/** 「待办」族：缺了要补的东西（missing-* 错误码统一归待办）。 */
const TODO_CODE_PATTERN = /^missing-/u;

function bucketOf(code: string): keyof HealthCheckSummary["buckets"] {
  if (NEEDS_RECHECK_CODES.has(code)) return "needsRecheck";
  if (TODO_CODE_PATTERN.test(code)) return "todos";
  return "mismatches";
}

/**
 * 影响面映射：问题路径 → 镜头 id。
 * 1. 路径与镜头图的文件 relPath 完全一致 → 直接取该文件的 shotId；
 * 2. 否则按路径段识别镜头身份（目录 镜头-001 / 文件名 镜头-001.md 都认）；
 * 3. 都不命中（配置、总表、IDE 运行时等）→ 空数组。
 * E5 写入执行器的缩范围自检复用同一映射（受影响镜头口径与体检保持一致）。
 */
export function mapIssueToShotIds(issuePath: string | undefined, graph: ShotGraph): string[] {
  if (issuePath === undefined || issuePath.length === 0) return [];
  const normalized = issuePath.replace(/\\/gu, "/");
  const direct = graph.files.find((file) => file.relPath === normalized);
  const ids = new Set<string>();
  if (direct?.shotId !== undefined) {
    ids.add(direct.shotId);
  }
  for (const segment of normalized.split("/")) {
    const fromDirectory = shotIdFromDirectory(segment);
    if (fromDirectory !== null) ids.add(fromDirectory);
    const fromFile = shotIdFromFileName(segment);
    if (fromFile !== undefined) ids.add(fromFile);
  }
  return [...ids].sort();
}

function toIssueItems(issues: readonly VerificationIssue[], graph: ShotGraph): HealthCheckIssueItem[] {
  return issues.map((issue) => ({
    code: issue.code,
    message: issue.message,
    ...(issue.path === undefined ? {} : { path: issue.path }),
    shotIds: mapIssueToShotIds(issue.path, graph),
  }));
}

/** 体检的结构化失败（折叠为任务终态 result 的 error）。 */
function failure(code: string, message: string): TaskResult<HealthCheckSummary> {
  return { ok: false, error: { code, message } };
}

async function enterStage(
  stages: TaskStage[],
  index: number,
  hint: string,
  onStageUpdate: StageUpdateHandler,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw new TaskCancelledError();
  }
  stages[index] = { name: stages[index]!.name, status: "running" };
  await onStageUpdate(stages, hint);
}

function completeStage(stages: TaskStage[], index: number): void {
  stages[index] = { name: stages[index]!.name, status: "done" };
}

/**
 * 执行体检本体（四阶段）。返回值即任务终态 result：
 * 成功 → {ok:true, data: HealthCheckSummary}；失败 → 结构化 error；阶段边界被取消 → 抛 TaskCancelledError。
 * 任何意外异常折叠为 health-check-failed，不裸抛。
 */
export async function runHealthCheck(ctx: HealthCheckRunContext): Promise<TaskResult<HealthCheckSummary>> {
  const startedAtMs = Date.now();
  const checkedAt = new Date().toISOString();
  const stages = initialHealthCheckStages();
  const { projectRoot, signal, onStageUpdate } = ctx;

  try {
    /* -------- 阶段 1：扫描项目（配置、正文模式、镜头图） -------- */
    await enterStage(stages, 0, "正在扫描项目（配置与镜头结构）", onStageUpdate, signal);
    if (!(await pathExists(projectRoot))) {
      stages[0] = { name: stages[0]!.name, status: "failed" };
      await onStageUpdate(stages, "项目目录已不存在");
      return failure("project-not-found", `项目目录已不存在：${projectRoot}`);
    }
    const { config, issues: configIssues } = await readProjectConfig(projectRoot);
    if (config === null) {
      stages[0] = { name: stages[0]!.name, status: "failed" };
      await onStageUpdate(stages, "project.config.yaml 无法使用");
      const first = configIssues[0];
      return failure(
        "invalid-project-config",
        `project.config.yaml 无法使用：${first?.message ?? "未知原因"}（体检无法继续）`,
      );
    }
    const resolution = await resolveContentMode(projectRoot);
    if (!resolution.supported || resolution.mode === "legacy") {
      stages[0] = { name: stages[0]!.name, status: "failed" };
      await onStageUpdate(stages, "项目格式不受支持");
      return failure(
        "unsupported-content-format",
        resolution.issues[0]?.message ?? "项目格式版本不受支持，体检无法继续。",
      );
    }
    const graph = await buildShotGraph(projectRoot);
    completeStage(stages, 0);

    /* -------- 阶段 2：四层比对（CLI verify 全量校验） -------- */
    await enterStage(
      stages,
      1,
      `正在进行四层比对（CLI 全量校验，共 ${graph.shots.length} 个镜头）`,
      onStageUpdate,
      signal,
    );
    const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const verification = await verifyProject({
      projectRoot: canonicalRoot,
      ide: config.ide,
      pack: config.pack ?? DEFAULT_PACK,
      strict: false,
    });
    completeStage(stages, 1);

    /* -------- 阶段 3：影响面重算（问题 → 镜头） -------- */
    await enterStage(stages, 2, "正在重算影响面（把问题落到镜头）", onStageUpdate, signal);
    const items = toIssueItems(verification.issues, graph);
    const affectedShots = [...new Set(items.flatMap((item) => item.shotIds))].sort();
    completeStage(stages, 2);

    /* -------- 阶段 4：汇总「这次先看什么」 -------- */
    await enterStage(stages, 3, "正在汇总「这次先看什么」", onStageUpdate, signal);
    const buckets: HealthCheckSummary["buckets"] = { mismatches: [], needsRecheck: [], todos: [] };
    for (const item of items) {
      buckets[bucketOf(item.code)].push(item);
    }
    const counts = [buckets.mismatches.length, buckets.needsRecheck.length, buckets.todos.length];
    const headline =
      counts.every((count) => count === 0)
        ? "本次体检通过：没有发现需要处理的问题。"
        : `先看这三类：${formatCount(counts[0]!, "处对不上")}、${formatCount(counts[1]!, "处改完没重看")}、${formatCount(counts[2]!, "项待办")}。`;
    const summary: HealthCheckSummary = {
      checkedAt,
      projectName: path.basename(projectRoot),
      projectRoot,
      mode: resolution.mode,
      headline,
      buckets,
      affectedShots,
      stats: {
        issueCount: verification.issues.length,
        acceptedDeviationCount: verification.acceptedDeviations?.length ?? 0,
        shotCount: graph.shots.length,
        durationMs: Date.now() - startedAtMs,
      },
    };
    completeStage(stages, 3);
    await onStageUpdate(stages, "体检完成");
    return { ok: true, data: summary };
  } catch (error: unknown) {
    if (error instanceof TaskCancelledError) {
      throw error;
    }
    for (let i = 0; i < stages.length; i += 1) {
      if (stages[i]!.status === "running") {
        stages[i] = { name: stages[i]!.name, status: "failed" as StageStatus };
      }
    }
    await Promise.resolve()
      .then(() => onStageUpdate(stages, "体检执行失败"))
      .catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    return failure("health-check-failed", `体检执行失败：${message}`);
  }
}

function formatCount(count: number, unit: string): string {
  return count === 0 ? `无${unit}` : `${count} ${unit}`;
}

/** 独立的路径存在性判断（node:fs 读取 API；与 open-project 同款，零写入）。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
