// E1 会话级项目状态：打开项目、只读数据快照、文件提案仓、结构编辑、任务层与导出/顺序表。
import { realpathSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { createStructureEditor, type StructureEditor } from "./structure-editor.js";

import { z } from "zod";

import { AVW_PROPOSALS_HANDLED_REL_DIR } from "../persist/avw-paths.js";
import {
  proposalAttachmentRoot,
  proposalFileName,
  proposalRecordSchema,
  proposalVersionsSubdirectory,
  createFileProposalStore,
  type ProposalDiscussionEntry,
  type ProposalRecord,
  type ProposalStatus,
  type ProposalStore,
  type ProposalTarget,
  type ProposalWriteResult,
} from "../persist/proposal-store.js";
import { canonicalMediaObjectId } from "cranefilm/lib/media-records";
import { atomicWriteFile } from "./atomic-write.js";
import { acquireProjectLock, type ProjectLockHandle } from "./project-lock.js";
import {
  createProjectWatcher,
  type ProjectFilesChangedEvent,
  type ProjectWatcherHandle,
} from "./project-watcher.js";
import {
  applyMediaReview,
  type MediaReviewInput,
  type MediaReviewSummary,
} from "./media-review.js";
import {
  buildProposedContent,
  computeLineDiff,
  locateAnchor,
  safeResolveProjectPath,
  summarizeLineDiff,
  type AnchorCheckIssue,
  type LineDiffEntry,
} from "./diff-engine.js";
import { executeProposalWrite, rollbackProposalWrite } from "./write-executor.js";
import { proposalChanges, proposalSelection, selectedProposalTargets, selectionToken, type ProposalChange, type ProposalSelectionView, type ProposalSelectionInput, type ProposalApplyInput } from "./proposal-selection.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { createSessionLog, type SessionLog } from "../log/session-log.js";
import {
  buildReviewQueueView,
  reviewShotDirectoryOf,
  type ReviewQueueView,
} from "./review-queue.js";
import {
  applyMediaSelection,
  type MediaSelectInput,
  type MediaSelectSummary,
} from "./media-select.js";
import {
  collectProjectRecheckList,
  type RecheckList,
} from "./recheck.js";
import { createSettingsRuntime } from "../settings/store.js";
import type { SettingsRuntime } from "../settings/types.js";
import type { WriteMode, WriteModeInfo } from "../settings/write-mode.js";
import type { DreaminaCliRunner } from "../extensions/dreamina-cli-runner.js";
import type { DreaminaGenerationPlatform } from "../extensions/dreamina-platform.js";
import {
  createGenerationExtensionRegistry,
  type GenerationExtensionRegistry,
} from "../extensions/extension-registry.js";
import {
  foldDataSourceError,
  type MediaStatus,
  type ProjectOverview,
  type ShotContext,
  type StructuredToolResult,
} from "./read-types.js";
import type { TaskView } from "../tasks/types.js";
import { createTaskManager, type TaskManager } from "../tasks/manager.js";
import type { GenerationPlatform } from "../tasks/generation.js";
import type { ExportDraftGenerator, ExportInput } from "../tasks/export.js";
import { invalidateExternalReviewCache } from "./external-review-service.js";
import { clearSettingRenamePreviewCache } from "./setting-rename.js";
import { createCliProjectDataSource, type CliProjectDataSource } from "./cli-data-source.js";
import type { MaterialFileEntry, MediaAssetsView, MediaStatusSummary, SceneNode } from "./read-model.js";
import { emptyMediaSummary } from "./read-model.js";
import {
  buildSequenceTableView,
  writeSequenceTable,
  type SequencePutInput,
  type SequenceTableView,
} from "./sequence-store.js";

/** POST /api/project/open 的入参 schema（服务端复用工具同款 zod 纪律）。 */
export const openProjectInputSchema = z.object({
  path: z.string().min(1, "path 不能为空"),
  takeoverStaleLock: z.boolean().optional(),
}).strict();

export interface OpenProjectOptions {
  takeoverStaleLock?: boolean;
}

/** 提案目标对磁盘现状的行级 diff（详情端点逐文件给出；锚点失配/文件缺失时给结构化状态码与说明）。 */
export interface ProposalTargetDiff {
  relPath: string;
  /** ok = 锚点命中可出 diff；其余为 diff-engine 的错误码或文件层失败码。 */
  diffStatus: "ok" | "path-refused" | "file-missing" | "read-failed" | AnchorCheckIssue["code"];
  /** 非 ok 时的失败说明。 */
  message?: string;
  /** ok 时：新增/删除/保留行数与逐行差异。 */
  added?: number;
  removed?: number;
  context?: number;
  entries?: LineDiffEntry[];
}

/** 提案详情（GET /api/proposals/<id>）：完整记录 + 逐文件对磁盘现状的行级 diff；?from=vN 时附版本对比。 */
export interface ProposalDetail {
  record: ProposalRecord;
  targetDiffs: ProposalTargetDiff[];
  changes: ProposalChange[];
  selection: ProposalSelectionView;
  /** 成功归档后未采用的差异（从选择派生，读不迁移）。 */
  unappliedChangeIds?: string[];
  /** 版本对比（仅请求 ?from=vN 且快照存在时出现）：v_from → 当前版逐目标变化标记。 */
  versionCompare?: ProposalVersionCompare;
}

/** 版本对比的单目标条目：新增 / 移除 / 变化 / 未变（变化附行级差异，旧版 newText → 新版 newText）。 */
export interface ProposalVersionCompareEntry {
  relPath: string;
  change: "added" | "removed" | "changed" | "unchanged";
  added?: number;
  removed?: number;
  context?: number;
  entries?: LineDiffEntry[];
}

/** 版本对比（详情端点 ?from=vN）：用差异引擎比较两版提案的目标改法（不是文件 diff）。 */
export interface ProposalVersionCompare {
  from: number;
  to: number;
  targets: ProposalVersionCompareEntry[];
}

// 写入档位（已拍板口径）：审批档默认，确认后才可 apply；直写档无待拍板项的提案落盘后自动 apply。
// V4′ 起档位与来源统一由设置模块解析（设置页保存值优先，其次环境变量，最后缺省审批档），
// 此处只做转出，保持既有 import（WriteMode / WRITE_MODE_ENV_VAR / resolveWriteMode / WriteModeInfo /
// resolveWriteModeInfo）不断裂。
export {
  WRITE_MODE_ENV_VAR,
  resolveWriteMode,
  resolveWriteModeInfo,
  type WriteMode,
  type WriteModeInfo,
} from "../settings/write-mode.js";

/**
 * GET /api/settings/write-mode 的生效返回形状（E7 形状不变）：
 * source 增加 settings（设置页保存值接管），档位保存后立即生效，不需要重启服务。
 */
export type ProjectWriteModeInfo = Omit<WriteModeInfo, "source"> & { source: "settings" | "env" | "default" };

/** POST /api/proposals/<id>/confirm 入参 schema：勾选要写入的目标文件（全勾/部分勾/全不勾都合法）。 */
export const proposalConfirmInputSchema = z.union([
  z.object({ confirmedRelPaths: z.array(z.string().min(1)) }).strict(),
  z.object({ version: z.number().int().positive(), changeIds: z.array(z.string().min(1)) }).strict(),
]);
export const proposalApplyInputSchema = z.union([
  z.object({}).strict(),
  z.object({ version: z.number().int().positive(), selectionToken: z.string().min(1) }).strict(),
]);

/** POST /api/proposals/<id>/comments 入参 schema：追加讨论；targetRelPath 可选（评论挂到某目标文件）。 */
export const proposalCommentInputSchema = z
  .object({ text: z.string().min(1, "text 不能为空"), targetRelPath: z.string().min(1).optional() })
  .strict();

/** 迭代策略输入：当前记录 + 本轮消费的评论（策略只管「读评论 → 出改法」，落盘与版本管理在会话层）。 */
export interface IterateStrategyInput {
  record: ProposalRecord;
  comments: ProposalDiscussionEntry[];
}

/** 迭代策略输出的单条重算：按 relPath 对齐到提案目标（同 relPath 多条时取最后一条）。 */
export interface IterateRevision {
  relPath: string;
  newText: string;
  reason: string;
}

/**
 * 讨论迭代策略槽位：真实模型不在场时的接缝。
 * 缺省 createSimulatedIterateStrategy 为确定性模拟剧本（被评论条目追加修订标记）；
 * 真实模型时代的替换点：实现同一签名，内部组装「提案 + 评论」上下文跑 runLoop，
 * 产出改法后再过 propose 同款校验链（锚点唯一性/禁区）即可接入，会话层其余不动。
 */
export type IterateStrategy = (input: IterateStrategyInput) => Promise<IterateRevision[]>;

/** 缺省模拟迭代策略：对挂了 targetRelPath 的评论，给对应目标 newText 追加确定性修订标记。 */
export function createSimulatedIterateStrategy(): IterateStrategy {
  return async ({ record, comments }) => {
    const revisions: IterateRevision[] = [];
    for (const comment of comments) {
      if (comment.targetRelPath === undefined) continue; // 全局评论不触发条目重算
      const target = record.targets.find((item) => item.relPath === comment.targetRelPath);
      if (target === undefined) continue;
      const digest = comment.text.length > 40 ? `${comment.text.slice(0, 40)}…` : comment.text;
      revisions.push({
        relPath: target.relPath,
        newText: `${target.newText}\n（【本地模拟】已按评论修订：${digest}）`,
        reason: `${target.reason}；【本地模拟】已按评论「${digest}」修订`,
      });
    }
    return revisions;
  };
}

/** confirm 的返回摘要：勾选结果逐文件回显。 */
export interface ProposalConfirmSummary {
  id: string;
  confirmedRelPaths: string[];
  targets: Array<{ relPath: string; confirmed: boolean }>;
  version: number;
  changeIds: string[];
  selectionToken?: string;
}

/** apply 的返回摘要：终态 + 写入回执。 */
export interface ProposalApplySummary {
  id: string;
  status: ProposalStatus;
  writeResult: ProposalWriteResult | null;
  unappliedChangeIds?: string[];
}

/** rollback 的返回摘要：终态 + 撤回事实（未撤回过为 null）。 */
export interface ProposalRollbackSummary {
  id: string;
  status: ProposalStatus;
  rolledBack: { at: string; files: string[]; verified: boolean } | null;
}

/** iterate 的返回摘要：新版本号 + 被重算/被继承的目标清单。 */
export interface ProposalIterateSummary {
  id: string;
  version: number;
  revisedRelPaths: string[];
  inheritedRelPaths: string[];
}

/** 会话的外部依赖（环境变量、迭代策略、任务平台、生成扩展注册表与设置运行时）。 */
export interface ProjectSessionDeps {
  /** 写入模式所用环境变量（缺省 process.env；服务启动时经 StartOptions.env 传入）。 */
  env?: NodeJS.ProcessEnv;
  /** 讨论迭代策略（缺省模拟剧本策略）。 */
  iterateStrategy?: IterateStrategy;
  /** 生成平台（E7；缺省由动态生成扩展注册表按设置实时选择）。 */
  generationPlatform?: GenerationPlatform;
  /** 可选注入即梦 CLI Runner（测试用本地桩脚本或模拟调用器）。 */
  dreaminaRunner?: DreaminaCliRunner;
  /** 可选注入即梦平台实例。 */
  dreaminaPlatform?: DreaminaGenerationPlatform;
  /** 可选注入外部构建好的生成扩展注册表。 */
  generationExtension?: GenerationExtensionRegistry;
  /** 生成轮询间隔毫秒数（测试加速用）。 */
  generationPollIntervalMs?: number;
  /** 剪映草稿生成器（E8 导出任务用；缺省真跑 tasks/jianying-draft-runner.ts，测试注入受控假实现）。 */
  exportDraftGenerator?: ExportDraftGenerator;
  /**
   * 本机设置运行时（缺省建内存运行时——不读也不写真实应用数据目录，
   * 磁盘运行时由服务启动方经 StartOptions.settings 注入）。
   */
  settings?: SettingsRuntime;
  /** 项目文件外部变更回调（模块 2D：供桌面主进程或子进程转发至渲染层）。 */
  onProjectEvent?: (event: ProjectFilesChangedEvent) => void;
  /** 显式控制是否启用原生 fs.watch 文件监听（默认在提供 onProjectEvent 时自动启用）。 */
  enableWatcher?: boolean;
}

/** open 成功后返回给前端的项目摘要：格式、内容树导航与两张总表入口。 */
export interface OpenProjectSummary {
  projectName: string;
  projectRoot: string;
  /** 正文读取模式（统一为 content-tree）。 */
  mode: "content-tree";
  /** 项目声明的内容格式版本；未声明为 null。 */
  formatVersion: number | null;
  /** 内容树目录（03_分镜与镜头/）是否存在。 */
  contentRootExists: boolean;
  /** 两张总表入口（相对路径 + 文件是否真实存在；content-tree 模式才有）。 */
  overviewTables: { shotOverview?: MaterialFileEntry; storyboardOverview?: MaterialFileEntry };
  /** 内容树导航数据：场/镜头组/镜头树（组内镜头行带展示名与待处理数）。 */
  scenes: SceneNode[];
  /** 镜头总数。 */
  shotCount: number;
}

/** 会话级项目状态：打开 → 只读快照 + 提案持久层 + 任务层。所有失败一律结构化，不抛裸异常。 */
export interface ProjectSession {
  readonly structureEditor: StructureEditor | null;
  /** 当前数据源；null 表示尚未成功打开过项目。 */
  readonly dataSource: CliProjectDataSource | null;
  /** 任务层管理器（打开项目时创建并重放该项目的任务记录）；未打开为 null。 */
  readonly tasks: TaskManager | null;
  /** 文件提案仓（.cranefilm/proposals/{pending,handled}）；未打开为 null。 */
  readonly proposalStore: ProposalStore | null;
  /** 会话日志发射器（.cranefilm/session-events.jsonl；未打开为 null）。 */
  readonly sessionLog: SessionLog | null;
  /** 本机设置运行时。 */
  readonly settings: SettingsRuntime;
  /** V6-M5 动态生成扩展注册表（实时读取设置开关，免重启切换即梦 / LibTV / Mock）。 */
  readonly generationExtension: GenerationExtensionRegistry;
  /** 写入模式（动态读设置运行时：设置页保存值 → 环境变量 → 缺省审批档）。 */
  readonly writeMode: WriteMode;
  /** 写入档位与来源（GET /api/settings/write-mode 的数据源；只读）。 */
  readonly writeModeInfo: ProjectWriteModeInfo;
  /** 项目互斥锁是否已在运行期间丢失（如休眠后被其他窗口接管）。 */
  readonly lockLost?: boolean;
  /** 打开项目（入参必须先经 openProjectInputSchema 校验）。成功后替换先前打开的项目并持有 .cranefilm/project.lock。 */
  openProject(projectPath: string, options?: OpenProjectOptions): Promise<StructuredToolResult<OpenProjectSummary>>;
  /** 关闭当前项目会话并释放项目互斥锁（幂等）。 */
  close(): Promise<void>;
  /** 系统休眠唤醒后刷新项目锁心跳与任务调度定时器。 */
  refreshAfterResume?(): Promise<void>;
  /** 项目概览。 */
  overview(): Promise<StructuredToolResult<ProjectOverview>>;
  /** 单镜头上下文。 */
  shotContext(shotId: string): Promise<StructuredToolResult<ShotContext>>;
  /** 媒体状态。 */
  mediaStatus(query: { shotId?: string }): Promise<StructuredToolResult<MediaStatus>>;
  /** 单镜头媒体候选清单（E9，GET /api/media/assets）：材料页媒体状态区的数据源。 */
  mediaAssets(shotId: string): Promise<StructuredToolResult<MediaAssetsView>>;
  /**
   * 人工审核标记（E9，POST /api/media/review）：写回素材记录 → 重建快照 →
   * 返回更新后的候选视图与该镜头刷新后的媒体汇总。
   */
  mediaReview(input: MediaReviewInput): Promise<StructuredToolResult<MediaReviewSummary>>;
  /**
   * 桌面 V1 审核屏读取面（GET /api/review/queue）：全项目待审汇总。纯只读零写入。
   */
  reviewQueue(): Promise<StructuredToolResult<ReviewQueueView>>;
  /**
   * 「选为选用版本」（POST /api/media/select）：写回素材记录 → 重建快照 → 返回更新后的候选视图。
   */
  mediaSelect(input: MediaSelectInput): Promise<StructuredToolResult<MediaSelectSummary>>;
  /** 拒绝待确认提案：迁 已处理/。 */
  rejectProposal(id: string): Promise<StructuredToolResult<{ id: string; status: ProposalStatus; handledRelPath: string; deletedMemoryIds: string[] }>>;
  /** 提案详情：完整记录 + 逐文件对磁盘现状的行级 diff；fromVersion 给出时附版本对比。 */
  proposalDetail(id: string, options?: { fromVersion?: number }): Promise<StructuredToolResult<ProposalDetail>>;
  /** 逐文件确认（E5）：回填 confirmation；全勾/部分勾/全不勾都合法；未知 relPath 结构化拒绝。 */
  confirmProposal(id: string, input: string[] | ProposalSelectionInput): Promise<StructuredToolResult<ProposalConfirmSummary>>;
  /** 应用提案（E5）：触发写入执行器。 */
  applyProposal(id: string, options?: ProposalApplyInput): Promise<StructuredToolResult<ProposalApplySummary>>;
  /** 撤回写入（E5）：按备份回写 + 哈希重验；已写入（archived）与部分失败（pending）且有备份的提案可撤。 */
  rollbackProposal(id: string): Promise<StructuredToolResult<ProposalRollbackSummary>>;
  /** 追加讨论（E5）：评论进 discussion 流水；targetRelPath 给出时须是本提案目标。 */
  addProposalComment(
    id: string,
    input: { text: string; targetRelPath?: string },
  ): Promise<StructuredToolResult<{ id: string; discussionCount: number }>>;
  /** 讨论迭代 v2（E5）：经策略槽位消费评论出新版（同 id version+1；未评论内容继承，新版本全部确认重置）。 */
  iterateProposal(id: string, strategy?: IterateStrategy, signal?: AbortSignal): Promise<StructuredToolResult<ProposalIterateSummary>>;
  /** 重读内容树快照并返回新的项目摘要（POST /api/project/refresh；纯读取，零写入）。 */
  refreshProject(): Promise<StructuredToolResult<OpenProjectSummary>>;
  /** 待重看清单（E6，GET /api/project/recheck）：纯只读派生，零写入。 */
  recheckList(): Promise<StructuredToolResult<RecheckList>>;
  /** 桌面顺序表整表读（E8，GET /api/sequence）。 */
  getSequence(): Promise<StructuredToolResult<SequenceTableView>>;
  /** 桌面顺序表整表写（E8，PUT /api/sequence）。 */
  putSequence(input: SequencePutInput, guard?: { expectedFingerprint: string | null }): Promise<StructuredToolResult<SequenceTableView>>;
  /** 触发导出任务。 */
  triggerExport?(input?: ExportInput): Promise<StructuredToolResult<TaskView>>;
}

/** 会话尚未打开项目时的统一结构化错误（读端点与任务端点共用）。 */
export function notOpenError(): { ok: false; error: { code: string; message: string } } {
  return { ok: false, error: { code: "not-open", message: "还没有打开项目：请先调用 POST /api/project/open 提供项目路径。" } };
}

/** 从快照提取 open 端点的摘要（格式、内容树、总表入口）。 */
function summaryOf(dataSource: CliProjectDataSource): OpenProjectSummary {
  const snapshot = dataSource.snapshot;
  return {
    projectName: snapshot.projectName,
    projectRoot: snapshot.projectRoot,
    mode: snapshot.mode === "content-tree" ? "content-tree" : "content-tree",
    formatVersion: snapshot.formatVersion,
    contentRootExists: snapshot.contentRootExists,
    overviewTables: { ...snapshot.overviewTables },
    scenes: snapshot.scenes,
    shotCount: snapshot.shots.length,
  };
}

/** 未知错误的字符串化（事件载荷要求可结构化克隆）。 */
function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 提案单个目标对磁盘现状算行级 diff（详情端点用；锚点失配折叠为结构化 diffStatus，不抛异常）。 */
async function diffTargetAgainstDisk(projectRoot: string, target: ProposalTarget): Promise<ProposalTargetDiff> {
  const resolved = safeResolveProjectPath(projectRoot, target.relPath);
  if (resolved.ok === false) {
    return { relPath: target.relPath, diffStatus: "path-refused", message: resolved.reason };
  }
  const mode = target.mode ?? "edit";
  let content: string;
  try {
    content = await readFile(resolved.absolutePath, "utf8");
  } catch (error: unknown) {
    const code = (error as { code?: string })?.code;
    if (mode === "create" && code === "ENOENT") {
      content = "";
    } else {
      return {
        relPath: target.relPath,
        diffStatus: code === "ENOENT" ? "file-missing" : "read-failed",
        message: `目标文件读取失败：${target.relPath}（${error instanceof Error ? error.message : String(error)}）。`,
      };
    }
  }
  const location = locateAnchor(content, target.anchor.oldText, target.newText, target.relPath, mode);
  if (location.ok === false) {
    return { relPath: target.relPath, diffStatus: location.issue.code, message: location.issue.message };
  }
  const proposed = buildProposedContent(content, target.anchor.oldText, target.newText, mode);
  const entries = computeLineDiff(content, proposed);
  const summary = summarizeLineDiff(entries);
  return {
    relPath: target.relPath,
    diffStatus: "ok",
    added: summary.added,
    removed: summary.removed,
    context: summary.context,
    entries,
  };
}

/** 用差异引擎比较两版提案的目标改法（按 relPath 对齐；added/removed 条目排在末尾）。 */
function compareProposalVersions(oldRecord: ProposalRecord, current: ProposalRecord): ProposalVersionCompare {
  const oldByRelPath = new Map(oldRecord.targets.map((target) => [target.relPath, target]));
  const currentRelPaths = new Set(current.targets.map((target) => target.relPath));
  const targets: ProposalVersionCompareEntry[] = [];
  for (const target of current.targets) {
    const old = oldByRelPath.get(target.relPath);
    if (old === undefined) {
      targets.push({ relPath: target.relPath, change: "added" });
      continue;
    }
    if (old.anchor.oldText === target.anchor.oldText && old.newText === target.newText) {
      targets.push({ relPath: target.relPath, change: "unchanged" });
      continue;
    }
    const entries = computeLineDiff(old.newText, target.newText);
    const summary = summarizeLineDiff(entries);
    targets.push({
      relPath: target.relPath,
      change: "changed",
      added: summary.added,
      removed: summary.removed,
      context: summary.context,
      entries,
    });
  }
  for (const old of oldRecord.targets) {
    if (currentRelPaths.has(old.relPath) === false) {
      targets.push({ relPath: old.relPath, change: "removed" });
    }
  }
  return { from: oldRecord.version, to: current.version, targets };
}

/** 创建空的会话（服务无状态默认）。 */
export function createProjectSession(deps: ProjectSessionDeps = {}): ProjectSession {
  let dataSource: CliProjectDataSource | null = null;
  let structureEditor: StructureEditor | null = null;
  let tasks: TaskManager | null = null;
  let proposalStore: ProposalStore | null = null;
  // E6：会话日志发射器（打开项目时创建；首事件才落文件）。
  let sessionLog: SessionLog | null = null;
  let projectLock: ProjectLockHandle | null = null;
  let projectLockLost = false;
  let projectWatcher: ProjectWatcherHandle | null = null;
  let sessionClosed = false;
  const shouldWatchProject = deps.enableWatcher ?? deps.onProjectEvent !== undefined;

  let watcherRebuildPromise: Promise<void> | null = null;
  let watcherRebuildDirty = false;

  const ensureWatcherSnapshotFresh = async (source: CliProjectDataSource, expectedRoot: string): Promise<void> => {
    while (watcherRebuildPromise !== null) {
      watcherRebuildDirty = true;
      await watcherRebuildPromise;
      if (!watcherRebuildDirty) return;
    }
    const runLoop = (async () => {
      do {
        watcherRebuildDirty = false;
        if (sessionClosed || dataSource !== source || dataSource.snapshot.projectRoot !== expectedRoot) {
          return;
        }
        await rebuildFreshAfterWrite(source).catch(() => undefined);
      } while (
        watcherRebuildDirty
        && !sessionClosed
        && dataSource === source
        && dataSource.snapshot.projectRoot === expectedRoot
      );
    })();
    watcherRebuildPromise = runLoop;
    try {
      await runLoop;
    } finally {
      if (watcherRebuildPromise === runLoop) {
        watcherRebuildPromise = null;
      }
    }
  };

  const stopProjectWatcher = (): void => {
    watcherRebuildDirty = false;
    if (projectWatcher !== null) {
      const active = projectWatcher;
      projectWatcher = null;
      active.close();
    }
  };

  const startProjectWatcher = (projectRoot: string): void => {
    stopProjectWatcher();
    if (!shouldWatchProject) return;
    projectWatcher = createProjectWatcher({
      projectRoot,
      onChange: (event) => {
        if (sessionClosed || dataSource?.snapshot.projectRoot !== projectRoot) return;
        if (
          event.categories.includes("review-queue") ||
          event.categories.includes("annotations") ||
          event.categories.includes("baseline") ||
          event.categories.includes("content") ||
          event.categories.includes("config")
        ) {
          invalidateExternalReviewCache(projectRoot);
        }
        const emitEvent = (): void => {
          if (sessionClosed || dataSource?.snapshot.projectRoot !== projectRoot) return;
          try {
            deps.onProjectEvent?.(event);
          } catch {
            // 上游事件转发失败绝不影响项目会话
          }
        };
        const needsSnapshotRebuild =
          event.categories.includes("content") ||
          event.categories.includes("config") ||
          event.categories.includes("media");
        const activeSource = dataSource;
        if (needsSnapshotRebuild && activeSource !== null) {
          void ensureWatcherSnapshotFresh(activeSource, projectRoot).then(() => {
            emitEvent();
          });
          return;
        }
        emitEvent();
      },
    });
  };
  let lifecycleQueue: Promise<unknown> = Promise.resolve();
  const runLifecycle = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = lifecycleQueue.then(operation, operation);
    lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const settings = deps.settings ?? createSettingsRuntime({ directory: null, env: deps.env });
  const generationExtension =
    deps.generationExtension
    ?? createGenerationExtensionRegistry({
      settings,
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.dreaminaRunner === undefined ? {} : { dreaminaRunner: deps.dreaminaRunner }),
      ...(deps.dreaminaPlatform === undefined ? {} : { dreaminaPlatform: deps.dreaminaPlatform }),
      getProjectContext: () => ({
        projectRoot: dataSource?.snapshot.projectRoot ?? null,
        tasks,
      }),
    });
  // E5：讨论迭代策略槽位。
  const iterateStrategy = deps.iterateStrategy ?? createSimulatedIterateStrategy();

  // F-P1-54：同一数据源的并发 rebuild() 单飞合并（只读聚合共享在途重建；写后刷新先等在途结束再重跑一次确保新鲜度）。
  const inFlightRebuildBySource = new WeakMap<CliProjectDataSource, Promise<void>>();

  function wrapSingleFlightRebuild(source: CliProjectDataSource): CliProjectDataSource {
    const rawRebuild = source.rebuild.bind(source);
    source.rebuild = (): Promise<void> => {
      const existing = inFlightRebuildBySource.get(source);
      if (existing !== undefined) {
        return existing;
      }
      const promise = rawRebuild().finally(() => {
        if (inFlightRebuildBySource.get(source) === promise) {
          inFlightRebuildBySource.delete(source);
        }
      });
      inFlightRebuildBySource.set(source, promise);
      return promise;
    };
    return source;
  }

  async function rebuildFreshAfterWrite(source: CliProjectDataSource): Promise<void> {
    const existing = inFlightRebuildBySource.get(source);
    if (existing !== undefined) {
      await existing.catch(() => undefined);
    }
    await source.rebuild();
  }

  async function runMediaSelect(input: MediaSelectInput): Promise<StructuredToolResult<MediaSelectSummary>> {
    const blocked = readonlyWriteGuard();
    if (blocked !== null) return blocked;
    const source = dataSource;
    const activeTasks = tasks;
    if (source === null) return notOpenError();
    const outcome = await applyMediaSelection(source.snapshot.projectRoot, input);
    if (outcome.ok === false) {
      await rebuildFreshAfterWrite(source).catch(() => undefined);
      return { ok: false, error: { code: outcome.code, message: outcome.message } };
    }
    // 快照重建（纯读取）：审核屏重拉汇总时立即反映新选用态（与 mediaReview 同一模式）。
    try {
      await rebuildFreshAfterWrite(source);
    } catch {
      /* 选定已落盘，重建失败不吞掉事实：回执仍带更新后的候选视图。 */
    }
    if (activeTasks !== null && activeTasks === tasks && !sessionClosed) {
      await activeTasks.pauseStaleBatchTasks?.("镜头候选定版已变更，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
    }
    return { ok: true, data: { candidate: outcome.data } };
  }

  async function runTriggerExport(input?: ExportInput): Promise<StructuredToolResult<TaskView>> {
    const blocked = readonlyWriteGuard();
    if (blocked !== null) return blocked;
    const manager = tasks;
    if (manager === null || dataSource === null) return notOpenError();
    return manager.triggerExport(input);
  }

  /** 结构化包装 store.get 的读取失败（记录内容不合法等）。 */
  async function readProposal(id: string, store: ProposalStore | null = proposalStore): Promise<
    { ok: true; record: ProposalRecord | null } | { ok: false; code: string; message: string }
  > {
    if (store === null) return { ok: false, code: "not-open", message: notOpenError().error.message };
    try {
      return { ok: true, record: await store.get(id) };
    } catch (error: unknown) {
      return {
        ok: false,
        code: "proposal-invalid",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** apply 的会话侧核心（端点与直写档自动收尾共用）。 */
  async function readRefreshed<T>(source: CliProjectDataSource, read: () => T): Promise<StructuredToolResult<T>> {
    try {
      await source.rebuild();
      return foldDataSourceError(read);
    } catch (error: unknown) {
      return { ok: false, error: { code: "project-refresh-failed", message: `项目重新读取失败：${errorToMessage(error)}` } };
    }
  }

  function readonlyWriteGuard(): { ok: false; error: { code: string; message: string } } | null {
    if (settings.writeMode() === "readonly") {
      return {
        ok: false,
        error: {
          code: "write-mode-readonly",
          message: "当前处于只读保护模式，已禁止修改、确认、写入或生成；请在界面右上角或设置页切换模式后再试。",
        },
      };
    }
    if (projectLockLost || projectLock?.lost === true) {
      return {
        ok: false,
        error: {
          code: "project-lock-lost",
          message: "当前窗口已失去项目占用锁（可能因系统休眠或被其他窗口接管），已阻止写入以防覆盖冲突，请重新打开项目后再操作。",
        },
      };
    }
    return null;
  }

  async function applyProposalInternal(
    id: string,
    options?: ProposalApplyInput,
  ): Promise<StructuredToolResult<ProposalApplySummary>> {
    const blocked = readonlyWriteGuard();
    if (blocked !== null) return blocked;
    const store = proposalStore;
    const source = dataSource;
    const activeSessionLog = sessionLog;
    const activeTasks = tasks;
    if (store === null || source === null) return notOpenError();
    const auto = options?.auto === true;
    const read = await readProposal(id, store);
    if (read.ok === false) return { ok: false, error: { code: read.code, message: read.message } };
    if (read.record === null) {
      return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
    }
    if (read.record.status !== "pending") {
      return {
        ok: false,
        error: {
          code: "proposal-not-pending",
          message: `提案 ${id} 当前状态为 ${read.record.status}，只有待确认中的提案可以应用写入。`,
        },
      };
    }
    if (settings.writeMode() === "direct" && auto === false) {
      // 直写档：无待拍板项的提案由落盘自动应用，手动 apply 幂等拒绝；
      // 带待拍板项的提案任何档位都强制审批——确认后手动 apply 是它唯一的写入通道。
      const needsDecision = read.record.requirements.conflicts.some((conflict) => conflict.needsDecision);
      if (needsDecision === false && read.record.selection === undefined) {
        return {
          ok: false,
          error: {
            code: "manual-apply-not-allowed",
            message:
              "当前为直写档（信任档）：无待拍板项的提案在落盘后自动应用，手动 apply 不生效；" +
              "带待拍板项的提案请先逐文件确认后再应用。",
          },
        };
      }
    }
    if (auto === false && read.record.selection === undefined && read.record.targets.every((target) => target.confirmation.confirmed === false)) {
      return {
        ok: false,
        error: {
          code: "no-confirmed-targets",
          message: "审批档要求至少确认一个待写目标（POST /api/proposals/<id>/confirm）；全不勾则不应用。",
        },
      };
    }
    const outcome = await executeProposalWrite(
      {
        projectRoot: source.snapshot.projectRoot,
        store,
        onEvent: (event) => {
          if (activeSessionLog !== null && activeSessionLog === sessionLog && !sessionClosed) {
            activeSessionLog.emit(event);
          }
        },
      },
      read.record,
      { ...options, auto },
    );
    // E6 会话日志：应用动作的生命周期事实（write.* 物理事实已由执行器经 onEvent 落日志）。
    if (activeSessionLog !== null && activeSessionLog === sessionLog && !sessionClosed) {
      activeSessionLog.emit({
        type: "proposal.applied",
        proposalId: id,
        status: outcome.ok === true ? "written" : ((outcome.record.writeResult?.status ?? "failed") as "failed" | "conflict"),
        ...(auto ? { autoApplied: true } : {}),
      });
    }
    if (outcome.ok === true) {
      if (activeTasks !== null && activeTasks === tasks && !sessionClosed) {
        await activeTasks.pauseStaleBatchTasks?.("上游提案已应用，待发单生成任务已暂停等待重新确认")?.catch(() => 0);
      }
      return {
        ok: true,
        data: { id: outcome.record.id, status: outcome.record.status, writeResult: outcome.record.writeResult, unappliedChangeIds: selectedProposalTargets(outcome.record, auto).unappliedChangeIds },
      };
    }
    return { ok: false, error: { code: outcome.code, message: outcome.message } };
  }

  /** 移除旧直写收尾自动应用（B2-A 直写档由 submit_text_changes / propose_structure_change 即时落盘快照执行）。 */

  return {
    get dataSource(): CliProjectDataSource | null {
      return dataSource;
    },
    get tasks(): TaskManager | null {
      return tasks;
    },
    get proposalStore(): ProposalStore | null {
      return proposalStore;
    },
    get sessionLog(): SessionLog | null {
      return sessionLog;
    },
    get structureEditor(): StructureEditor | null {
      return structureEditor;
    },
    get settings(): SettingsRuntime {
      return settings;
    },
    get generationExtension(): GenerationExtensionRegistry {
      return generationExtension;
    },
    get writeMode(): WriteMode {
      return settings.writeMode();
    },
    get writeModeInfo(): ProjectWriteModeInfo {
      const info = settings.writeModeInfo();
      return {
        mode: info.value,
        source: info.source,
        envVar: info.envVar,
        ...(info.envValue === null ? {} : { envValue: info.envValue }),
      };
    },
    get lockLost(): boolean {
      return projectLockLost || projectLock?.lost === true;
    },
    async openProject(projectPath: string, options?: OpenProjectOptions): Promise<StructuredToolResult<OpenProjectSummary>> {
      return runLifecycle(async () => {
      if (sessionClosed) {
        return { ok: false, error: { code: "session-closed", message: "当前会话已关闭，无法再打开项目。" } };
      }
      let opened: CliProjectDataSource;
      try {
        opened = await createCliProjectDataSource(projectPath);
      } catch (error: unknown) {
        // openProject 的失败已折叠为 ProjectOpenError（code+message+hint）；其他意外同样结构化，不裸崩。
        const message = error instanceof Error ? error.message : String(error);
        const hint = typeof (error as { hint?: unknown })?.hint === "string" ? (error as { hint: string }).hint : undefined;
        const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "open-failed";
        return { ok: false, error: { code, message: hint === undefined ? message : `${message}（提示：${hint}）` } };
      }

      const nextRoot = opened.snapshot.projectRoot;
      const normalize = (value: string) => {
        let canonical: string;
        try {
          canonical = realpathSync(value);
        } catch {
          canonical = path.resolve(value);
        }
        return process.platform === "win32" ? canonical.toLowerCase() : canonical;
      };
      const sameLockedProject =
        projectLock !== null &&
        !projectLockLost &&
        !projectLock.lost &&
        dataSource !== null &&
        normalize(dataSource.snapshot.projectRoot) === normalize(nextRoot);

      let acquiredNewLock: ProjectLockHandle | null = null;
      if (!sameLockedProject) {
        let handleRef: ProjectLockHandle | null = null;
        const lockResult = await acquireProjectLock(nextRoot, {
          ...(options?.takeoverStaleLock === undefined ? {} : { takeoverStaleLock: options.takeoverStaleLock }),
          onLockLost: () => {
            if (!sessionClosed && handleRef !== null && projectLock === handleRef) {
              projectLockLost = true;
            }
          },
        });
        if (!lockResult.ok) {
          return {
            ok: false,
            error: {
              code: lockResult.status === "active-lock" ? "project-locked-active" : "project-locked-stale",
              message:
                lockResult.status === "active-lock"
                  ? "这个项目已在另一个窗口或进程中打开，为避免同时修改冲突，当前窗口无法重复打开。请先关闭那边后再重试。"
                  : "检测到上次异常退出残留的项目占用锁（超过 30 秒未更新），可以确认接管锁后继续打开。",
            },
          };
        }
        handleRef = lockResult.handle;
        acquiredNewLock = lockResult.handle;
      }

      if (!sameLockedProject) {
        const previousRoot = dataSource?.snapshot.projectRoot ?? null;
        if (previousRoot !== null) {
          clearSettingRenamePreviewCache(previousRoot);
        }
        stopProjectWatcher();
        const oldTasks = tasks;
        tasks = null;
        await oldTasks?.close().catch(() => undefined);
        if (projectLock !== null) {
          await sessionLog?.flush().catch(() => undefined);
          const oldLock = projectLock;
          projectLock = null;
          await oldLock.release().catch(() => undefined);
        }
      } else if (tasks !== null) {
        const oldTasks = tasks;
        tasks = null;
        await oldTasks.close().catch(() => undefined);
      }
      if (acquiredNewLock !== null) {
        projectLock = acquiredNewLock;
        projectLockLost = false;
      }

      try {
        dataSource = wrapSingleFlightRebuild(opened);
        structureEditor = createStructureEditor(opened.snapshot.projectRoot);
        proposalStore = createFileProposalStore(opened.snapshot.projectRoot);
        // 会话日志：打开项目即建发射器（首事件才落文件，零写入纪律不变）。
        sessionLog = createSessionLog(opened.snapshot.projectRoot);
        // E6 恢复补强：崩溃可能让提案停在 applying（写入中断）。流转表允许 applying → pending，
        // 打开项目即扫描回退并补标志，让提案恢复可操作（确认/应用/评论/迭代/拒绝）。
        try {
          const pendingRecords = await proposalStore.listPending();
          for (const stuck of pendingRecords) {
            if (stuck.status !== "applying") continue;
            try {
              await proposalStore.transition(stuck.id, "pending");
              await proposalStore.update(stuck.id, (rec) => ({
                ...rec,
                flags: rec.flags.includes("recovered-from-applying")
                  ? rec.flags
                  : [...rec.flags, "recovered-from-applying"],
              }));
            } catch {
              /* 单条恢复失败不阻断打开 */
            }
          }
        } catch {
          /* 扫描失败不阻断打开 */
        }
        try {
          tasks = await createTaskManager({
            projectRoot: opened.snapshot.projectRoot,
            ...(deps.generationPlatform === undefined ? {} : { generationPlatform: deps.generationPlatform }),
            ...(deps.generationPlatform !== undefined
              ? {}
              : {
                  dreaminaPlatform: generationExtension.getDreaminaPlatform(),
                  libtvPlatform: generationExtension.getLibTvPlatform(),
                  mockPlatform: generationExtension.getMockPlatform(),
                }),
            ...(deps.generationPollIntervalMs === undefined ? {} : { generationPollIntervalMs: deps.generationPollIntervalMs }),
            ...(deps.exportDraftGenerator === undefined ? {} : { exportDraftGenerator: deps.exportDraftGenerator }),
            globalConcurrencyLimit: () => settings.generationConcurrency(),
            settings,
          });
        } catch (error: unknown) {
          console.warn("[session] 任务管理器初始化异常：", error instanceof Error ? error.message : String(error));
          tasks = null;
        }
      } catch (error: unknown) {
        stopProjectWatcher();
        dataSource = null;
        structureEditor = null;
        proposalStore = null;
        sessionLog = null;
        tasks = null;
        if (projectLock !== null) {
          const lockToRelease = projectLock;
          projectLock = null;
          await lockToRelease.release().catch(() => undefined);
        }
        return {
          ok: false,
          error: { code: "open-failed", message: `打开项目初始化失败：${errorToMessage(error)}` },
        };
      }
      if (!sameLockedProject || projectWatcher === null || !projectWatcher.active) {
        startProjectWatcher(opened.snapshot.projectRoot);
      }
      return { ok: true, data: summaryOf(opened) };
      });
    },
    async close(): Promise<void> {
      return runLifecycle(async () => {
        sessionClosed = true;
        const previousRoot = dataSource?.snapshot.projectRoot ?? null;
        if (previousRoot !== null) {
          clearSettingRenamePreviewCache(previousRoot);
        }
        stopProjectWatcher();
        const activeTasks = tasks;
        tasks = null;
        await activeTasks?.close().catch(() => undefined);
        await sessionLog?.flush().catch(() => undefined);
        if (projectLock !== null) {
          const lock = projectLock;
          projectLock = null;
          projectLockLost = false;
          await lock.release().catch(() => undefined);
        }
        dataSource = null;
        structureEditor = null;
        proposalStore = null;
        sessionLog = null;
      });
    },
    async refreshAfterResume(): Promise<void> {
      if (projectLock !== null) {
        await projectLock.refreshHeartbeat().catch(() => undefined);
        if (projectLock.lost) {
          projectLockLost = true;
        }
      }
      tasks?.refreshTimersOnResume?.();
    },
    async overview(): Promise<StructuredToolResult<ProjectOverview>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      return readRefreshed(source, () => source.getOverview());
    },
    async shotContext(shotId: string): Promise<StructuredToolResult<ShotContext>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      return foldDataSourceError(() => source.getShotContext(shotId));
    },
    async mediaStatus(query: { shotId?: string }): Promise<StructuredToolResult<MediaStatus>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      return readRefreshed(source, () => source.getMediaStatus(query));
    },
    async mediaAssets(shotId: string): Promise<StructuredToolResult<MediaAssetsView>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      return readRefreshed(source, () => source.getMediaAssets(shotId));
    },
    async mediaReview(input: MediaReviewInput): Promise<StructuredToolResult<MediaReviewSummary>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const source = dataSource;
      if (source === null) return notOpenError();
      const outcome = await applyMediaReview(source.snapshot.projectRoot, input);
      if (outcome.ok === false) {
        await rebuildFreshAfterWrite(source).catch(() => undefined);
        return { ok: false, error: { code: outcome.code, message: outcome.message } };
      }
      // 快照重建（纯读取）：media-status / 材料页媒体状态区立即反映新状态，不必等下一次 refresh。
      try {
        await rebuildFreshAfterWrite(source);
      } catch (error: unknown) {
        // 标记已落盘，重建失败不吞掉标记事实：回执仍带更新后的候选视图，汇总回落空值并如实说明。
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: true,
          data: {
            candidate: outcome.data,
            media: {
              ...emptyMediaSummary(),
              pending: [`快照重建失败，媒体汇总暂不可用：${message}`],
            },
          },
        };
      }
      const shotSummary: MediaStatusSummary | undefined = source.snapshot.media.byShot.get(
        canonicalMediaObjectId(input.shotId),
      );
      return {
        ok: true,
        data: {
          candidate: outcome.data,
          media: shotSummary ?? emptyMediaSummary(),
        },
      };
    },
    async reviewQueue(): Promise<StructuredToolResult<ReviewQueueView>> {
      const store = proposalStore;
      const source = dataSource;
      if (store === null || source === null) return notOpenError();
      try {
        await source.rebuild();
        const view = await buildReviewQueueView({
          projectRoot: source.snapshot.projectRoot,
          listPendingProposals: () => store.listPending(),
          directory: reviewShotDirectoryOf(source.snapshot.scenes, source.snapshot.shots),
        });
        return { ok: true, data: view };
      } catch (error: unknown) {
        return {
          ok: false,
          error: {
            code: "review-queue-failed",
            message: `待审汇总读取失败：${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
    },
    mediaSelect(input: MediaSelectInput): Promise<StructuredToolResult<MediaSelectSummary>> {
      return runMediaSelect(input);
    },
    async rejectProposal(
      id: string,
    ): Promise<StructuredToolResult<{ id: string; status: ProposalStatus; handledRelPath: string; deletedMemoryIds: string[] }>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const store = proposalStore;
      const activeSessionLog = sessionLog;
      if (store === null || dataSource === null) return notOpenError();
      const projectRoot = dataSource.snapshot.projectRoot;
      const transitioned = await withProjectWriteLock(projectRoot, async (): Promise<
        StructuredToolResult<{ id: string; status: ProposalStatus; handledRelPath: string }>
      > => {
        try {
          const record = await store.get(id);
          if (record === null) {
            return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
          }
          if (record.status !== "pending") {
            return {
              ok: false,
              error: { code: "proposal-not-pending", message: `提案 ${id} 当前状态为 ${record.status}，只有待确认中的提案可以拒绝。` },
            };
          }
          await store.transition(id, "archived");
          return {
            ok: true,
            data: {
              id,
              status: "archived",
              handledRelPath: path.posix.join(AVW_PROPOSALS_HANDLED_REL_DIR, proposalFileName(id)),
            },
          };
        } catch (error: unknown) {
          const code = (error as { code?: string })?.code;
          return {
            ok: false,
            error: {
              code: typeof code === "string" && code !== "" ? `proposal-${code}` : "proposal-error",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
      if (!transitioned.ok) return transitioned;
      if (activeSessionLog !== null && activeSessionLog === sessionLog && !sessionClosed) {
        activeSessionLog.emit({ type: "proposal.rejected", proposalId: id });
      }
      return {
        ok: true,
        data: {
          ...transitioned.data,
          deletedMemoryIds: [],
        },
      };
    },
    async proposalDetail(
      id: string,
      options?: { fromVersion?: number },
    ): Promise<StructuredToolResult<ProposalDetail>> {
      const store = proposalStore;
      const source = dataSource;
      if (store === null || source === null) return notOpenError();
      const read = await readProposal(id, store);
      if (read.ok === false) {
        return { ok: false, error: { code: read.code, message: read.message } };
      }
      const record = read.record;
      if (record === null) {
        return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
      }
      const projectRoot = source.snapshot.projectRoot;
      const targetDiffs: ProposalTargetDiff[] = [];
      for (const target of record.targets) {
        targetDiffs.push(await diffTargetAgainstDisk(projectRoot, target));
      }
      const changes = proposalChanges(record);
      const detail: ProposalDetail = {
        record,
        targetDiffs,
        changes,
        selection: proposalSelection(record, changes),
        ...(record.writeResult?.status === "written"
          ? { unappliedChangeIds: selectedProposalTargets(record, record.writeResult.autoApplied).unappliedChangeIds }
          : {}),
      };
      // E5：?from=vN 版本对比（同 id 历史版本快照 vs 当前版，用差异引擎标出变化）。
      if (options?.fromVersion !== undefined) {
        const fromVersion = options.fromVersion;
        let oldRecord: ProposalRecord;
        if (fromVersion === record.version) {
          oldRecord = record;
        } else {
          const snapshotPath = path.join(
            proposalAttachmentRoot(projectRoot, record.id, record.status),
            proposalVersionsSubdirectory,
            `v${fromVersion}.proposal.json`,
          );
          let raw: string;
          try {
            raw = await readFile(snapshotPath, "utf8");
          } catch {
            return {
              ok: false,
              error: { code: "version-not-found", message: `提案 ${record.id} 没有版本 v${fromVersion} 的快照。` },
            };
          }
          let parsedOld: ProposalRecord;
          try {
            const parsed = proposalRecordSchema.safeParse(JSON.parse(raw));
            if (parsed.success === false) {
              return {
                ok: false,
                error: { code: "version-invalid", message: `版本 v${fromVersion} 的快照内容不合法。` },
              };
            }
            parsedOld = parsed.data as ProposalRecord;
          } catch {
            return {
              ok: false,
              error: { code: "version-invalid", message: `版本 v${fromVersion} 的快照不是合法 JSON。` },
            };
          }
          oldRecord = parsedOld;
        }
        return {
          ok: true,
          data: { ...detail, versionCompare: compareProposalVersions(oldRecord, record) },
        };
      }
      return { ok: true, data: detail };
    },
    async confirmProposal(id: string, input: string[] | ProposalSelectionInput): Promise<StructuredToolResult<ProposalConfirmSummary>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const store = proposalStore;
      const source = dataSource;
      const activeSessionLog = sessionLog;
      if (store === null || source === null) return notOpenError();
      return withProjectWriteLock(source.snapshot.projectRoot, async () => {
        const read = await readProposal(id, store);
        if (read.ok === false) return { ok: false, error: { code: read.code, message: read.message } };
        const record = read.record;
        if (record === null) {
          return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
        }
        if (record.status !== "pending") {
          return {
            ok: false,
            error: {
              code: "proposal-not-pending",
              message: `提案 ${id} 当前状态为 ${record.status}，只有待确认中的提案可以确认。`,
            },
          };
        }
        const wholeFileInput = Array.isArray(input);
        if (wholeFileInput && record.selection !== undefined) {
          return { ok: false, error: { code: "selection-protected", message: "已有逐处选择，请携带当前版本和明确的改动列表替换，旧整文件入口不能覆盖。" } };
        }
        if (!wholeFileInput && input.version !== record.version) {
          return { ok: false, error: { code: "proposal-version-stale", message: "提案版本已变化，请重新查看并确认。" } };
        }
        const changes = proposalChanges(record);
        const requested = new Set(wholeFileInput ? input : input.changeIds);
        const unknown = [...requested].filter((value) => wholeFileInput
          ? !record.targets.some((target) => target.relPath === value)
          : !changes.some((change) => change.changeId === value));
        if (unknown.length > 0) {
          return {
            ok: false,
            error: { code: wholeFileInput ? "unknown-target" : "unknown-change", message: `以下选择不在本提案当前版本中：${unknown.join("、")}。` },
          };
        }
        const confirmedAt = new Date().toISOString();
        const changeIds = (wholeFileInput ? changes.filter((change) => requested.has(change.relPath)).map((change) => change.changeId) : [...requested]).sort();
        const selected = new Set(changeIds);
        const updated = await store.update(id, (rec) => ({
          ...rec,
          ...(wholeFileInput ? {} : { selection: { version: record.version, changeIds, at: confirmedAt } }),
          targets: rec.targets.map((target) =>
            changes.some((change) => change.relPath === target.relPath) && changes.filter((change) => change.relPath === target.relPath).every((change) => selected.has(change.changeId))
              ? { ...target, confirmation: { confirmed: true, at: confirmedAt } }
              : { ...target, confirmation: { confirmed: false, at: null } },
          ),
        }));
        const confirmedRelPaths = updated.targets.filter((target) => target.confirmation.confirmed).map((target) => target.relPath).sort();
        if (activeSessionLog !== null && activeSessionLog === sessionLog && !sessionClosed) {
          activeSessionLog.emit({ type: "proposal.confirmed", proposalId: id, confirmedRelPaths });
        }
        return {
          ok: true,
          data: {
            id,
            confirmedRelPaths,
            version: updated.version,
            changeIds,
            ...(selectionToken(updated) === undefined ? {} : { selectionToken: selectionToken(updated) }),
            targets: updated.targets.map((target) => ({
              relPath: target.relPath,
              confirmed: target.confirmation.confirmed,
            })),
          },
        };
      });
    },
    applyProposal(id: string, options?: ProposalApplyInput): Promise<StructuredToolResult<ProposalApplySummary>> {
      return applyProposalInternal(id, options);
    },
    async rollbackProposal(id: string): Promise<StructuredToolResult<ProposalRollbackSummary>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const store = proposalStore;
      const source = dataSource;
      if (store === null || source === null) return notOpenError();
      const read = await readProposal(id, store);
      if (read.ok === false) return { ok: false, error: { code: read.code, message: read.message } };
      const record = read.record;
      if (record === null) {
        return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
      }
      const outcome = await rollbackProposalWrite(
        { projectRoot: source.snapshot.projectRoot, store },
        record,
      );
      if (outcome.ok === false) {
        return { ok: false, error: { code: outcome.code, message: outcome.message } };
      }
      return {
        ok: true,
        data: {
          id: outcome.record.id,
          status: outcome.record.status,
          rolledBack: outcome.record.writeResult?.rolledBack ?? null,
        },
      };
    },
    async addProposalComment(
      id: string,
      input: { text: string; targetRelPath?: string },
    ): Promise<StructuredToolResult<{ id: string; discussionCount: number }>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const store = proposalStore;
      if (store === null || dataSource === null) return notOpenError();
      return withProjectWriteLock(dataSource!.snapshot.projectRoot, async () => {
        const read = await readProposal(id, store);
        if (read.ok === false) return { ok: false, error: { code: read.code, message: read.message } };
        const record = read.record;
        if (record === null) {
          return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
        }
        if (record.status !== "pending") {
          return {
            ok: false,
            error: {
              code: "proposal-not-pending",
              message: `提案 ${id} 当前状态为 ${record.status}，只有待确认中的提案可以追加评论。`,
            },
          };
        }
        if (
          input.targetRelPath !== undefined &&
          record.targets.some((target) => target.relPath === input.targetRelPath) === false
        ) {
          return {
            ok: false,
            error: { code: "unknown-target", message: `targetRelPath 不在本提案目标中：${input.targetRelPath}。` },
          };
        }
        const commentedAt = new Date().toISOString();
        const updated = await store.update(id, (rec) => ({
          ...rec,
          discussion: [
            ...rec.discussion,
            {
              at: commentedAt,
              text: input.text,
              ...(input.targetRelPath === undefined ? {} : { targetRelPath: input.targetRelPath }),
            },
          ],
        }));
        return { ok: true, data: { id, discussionCount: updated.discussion.length } };
      });
    },
    async iterateProposal(id: string, strategy?: IterateStrategy, signal?: AbortSignal): Promise<StructuredToolResult<ProposalIterateSummary>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const store = proposalStore;
      const source = dataSource;
      const activeSessionLog = sessionLog;
      if (store === null || source === null) return notOpenError();
      return withProjectWriteLock(source.snapshot.projectRoot, async () => {
        const read = await readProposal(id, store);
        if (read.ok === false) return { ok: false, error: { code: read.code, message: read.message } };
        const record = read.record;
        if (record === null) {
          return { ok: false, error: { code: "proposal-not-found", message: `提案不存在：${id}` } };
        }
        if (record.status !== "pending") {
          return {
            ok: false,
            error: {
              code: "proposal-not-pending",
              message: `提案 ${id} 当前状态为 ${record.status}，只有待确认中的提案可以迭代。`,
            },
          };
        }
        if (record.discussion.length === 0) {
          return {
            ok: false,
            error: { code: "no-new-comments", message: `提案 ${id} 没有新评论，无可迭代内容。` },
          };
        }
        if (signal?.aborted) {
          return { ok: false, error: { code: "chat-cancelled", message: "本轮已停止。" } };
        }
        let revisions: IterateRevision[];
        try {
          revisions = await (strategy ?? iterateStrategy)({ record, comments: record.discussion });
        } catch (error: unknown) {
          if ((error as { code?: string } | undefined)?.code === "chat-cancelled" || signal?.aborted) {
            return { ok: false, error: { code: "chat-cancelled", message: "本轮已停止。" } };
          }
          return {
            ok: false,
            error: {
              code: "iterate-failed",
              message: strategy ? "迭代策略执行失败。" : `迭代策略执行失败：${error instanceof Error ? error.message : String(error)}`,
            },
          };
        }
        if (signal?.aborted) {
          return { ok: false, error: { code: "chat-cancelled", message: "本轮已停止。" } };
        }
        // 同 relPath 多条重算取最后一条；被评论条目重算并重置确认态，未评论条目保留正文；新版本所有确认均要求复核。
        const revisionByRelPath = new Map(revisions.map((revision) => [revision.relPath, revision]));
        const knownRelPaths = new Set(record.targets.map((target) => target.relPath));
        const revisedRelPaths: string[] = [];
        for (const relPath of revisionByRelPath.keys()) {
          if (knownRelPaths.has(relPath)) revisedRelPaths.push(relPath);
        }
        const ensureActive = (): void => {
          if (!signal?.aborted) return;
          const error = new Error("本轮已停止。") as Error & { code?: string };
          error.code = "chat-cancelled";
          throw error;
        };
        // 版本快照：仅在策略成功且未中止后落盘，避免失败/取消残留孤儿快照。
        const projectRoot = source.snapshot.projectRoot;
        const snapshotPath = path.join(
          proposalAttachmentRoot(projectRoot, record.id, record.status),
          proposalVersionsSubdirectory,
          `v${record.version}.proposal.json`,
        );
        let snapshotWritten = false;
        let updated: ProposalRecord;
        try {
          ensureActive();
          await atomicWriteFile(snapshotPath, `${JSON.stringify(record, null, 2)}\n`, {
            allowedRoot: projectRoot,
            ...(signal === undefined ? {} : { signal }),
          });
          snapshotWritten = true;
          updated = await store.update(id, (rec) => {
            ensureActive();
            return {
              ...rec,
              version: rec.version + 1,
              selection: undefined,
              targets: rec.targets.map((target) => {
                const revision = revisionByRelPath.get(target.relPath);
                if (revision === undefined) return { ...target, confirmation: { confirmed: false, at: null } };
                return {
                  ...target,
                  newText: revision.newText,
                  reason: revision.reason,
                  confirmation: { confirmed: false, at: null },
                };
              }),
              discussion: [],
              flags: [...rec.flags, ...(rec.flags.includes("iterated") ? [] : ["iterated"])],
            };
          }, { beforeRename: ensureActive, ...(signal === undefined ? {} : { signal }) });
        } catch (error: unknown) {
          if (snapshotWritten) {
            await rm(snapshotPath, { force: true }).catch(() => undefined);
          }
          if ((error as { code?: string } | undefined)?.code === "chat-cancelled" || signal?.aborted) {
            return { ok: false, error: { code: "chat-cancelled", message: "本轮已停止。" } };
          }
          return {
            ok: false,
            error: {
              code: "iterate-failed",
              message: `迭代落盘失败：${error instanceof Error ? error.message : String(error)}`,
            },
          };
        }
        if (activeSessionLog !== null && activeSessionLog === sessionLog && !sessionClosed) {
          activeSessionLog.emit({ type: "proposal.iterated", proposalId: id, version: updated.version });
        }
        return {
          ok: true,
          data: {
            id,
            version: updated.version,
            revisedRelPaths: [...new Set(revisedRelPaths)].sort(),
            inheritedRelPaths: updated.targets
              .map((target) => target.relPath)
              .filter((relPath) => revisionByRelPath.has(relPath) === false)
              .sort(),
          },
        };
      });
    },
    async refreshProject(): Promise<StructuredToolResult<OpenProjectSummary>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      invalidateExternalReviewCache(source.snapshot.projectRoot);
      try {
        await rebuildFreshAfterWrite(source);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const hint = typeof (error as { hint?: unknown })?.hint === "string" ? (error as { hint: string }).hint : undefined;
        const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "refresh-failed";
        return { ok: false, error: { code, message: hint === undefined ? message : `${message}（提示：${hint}）` } };
      }
      invalidateExternalReviewCache(source.snapshot.projectRoot);
      return { ok: true, data: summaryOf(source) };
    },
    async getSequence(): Promise<StructuredToolResult<SequenceTableView>> {
      const source = dataSource;
      if (source === null) return notOpenError();
      const outcome = await buildSequenceTableView(source.snapshot.projectRoot);
      return outcome.ok ? { ok: true, data: outcome.view } : { ok: false, error: outcome.error };
    },
    async putSequence(input: SequencePutInput, guard?: { expectedFingerprint: string | null }): Promise<StructuredToolResult<SequenceTableView>> {
      const blocked = readonlyWriteGuard();
      if (blocked !== null) return blocked;
      const source = dataSource;
      if (source === null) return notOpenError();
      const outcome = await writeSequenceTable(source.snapshot.projectRoot, input, guard);
      return outcome.ok ? { ok: true, data: outcome.view } : { ok: false, error: outcome.error };
    },
    triggerExport(input?: ExportInput): Promise<StructuredToolResult<TaskView>> {
      return runTriggerExport(input);
    },
    async recheckList(): Promise<StructuredToolResult<RecheckList>> {
      const store = proposalStore;
      const source = dataSource;
      if (store === null || source === null) return notOpenError();
      try {
        const handled = await store.listHandled();
        const displayNameByShot = new Map<string, string>();
        for (const shot of source.snapshot.shots) {
          if (shot.displayName !== undefined) {
            displayNameByShot.set(shot.shotId, shot.displayName);
          }
        }
        const data = await collectProjectRecheckList(source.snapshot.projectRoot, {
          handledProposals: handled,
          displayNameByShot,
        });
        return { ok: true, data };
      } catch (error: unknown) {
        return {
          ok: false,
          error: {
            code: "recheck-failed",
            message: `待重看清单派生失败：${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
    },
  };
}
