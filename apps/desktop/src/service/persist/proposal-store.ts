// E4 —— 修订提案持久层：.cranefilm/proposals/pending/ 与 handled/ 的 JSON 提案仓（桌面自管，不写入项目根目录 工作记录/）。
// JSON 为唯一事实源；V4′ Markdown 为只读派生候选，写入原子（同目录临时文件 + fsync + rename）；
// 字段以 zod schema 读写双向校验；状态流转 pending → applying → archived（拒绝可 pending 直达 archived；
// E5 增 applying → pending：写入中途失败如实回退，已写部分保留）。
// E5 扩展：writeResult 回执合同落位（写入执行器填充）；提案附属目录 <id>/（Q8 备份 + 迭代版本快照）
// 与提案文件同目录，archived 迁移时随提案一并迁到 handled/<id>/；discussion 条目可挂目标文件。
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

const TRANSIENT_RENAME_DELAYS_MS = [20, 40, 80, 160, 320] as const;

async function renameWithTransientRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!isTransient || attempt >= TRANSIENT_RENAME_DELAYS_MS.length) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, TRANSIENT_RENAME_DELAYS_MS[attempt]!));
    }
  }
}

import { z } from "zod";
import type { ContentMode } from "cranefilm/lib/types";
import {
  AVW_PROPOSALS_HANDLED_REL_DIR,
  AVW_PROPOSALS_PENDING_REL_DIR,
  handledProposalsDirPath,
  pendingProposalsDirPath,
} from "./avw-paths.js";
import { renderProposal } from "./proposal-projection.js";
import { safeProjectPath, writeProjection, type ProjectionReceipt } from "./human-projection.js";
import { atomicWriteFile } from "../project/atomic-write.js";
// 同进程、同项目的提案仓独立串行队列（防止多实例并发分配重号 ID，同时不占项目写锁以避免外层持锁时自死锁）。
const proposalStoreLockTails = new Map<string, Promise<unknown>>();
function withProposalStoreLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    canonicalRoot = path.resolve(projectRoot);
  }
  const key = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const next = (proposalStoreLockTails.get(key) ?? Promise.resolve()).then(operation, operation);
  const settled = next.catch(() => undefined);
  proposalStoreLockTails.set(key, settled);
  void settled.finally(() => {
    if (proposalStoreLockTails.get(key) === settled) proposalStoreLockTails.delete(key);
  });
  return next;
}

/** 提案状态四态：pending -> applying -> archived | pending；pending -> stale（直写/后续修改使旧提案过期）。 */
export type ProposalStatus = "pending" | "applying" | "archived" | "stale";

/** 提案来源：用户原话与智能体复述。 */
export interface ProposalOrigin {
  userMessage: string;
  agentRestatement: string;
}

/** 单个目标文件的基线确认状态（落盘时一律未确认；确认由后续审批流回填）。 */
export interface ProposalTargetConfirmation {
  confirmed: boolean;
  at: string | null;
}

export interface ProposalTargetEdit {
  oldText: string;
  newText: string;
  label?: string;
}

/** 提案目标：一个待修改或新建文件的锚点改法（落盘后含基线指纹与确认状态）。 */
export interface ProposalTarget {
  relPath: string;
  mode?: "create" | "edit";
  anchor: { oldText: string };
  edits?: ProposalTargetEdit[];
  newText: string;
  reason: string;
  baselineSha256: string;
  confirmation: ProposalTargetConfirmation;
}

/** 需求四分离中的冲突项（needsDecision=true 表示必须用户拍板）。 */
export interface ProposalConflict {
  description: string;
  needsDecision: boolean;
}

/** 需求四分离：原始诉求 / 新目标 / 候选保留项 / 冲突。 */
export interface ProposalRequirements {
  original: string[];
  newGoal: string;
  candidateKeeps: string[];
  conflicts: ProposalConflict[];
}

/** 讨论流水条目（E5 起由 POST comments 写入；targetRelPath 可选，标记该条评论挂在哪个目标文件上）。 */
export interface ProposalDiscussionEntry {
  at: string;
  text: string;
  targetRelPath?: string;
}

/** 冲突时的三方对比文本详情。 */
export interface ProposalConflictDetail {
  baselineSha256: string;
  diskSha256: string;
  baseText: string;
  diskText: string;
  proposedText: string;
}

/** 回执中单个目标文件的写入结果（写入执行器逐文件如实记录，不假装原子）。 */
export interface ProposalWriteFileResult {
  relPath: string;
  status: "written" | "conflict" | "failed" | "skipped";
  /** conflict/failed/skipped 时的原因说明。 */
  reason?: string;
  /** 写前文件哈希（== baselineSha256；written 时存在）。 */
  preSha256?: string;
  /** 写后复验哈希（written 时存在；撤回前的漂移检测基准）。 */
  postSha256?: string;
  /** 备份文件相对提案附属目录的路径（written 时存在；附属目录随提案迁移，相对路径保持有效）。 */
  backupRelPath?: string;
  /** create 模式下标记是否本轮新建文件。 */
  created?: boolean;
  /** 基线冲突时保留三方文本供界面合并处理。 */
  conflictDetail?: ProposalConflictDetail;
}

/** content-tree 模式的写后刷新摘要：assemble 全量整理 + verify 缩范围自检（受影响镜头 + 汇总层族）。 */
export interface ProposalRefreshSummary {
  assemble: {
    ok: boolean;
    changedFiles: string[];
    issues: number;
    writeFailures: Array<{ relPath: string; message: string }>;
  };
  verify: {
    ok: boolean;
    affectedShots: string[];
    issues: Array<{ code: string; message: string; path?: string; shotIds: string[] }>;
  };
}

/**
 * 写入影响面（E6）：受影响镜头清单 + 逐镜头写入当时的媒体现状指纹。
 * 指纹供待重看清单做哈希派生判定：当前指纹 == 写入时指纹 → 新媒体尚未生成，画面待重看；
 * 指纹漂移 → 新媒体已生成，文字条目让位给媒体维度（口径见 project/recheck.ts）。
 */
export interface ProposalWriteImpact {
  /** 受影响镜头（提案 shotIds ∪ 体检同款路径映射；去重升序）。 */
  affectedShotIds: string[];
  /** 逐镜头写入当时的媒体现状指纹（sha256 十六进制；无作用域媒体时为空集常量指纹）。 */
  shots: Array<{ shotId: string; mediaFingerprint: string }>;
}

/** 提案写入回执（E5 落位：写入执行器完成后回填）。 */
export interface ProposalWriteResult {
  at: string;
  /** 写入时的正文读取模式（统一为 content-tree）。 */
  mode: ContentMode;
  status: "written" | "failed" | "conflict";
  files: ProposalWriteFileResult[];
  /** content-tree 模式：写后刷新与缩范围自检摘要（仅在写入全部成功后产生）。 */
  refresh?: ProposalRefreshSummary;
  /** 写入影响面（E6：受影响镜头 + 逐镜头媒体指纹；仅在写入全部成功后产生，旧回执无此字段照读）。 */
  impact?: ProposalWriteImpact;
  /** 撤回事实（rollback 成功后回填；撤回不改变 archived 状态，事实入归档）。 */
  rolledBack?: { at: string; files: string[]; verified: boolean } | null;
  /** 直写档落盘自动应用时置 true。 */
  autoApplied?: boolean;
}

/** 提案记录（已拍板字段合同：id/version/status/flags/origin/targets/requirements/discussion/writeResult；E4 二轮增可选 shotIds；E5 填充 writeResult）。 */
export interface ProposalRecord {
  id: string;
  version: number;
  status: ProposalStatus;
  flags: string[];
  /** 卡片展示用短标题（<=16 汉字）。 */
  title?: string;
  /** 四级影响面级别（0..3）。 */
  impactLevel?: 0 | 1 | 2 | 3;
  conversationId?: string;
  turnId?: string;
  level3TokenUsed?: string;
  staleReason?: string;
  origin: ProposalOrigin;
  targets: ProposalTarget[];
  /** D25：存在时即为人工表达的确切范围；旧记录不补写。 */
  selection?: { version: number; changeIds: string[]; at: string };
  /** 本提案涉及的镜头（E4 二轮：工具写入时从入参回填；旧文件无此字段，读取向后兼容）。 */
  shotIds?: string[];
  requirements: ProposalRequirements;
  discussion: ProposalDiscussionEntry[];
  /** 写入回执：未写入过为 null；写入/冲突/失败后为执行器回填的回执对象。 */
  writeResult: ProposalWriteResult | null;
  createdAt: string;
  updatedAt: string;
}

/** 入库前草稿（id/状态/基线确认由仓库分配）。 */
export interface ProposalDraftInput {
  title?: string;
  impactLevel?: 0 | 1 | 2 | 3;
  conversationId?: string;
  turnId?: string;
  level3TokenUsed?: string;
  origin: ProposalOrigin;
  targets: Array<{
    relPath: string;
    mode?: "create" | "edit";
    anchor: { oldText: string };
    edits?: ProposalTargetEdit[];
    newText: string;
    reason: string;
    baselineSha256: string;
  }>;
  /** 涉及镜头（可选；工具写入时回填，旧草稿无此字段照常入库）。 */
  shotIds?: string[];
  requirements: ProposalRequirements;
}

/** 提案 id：prop-YYYYMMDD-NNNN。 */
export const PROPOSAL_ID_PATTERN = /^prop-\d{8}-\d{4}$/u;

const PROPOSAL_FILE_PATTERN = /^prop-(\d{8})-(\d{4})\.proposal\.json$/u;

/** 提案文件名：<id>.proposal.json。 */
export function proposalFileName(id: string): string {
  return `${id}.proposal.json`;
}

// ---- 记录 schema（读写双向校验） ----

/** 写入回执 schema（E5；与 ProposalWriteResult 接口一一对应，strict）。 */
export const proposalWriteResultSchema = z
  .object({
    at: z.string().min(1),
    mode: z.literal("content-tree"),
    status: z.enum(["written", "failed", "conflict"]),
    files: z
      .array(
        z
          .object({
            relPath: z.string().min(1),
            status: z.enum(["written", "conflict", "failed", "skipped"]),
            reason: z.string().optional(),
            preSha256: z.string().regex(/^[0-9a-f]{64}$/u, "sha256 须为十六进制").optional(),
            postSha256: z.string().regex(/^[0-9a-f]{64}$/u, "sha256 须为十六进制").optional(),
            backupRelPath: z.string().min(1).optional(),
            created: z.boolean().optional(),
            conflictDetail: z
              .object({
                baselineSha256: z.string().min(1),
                diskSha256: z.string().min(1),
                baseText: z.string(),
                diskText: z.string(),
                proposedText: z.string(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      ),
    refresh: z
      .object({
        assemble: z
          .object({
            ok: z.boolean(),
            changedFiles: z.array(z.string()),
            issues: z.number().int(),
            writeFailures: z.array(z.object({ relPath: z.string(), message: z.string() }).strict()),
          })
          .strict(),
        verify: z
          .object({
            ok: z.boolean(),
            affectedShots: z.array(z.string()),
            issues: z.array(
              z
                .object({
                  code: z.string(),
                  message: z.string(),
                  path: z.string().optional(),
                  shotIds: z.array(z.string()),
                })
                .strict(),
            ),
          })
          .strict(),
      })
      .strict()
      .optional(),
    impact: z
      .object({
        affectedShotIds: z.array(z.string().min(1)),
        shots: z.array(
          z
            .object({
              shotId: z.string().min(1),
              mediaFingerprint: z.string().regex(/^[0-9a-f]{64}$/u, "媒体指纹须为 sha256 十六进制"),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    rolledBack: z
      .object({ at: z.string().min(1), files: z.array(z.string()), verified: z.boolean() })
      .strict()
      .nullable()
      .optional(),
    autoApplied: z.boolean().optional(),
  })
  .strict();

export const proposalRecordSchema = z
  .object({
    id: z.string().regex(PROPOSAL_ID_PATTERN, "提案 id 形如 prop-YYYYMMDD-NNNN"),
    version: z.number().int().min(1),
    status: z.enum(["pending", "applying", "archived", "stale"]),
    flags: z.array(z.string()),
    title: z.string().min(1).max(32).optional(),
    impactLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
    conversationId: z.string().min(1).optional(),
    turnId: z.string().min(1).optional(),
    level3TokenUsed: z.string().min(1).optional(),
    staleReason: z.string().optional(),
    origin: z
      .object({ userMessage: z.string(), agentRestatement: z.string() })
      .strict(),
    targets: z
      .array(
        z
          .object({
            relPath: z.string().min(1),
            mode: z.enum(["create", "edit"]).optional(),
            anchor: z.object({ oldText: z.string() }).strict(),
            edits: z
              .array(
                z
                  .object({
                    oldText: z.string(),
                    newText: z.string(),
                    label: z.string().optional(),
                  })
                  .strict(),
              )
              .optional(),
            newText: z.string(),
            reason: z.string().min(1),
            baselineSha256: z.string().regex(/^[0-9a-f]{64}$/u, "基线指纹须为 sha256 十六进制"),
            confirmation: z.object({ confirmed: z.boolean(), at: z.string().nullable() }).strict(),
          })
          .strict()
          .superRefine((target, ctx) => {
            if (target.mode !== "create" && target.anchor.oldText.length === 0) {
              ctx.addIssue({ code: z.ZodIssueCode.custom, message: "edit 模式的 anchor.oldText 不能为空" });
            }
          }),
      )
      .min(1, "提案至少要有一个目标文件"),
    // E4 二轮：涉及镜头（可选；旧文件无此字段照读，向后兼容）。
    shotIds: z.array(z.string().min(1)).optional(),
    selection: z.object({ version: z.number().int().positive(), changeIds: z.array(z.string().min(1)), at: z.string().min(1) }).strict().optional(),
    requirements: z
      .object({
        original: z.array(z.string()),
        newGoal: z.string().min(1),
        candidateKeeps: z.array(z.string()),
        conflicts: z.array(z.object({ description: z.string().min(1), needsDecision: z.boolean() }).strict()),
      })
      .strict(),
    // E5：评论条目可挂目标文件（可选；旧文件无此字段照读）。
    discussion: z.array(
      z.object({ at: z.string().min(1), text: z.string().min(1), targetRelPath: z.string().min(1).optional() }).strict(),
    ),
    // E5：回执（写入前为 null；与旧文件兼容）。
    writeResult: z.union([z.null(), proposalWriteResultSchema]),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

/** 提案仓错误（结构化码随 error.code 暴露）。 */
export class ProposalStoreError extends Error {
  code: "not_found" | "invalid_transition" | "invalid_record" | "io_error";

  constructor(code: ProposalStoreError["code"], message: string) {
    super(message);
    this.name = "ProposalStoreError";
    this.code = code;
  }
}

/**
 * 合法状态流转表：pending → applying → archived；拒绝可 pending 直达 archived；
 * E5 增 applying → pending（写入中途失败如实回退：已写部分保留、未写停留，失败事实进回执）。
 */
const ALLOWED_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  pending: ["applying", "archived", "stale"],
  applying: ["archived", "pending"],
  archived: [],
  stale: ["archived"],
};

function isHandledStatus(status: ProposalStatus): boolean {
  return status === "archived" || status === "stale";
}

// ---- 提案附属目录（Q8：写入前备份 + 迭代版本快照；与提案文件同目录的 <id>/ 文件夹） ----

/** 附属目录内的备份子目录名（备份文件保持原 relPath 的相对结构）。 */
export const proposalBackupSubdirectory = "backups";
/** 附属目录内的版本快照子目录名（iterate 前存 v<N>.proposal.json）。 */
export const proposalVersionsSubdirectory = "versions";

/** 备份清单文件名（backups/manifest.json；逐次备份后重写，供人工检视与崩溃后追溯）。 */
export const proposalBackupManifestFileName = "manifest.json";

/**
 * 提案附属目录的绝对路径：pending/applying 时在 .cranefilm/proposals/pending/<id>/，archived 时在 .cranefilm/proposals/handled/<id>/。
 * 备份与版本快照都记相对本目录的路径，随提案迁移保持有效。
 */
export function proposalAttachmentRoot(projectRoot: string, id: string, status: ProposalStatus): string {
  if (!PROPOSAL_ID_PATTERN.test(id)) {
    throw new ProposalStoreError("invalid_record", `提案 ID 不合法：${id}`);
  }
  const base = isHandledStatus(status) ? handledProposalsDirPath(projectRoot) : pendingProposalsDirPath(projectRoot);
  return path.join(base, id);
}

export interface ProposalStore {
  /** 落盘一条新提案（分配 id、置 pending、逐目标基线未确认），返回完整记录。 */
  save(input: ProposalDraftInput): Promise<ProposalRecord>;
  /** 按 id 读取；不存在返回 null。 */
  get(id: string): Promise<ProposalRecord | null>;
  /** 待确认目录中的全部提案（id 升序；无法解析的文件跳过不炸）。 */
  listPending(): Promise<ProposalRecord[]>;
  /** 已处理目录中的全部提案（id 升序；无法解析的文件跳过不炸）。 */
  listHandled(): Promise<ProposalRecord[]>;
  /** 状态流转（非法流转结构化报错；archived 时把文件与附属目录从 待确认 迁到 已处理）。 */
  transition(id: string, to: ProposalStatus): Promise<ProposalRecord>;
  /**
   * 读出 → updater 改写 → 校验 → 原子写回当前所在目录（E5：确认/评论/迭代/回执回写共用通道）。
   * updatedAt 由本方法统一刷新；状态变更必须走 transition，updater 不得改 status。
   */
  update(id: string, updater: (record: ProposalRecord) => ProposalRecord, options?: ProposalUpdateOptions): Promise<ProposalRecord>;
}

/** 更新发布前的内部同步门禁。旧调用不传时保持原子写入行为。 */
export interface ProposalUpdateOptions {
  beforeRename?: () => void;
  /** 可选取消信号：若已中止则阻止 rename 落盘并清理临时文件。 */
  signal?: AbortSignal;
}

/** 统一收口到 atomicWriteFile（同目录 wx 临时文件 + fsync + rename）。 */
export async function writeFileAtomic(filePath: string, data: string, options?: { beforeRename?: () => void }): Promise<void> {
  await atomicWriteFile(filePath, data, { encoding: "utf8", beforeRename: options?.beforeRename });
}

/** 本地时区 YYYYMMDD（提案 id 的日期段按本地日期）。 */
function formatLocalDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}${month}${day}`;
}

function serialize(record: ProposalRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function parseProposalFile(content: string): ProposalRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const result = proposalRecordSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** 兼容保留：使用同进程按项目共享的提案仓串行锁 `withProposalStoreLock`，避免多实例竞态且不与外层项目写锁死锁。 */
export interface FileProposalStoreOptions {
  /** 时间源（测试注入以固定 id 日期段与时间戳；缺省取系统当前时间）。 */
  now?: () => Date;
  onProjection?: (receipt: ProjectionReceipt) => void;
}

/** 文件提案仓：落盘 <项目根>/.cranefilm/proposals/{pending,handled}/<id>.proposal.json。 */
export function createFileProposalStore(projectRoot: string, options?: FileProposalStoreOptions): ProposalStore {
  const now = options?.now ?? (() => new Date());
  const pendingDir = pendingProposalsDirPath(projectRoot);
  const handledDir = handledProposalsDirPath(projectRoot);
  async function project(record: ProposalRecord): Promise<void> {
    const directory = isHandledStatus(record.status) ? AVW_PROPOSALS_HANDLED_REL_DIR : AVW_PROPOSALS_PENDING_REL_DIR;
    const receipt = await writeProjection(projectRoot, path.join(directory, record.id + ".md"), renderProposal(record));
    try { options?.onProjection?.(receipt); } catch { /* 观察口不能影响事实写入。 */ }
  }

  async function ensureDirectories(): Promise<void> {
    await safeProjectPath(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
    await safeProjectPath(projectRoot, AVW_PROPOSALS_HANDLED_REL_DIR);
    await mkdir(pendingDir, { recursive: true });
    await mkdir(handledDir, { recursive: true });
  }

  async function readDirectoryRecords(directory: string, relDir: string): Promise<ProposalRecord[]> {
    const safeDir = await safeProjectPath(projectRoot, relDir).catch(() => null);
    if (safeDir === null) return [];
    const dirStat = await lstat(safeDir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    let names: string[];
    try {
      names = await readdir(safeDir);
    } catch {
      return [];
    }
    const expectHandled = directory === handledDir;
    const records: ProposalRecord[] = [];
    for (const name of names) {
      if (PROPOSAL_FILE_PATTERN.test(name) === false) continue;
      const safeFile = await safeProjectPath(projectRoot, path.posix.join(relDir, name)).catch(() => null);
      if (safeFile === null) continue;
      const fileStat = await lstat(safeFile).catch(() => null);
      if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
      const content = await readFile(safeFile, "utf8").catch(() => null);
      if (content === null) continue;
      const record = parseProposalFile(content);
      if (record !== null && proposalFileName(record.id) === name && isHandledStatus(record.status) === expectHandled) {
        records.push(record);
      }
    }
    return records.sort((left, right) => left.id.localeCompare(right.id));
  }

  async function findRecord(id: string): Promise<ProposalRecord | null> {
    if (!PROPOSAL_ID_PATTERN.test(id)) return null;
    const fileName = proposalFileName(id);
    // 先查 handledDir 再查 pendingDir，防止落盘 handled 后、删除 pending 前崩溃导致旧副本“复活”。
    const locations = [
      { relDir: AVW_PROPOSALS_HANDLED_REL_DIR, expectHandled: true },
      { relDir: AVW_PROPOSALS_PENDING_REL_DIR, expectHandled: false },
    ];
    for (const location of locations) {
      let safeFile: string;
      try {
        safeFile = await safeProjectPath(projectRoot, path.posix.join(location.relDir, fileName));
      } catch (error: unknown) {
        if ((error as { code?: string })?.code === "ENOENT") return null;
        if ((error as Error)?.message === "path-unsafe") {
          throw new ProposalStoreError("invalid_record", `提案文件路径不安全：${fileName}`);
        }
        throw error;
      }
      const fileStat = await lstat(safeFile).catch((error: unknown) => {
        if ((error as { code?: string })?.code === "ENOENT") return null;
        throw error;
      });
      if (fileStat === null) continue;
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new ProposalStoreError("invalid_record", `提案文件不是合法普通文件：${fileName}`);
      }
      const content = await readFile(safeFile, "utf8").catch((error: unknown) => {
        if ((error as { code?: string })?.code === "ENOENT") return null;
        throw error;
      });
      if (content === null) continue;
      const record = parseProposalFile(content);
      if (record === null) {
        throw new ProposalStoreError("invalid_record", `提案文件存在但内容不合法：${fileName}`);
      }
      if (record.id !== id || isHandledStatus(record.status) !== location.expectHandled) {
        throw new ProposalStoreError("invalid_record", `提案文件编号或状态与所在目录不一致：${fileName}`);
      }
      return record;
    }
    return null;
  }

  return {
    async save(input: ProposalDraftInput): Promise<ProposalRecord> {
      return withProposalStoreLock(projectRoot, async () => {
        await ensureDirectories();
        const timestamp = now();
        const dateSegment = formatLocalDate(timestamp);
        // 直接扫描文件名（含损坏但保留在磁盘的 .proposal.json），防止新分配 ID 覆盖损坏文件。
        let sequence = 0;
        for (const directory of [pendingDir, handledDir]) {
          let names: string[];
          try {
            names = await readdir(directory);
          } catch {
            continue;
          }
          for (const name of names) {
            const matched = name.match(PROPOSAL_FILE_PATTERN);
            if (matched !== null && matched[1] === dateSegment) {
              sequence = Math.max(sequence, Number(matched[2]));
            }
          }
        }
        sequence += 1;
        const id = `prop-${dateSegment}-${String(sequence).padStart(4, "0")}`;
        const iso = timestamp.toISOString();
        const record: ProposalRecord = {
          id,
          version: 1,
          status: "pending",
          flags: [],
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.impactLevel !== undefined ? { impactLevel: input.impactLevel } : {}),
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          ...(input.level3TokenUsed !== undefined ? { level3TokenUsed: input.level3TokenUsed } : {}),
          origin: { ...input.origin },
          targets: input.targets.map((target) => ({
            ...target,
            anchor: { ...target.anchor },
            ...(target.edits !== undefined ? { edits: target.edits.map((e) => ({ ...e })) } : {}),
            confirmation: { confirmed: false, at: null },
          })),
          ...(input.shotIds === undefined ? {} : { shotIds: [...input.shotIds] }),
          requirements: { ...input.requirements },
          discussion: [],
          writeResult: null,
          createdAt: iso,
          updatedAt: iso,
        };
        const validated = proposalRecordSchema.parse(record) as ProposalRecord;
        await atomicWriteFile(path.join(pendingDir, proposalFileName(id)), serialize(validated), {
          allowedRoot: projectRoot,
        });
        await project(validated);
        return validated;
      });
    },

    async get(id: string): Promise<ProposalRecord | null> {
      if (PROPOSAL_ID_PATTERN.test(id) === false) return null;
      return findRecord(id);
    },

    async listPending(): Promise<ProposalRecord[]> {
      return readDirectoryRecords(pendingDir, AVW_PROPOSALS_PENDING_REL_DIR);
    },

    async listHandled(): Promise<ProposalRecord[]> {
      return readDirectoryRecords(handledDir, AVW_PROPOSALS_HANDLED_REL_DIR);
    },

    async transition(id: string, to: ProposalStatus): Promise<ProposalRecord> {
      return withProposalStoreLock(projectRoot, async () => {
        const record = await findRecord(id);
        if (record === null) {
          throw new ProposalStoreError("not_found", `提案不存在：${id}`);
        }
        if (ALLOWED_TRANSITIONS[record.status].includes(to) === false) {
          throw new ProposalStoreError(
            "invalid_transition",
            `提案 ${id} 不允许从 ${record.status} 流转到 ${to}（合法：${record.status} → ${ALLOWED_TRANSITIONS[record.status].join(" / ") || "无"}）。`,
          );
        }
        const timestamp = now();
        const nextFlags = to === "stale" && !record.flags.includes("stale") ? [...record.flags, "stale"] : record.flags;
        const updated: ProposalRecord = { ...record, status: to, flags: nextFlags, updatedAt: timestamp.toISOString() };
        const validated = proposalRecordSchema.parse(updated) as ProposalRecord;
        const targetDirectory = isHandledStatus(to) ? handledDir : pendingDir;
        const handledProposalFile = path.join(targetDirectory, proposalFileName(id));
        await atomicWriteFile(handledProposalFile, serialize(validated), {
          allowedRoot: projectRoot,
        });
        if (isHandledStatus(to)) {
          // E5：先迁移附属目录到 handled/<id>/，再删除 pending/<id>.proposal.json，任一步失败都恢复到单份记录。
          const attachmentSource = path.join(pendingDir, id);
          const attachmentTarget = path.join(handledDir, id);
          let movedAttachment = false;
          try {
            await renameWithTransientRetry(attachmentSource, attachmentTarget);
            movedAttachment = true;
          } catch (error: unknown) {
            if ((error as { code?: string })?.code !== "ENOENT") {
              await rm(handledProposalFile, { force: true }).catch(() => undefined);
              throw error;
            }
          }
          try {
            await rm(path.join(pendingDir, proposalFileName(id)), { force: true });
          } catch (error: unknown) {
            if (movedAttachment) {
              await renameWithTransientRetry(attachmentTarget, attachmentSource).catch(() => undefined);
            }
            await rm(handledProposalFile, { force: true }).catch(() => undefined);
            throw error;
          }
          const oldProjection = await safeProjectPath(projectRoot, path.join(AVW_PROPOSALS_PENDING_REL_DIR, id + ".md")).catch(() => null);
          if (oldProjection !== null) await rm(oldProjection, { force: true }).catch(() => undefined);
        }
        await project(validated);
        return validated;
      });
    },

    async update(id: string, updater: (record: ProposalRecord) => ProposalRecord, options?: ProposalUpdateOptions): Promise<ProposalRecord> {
      return withProposalStoreLock(projectRoot, async () => {
        const record = await findRecord(id);
        if (record === null) {
          throw new ProposalStoreError("not_found", `提案不存在：${id}`);
        }
        const updated = updater(record);
        if (updated.status !== record.status) {
          throw new ProposalStoreError(
            "invalid_transition",
            `update 不得变更提案状态（${record.status} → ${updated.status}）；状态变更请走 transition。`,
          );
        }
        const withTimestamp: ProposalRecord = { ...updated, updatedAt: now().toISOString() };
        const validated = proposalRecordSchema.parse(withTimestamp) as ProposalRecord;
        const directory = isHandledStatus(record.status) ? handledDir : pendingDir;
        await atomicWriteFile(path.join(directory, proposalFileName(id)), serialize(validated), {
          allowedRoot: projectRoot,
          beforeRename: options?.beforeRename,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        });
        await project(validated);
        return validated;
      });
    },
  };
}

export async function rebuildProposalProjections(projectRoot: string): Promise<ProjectionReceipt[]> {
  const receipts: ProjectionReceipt[] = [];
  for (const directory of [AVW_PROPOSALS_PENDING_REL_DIR, AVW_PROPOSALS_HANDLED_REL_DIR]) {
    let names: string[];
    try { names = await readdir(await safeProjectPath(projectRoot, directory)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") receipts.push({ ok: false, path: directory, code: (error as Error).message === "path-unsafe" ? "path-unsafe" : "source-invalid", sourceIssues: 1 });
      continue;
    }
    for (const name of names.filter((item) => PROPOSAL_FILE_PATTERN.test(item)).sort()) {
      const source = path.join(directory, name);
      try {
        const record = parseProposalFile(await readFile(await safeProjectPath(projectRoot, source), "utf8"));
        if (!record || proposalFileName(record.id) !== name || isHandledStatus(record.status) !== (directory === AVW_PROPOSALS_HANDLED_REL_DIR)) throw new Error("source-invalid");
        receipts.push(await writeProjection(projectRoot, path.join(directory, record.id + ".md"), renderProposal(record)));
      } catch (error) { receipts.push({ ok: false, path: source, code: (error as Error).message === "path-unsafe" ? "path-unsafe" : "source-invalid", sourceIssues: 1 }); }
    }
  }
  return receipts;
}

/** 内存提案仓（同接口同语义，无落盘；供纯单测与无项目场景）。 */
export function createMemoryProposalStore(options?: FileProposalStoreOptions): ProposalStore {
  const now = options?.now ?? (() => new Date());
  const pending = new Map<string, ProposalRecord>();
  const handled = new Map<string, ProposalRecord>();
  let sequence = 0;

  return {
    async save(input: ProposalDraftInput): Promise<ProposalRecord> {
      sequence += 1;
      const timestamp = now();
      const id = `prop-${formatLocalDate(timestamp)}-${String(sequence).padStart(4, "0")}`;
      const iso = timestamp.toISOString();
      const record: ProposalRecord = {
        id,
        version: 1,
        status: "pending",
        flags: [],
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.impactLevel !== undefined ? { impactLevel: input.impactLevel } : {}),
        ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        ...(input.level3TokenUsed !== undefined ? { level3TokenUsed: input.level3TokenUsed } : {}),
        origin: { ...input.origin },
        targets: input.targets.map((target) => ({
          ...target,
          anchor: { ...target.anchor },
          ...(target.edits !== undefined ? { edits: target.edits.map((e) => ({ ...e })) } : {}),
          confirmation: { confirmed: false, at: null },
        })),
        ...(input.shotIds === undefined ? {} : { shotIds: [...input.shotIds] }),
        requirements: { ...input.requirements },
        discussion: [],
        writeResult: null,
        createdAt: iso,
        updatedAt: iso,
      };
      const validated = proposalRecordSchema.parse(record) as ProposalRecord;
      pending.set(id, validated);
      return validated;
    },

    async get(id: string): Promise<ProposalRecord | null> {
      return pending.get(id) ?? handled.get(id) ?? null;
    },

    async listPending(): Promise<ProposalRecord[]> {
      return [...pending.values()].sort((left, right) => left.id.localeCompare(right.id));
    },

    async listHandled(): Promise<ProposalRecord[]> {
      return [...handled.values()].sort((left, right) => left.id.localeCompare(right.id));
    },

    async transition(id: string, to: ProposalStatus): Promise<ProposalRecord> {
      const record = pending.get(id) ?? handled.get(id) ?? null;
      if (record === null) {
        throw new ProposalStoreError("not_found", `提案不存在：${id}`);
      }
      if (ALLOWED_TRANSITIONS[record.status].includes(to) === false) {
        throw new ProposalStoreError(
          "invalid_transition",
          `提案 ${id} 不允许从 ${record.status} 流转到 ${to}。`,
        );
      }
      const nextFlags = to === "stale" && !record.flags.includes("stale") ? [...record.flags, "stale"] : record.flags;
      const updated: ProposalRecord = { ...record, status: to, flags: nextFlags, updatedAt: now().toISOString() };
      const validated = proposalRecordSchema.parse(updated) as ProposalRecord;
      if (isHandledStatus(to)) {
        pending.delete(id);
        handled.set(id, validated);
      } else {
        pending.set(id, validated);
      }
      return validated;
    },

    async update(id: string, updater: (record: ProposalRecord) => ProposalRecord, options?: ProposalUpdateOptions): Promise<ProposalRecord> {
      const record = pending.get(id) ?? handled.get(id) ?? null;
      if (record === null) {
        throw new ProposalStoreError("not_found", `提案不存在：${id}`);
      }
      const updated = updater(record);
      if (updated.status !== record.status) {
        throw new ProposalStoreError(
          "invalid_transition",
          `update 不得变更提案状态（${record.status} → ${updated.status}）；状态变更请走 transition。`,
        );
      }
      const validated = proposalRecordSchema.parse({
        ...updated,
        updatedAt: now().toISOString(),
      }) as ProposalRecord;
      options?.beforeRename?.();
      if (isHandledStatus(record.status)) {
        handled.set(id, validated);
      } else {
        pending.set(id, validated);
      }
      return validated;
    },
  };
}

// ---- 拒绝语义（端点接线留二轮；函数与固定文案本轮就位） ----

/** 用户拒绝提案时回喂给模型的固定文案（不得改写）。 */
export const PROPOSAL_REJECTED_NOTICE = "用户已拒绝该提案，文件未被修改";

/** 构造拒绝回喂负载：固定文案 + 提案 id（拒绝即 archived 迁移，由端点在二轮接线时调用 transition）。 */
export function proposalRejectionFeedback(proposalId?: string): {
  proposalId: string | null;
  notice: string;
} {
  return { proposalId: proposalId ?? null, notice: PROPOSAL_REJECTED_NOTICE };
}

function normalizeRelPathForCompare(relPath: string): string {
  const normalized = path.posix.normalize(relPath.replace(/\\/gu, "/").trim()).replace(/^\.\/+/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** 直写生效或新提案应用后，将同文件的旧待确认提案自动标记为 stale（已过期）。 */
export async function markPendingProposalsStaleForFiles(
  store: ProposalStore,
  touchedRelPaths: readonly string[],
  reason: string,
  excludeProposalId?: string,
): Promise<string[]> {
  if (touchedRelPaths.length === 0) return [];
  const touched = new Set(touchedRelPaths.map((p) => normalizeRelPathForCompare(p)));
  const pending = await store.listPending();
  const marked: string[] = [];
  for (const record of pending) {
    if (record.id === excludeProposalId) continue;
    if (record.status !== "pending") continue;
    const overlaps = record.targets.some((t) => touched.has(normalizeRelPathForCompare(t.relPath)));
    if (!overlaps) continue;
    try {
      await store.update(record.id, (rec) => {
        if (rec.status !== "pending") {
          throw new ProposalStoreError("invalid_transition", `提案 ${rec.id} 当前状态为 ${rec.status}，跳过过期标记。`);
        }
        return { ...rec, staleReason: reason };
      });
      await store.transition(record.id, "stale");
      marked.push(record.id);
    } catch {
      // 单条提案状态并发变更或记录异常不得中断其余重叠提案的过期标记。
      continue;
    }
  }
  return marked;
}
