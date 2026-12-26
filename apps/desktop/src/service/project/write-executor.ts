// E5 —— 写入执行器：把已确认的提案改动写回项目文件（秒级流水线，走提案状态机，不进后台任务层）。
// 逐目标文件流水线：重读 → sha256 与 baselineSha256 比对（不符 → 冲突，整单停、不覆盖）→
// 锚点唯一性/禁区复检（差异引擎）→ 备份原文到提案附属目录（Q8）→ 原子写正文 → 写后复验哈希。
// 任一失败：已写部分保留、未写停留（不假装原子），applying → pending，回执逐文件记 成功/失败/原因；
// 全部成功 → 刷新对齐 → applying → archived（附属目录随迁）。
// 刷新对齐：content-tree 模式调 CLI assembleContentTree 全量整理 + verifyProject 后按体检缩范围口径
// 过滤（受影响镜头 ∪ 汇总层族）。
// 撤回（rollback）：按备份回写 + 哈希重验；撤回前先验当前文件仍等于写后哈希，有漂移整体拒绝（不覆盖）。
import { lstat, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { DEFAULT_PACK, STEP_DIR_BY_NUMBER } from "cranefilm/lib/constants";
import { shotIdFromDirectory, resolveContentMode } from "cranefilm/lib/content-tree";
import { classifyAutoSummaryFile } from "cranefilm/lib/review-auto-summary";
import { buildShotGraph, shotIdFromFileName, type ShotGraph } from "cranefilm/lib/shot-graph";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { verifyProject } from "cranefilm/lib/verify";

import { AVW_PROPOSALS_HANDLED_REL_DIR, AVW_PROPOSALS_PENDING_REL_DIR } from "../persist/avw-paths.js";
import {
  markPendingProposalsStaleForFiles,
  proposalAttachmentRoot,
  proposalBackupManifestFileName,
  proposalBackupSubdirectory,
  type ProposalRecord,
  type ProposalRefreshSummary,
  type ProposalStore,
  type ProposalTarget,
  type ProposalWriteFileResult,
  type ProposalWriteImpact,
  type ProposalWriteResult,
} from "../persist/proposal-store.js";
import { findExternalPathLeaksInDocumentContent } from "./external-path-leak.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import type { SessionLogEvent } from "../log/session-log.js";
import {
  buildProposedContent,
  findAnchorOccurrences,
  locateAnchor,
  safeResolveProjectPath,
  sha256Of,
} from "./diff-engine.js";
import { mapIssueToShotIds, NEEDS_RECHECK_CODES } from "../tasks/health-check.js";
import { applyCascadeImpactUnlocked, removeCascadeImpactsByProposalUnlocked } from "./cascade-engine.js";
import { scopedMediaFingerprints } from "./recheck.js";
import { selectedProposalTargets, validateProposalApply, type ProposalApplyInput } from "./proposal-selection.js";
import { withProjectWriteLock } from "./project-write-lock.js";

/** 写入执行器依赖：项目根 + 提案仓（流转与回执回写都走仓，保证同进程串行）。 */
export interface WriteExecutorOptions {
  projectRoot: string;
  store: ProposalStore;
  /** 时间源（测试注入固定时间戳；缺省系统时间）。 */
  now?: () => Date;
  /** 会话日志事件回调（E6：write.fingerprint / write.applied / verify.passed；缺省不发）。 */
  onEvent?: (event: SessionLogEvent) => void;
}

export interface ExecuteWriteOptions extends ProposalApplyInput {
  /**
   * 直写档自动应用：连同未确认目标一起写、回执置 autoApplied。
   * 缺省（审批档手动 apply）只写已确认目标，未确认目标在回执中记 skipped。
   */
  auto?: boolean;
}

export type WriteExecutorOutcome =
  | { ok: true; record: ProposalRecord }
  | { ok: false; code: string; message: string; record: ProposalRecord };

/** 备份清单条目（backups/manifest.json；逐次备份后重写，供人工检视与崩溃后追溯）。 */
interface BackupManifestEntry {
  relPath: string;
  backupRelPath: string;
  preSha256: string;
  postSha256: string;
  writtenAt: string;
  created?: boolean;
}

class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

function isInsideOrSamePath(parentResolved: string, childResolved: string): boolean {
  const cmpParent = process.platform === "win32" ? parentResolved.toLowerCase() : parentResolved;
  const cmpChild = process.platform === "win32" ? childResolved.toLowerCase() : childResolved;
  if (cmpParent === cmpChild) return true;
  const prefix = cmpParent.endsWith(path.sep) ? cmpParent : `${cmpParent}${path.sep}`;
  return cmpChild.startsWith(prefix);
}

/**
 * 逐段 lstat 校验项目内路径不包含符号链接且目标为普通文件，并验证解析后的父链不越出 projectRoot。
 * 允许 projectRoot 本身经软链接/目录联结解析为真实目录，但严禁 realRoot 内部出现任意符号链接。
 */
async function assertSafeProjectPathNoSymlink(
  projectRoot: string,
  absTarget: string,
  relPath: string,
): Promise<{ exists: boolean }> {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(absTarget);
  let rootFollowed: Awaited<ReturnType<typeof stat>>;
  try {
    rootFollowed = await stat(resolvedRoot);
  } catch {
    throw new UnsafePathError(`项目根目录不可访问或为失效链接，已拒绝访问：${relPath}`);
  }
  if (!rootFollowed.isDirectory()) {
    throw new UnsafePathError(`项目根目录不是目录，已拒绝访问：${relPath}`);
  }
  const realRoot = await realpath(resolvedRoot);

  const relFromLex = path.relative(resolvedRoot, resolvedTarget);
  const relFromReal = path.relative(realRoot, resolvedTarget);
  const isStrictInside = (relValue: string): boolean =>
    Boolean(relValue) && relValue !== ".." && !relValue.startsWith(`..${path.sep}`) && !path.isAbsolute(relValue);
  const rel = isStrictInside(relFromLex) ? relFromLex : isStrictInside(relFromReal) ? relFromReal : null;
  if (rel === null) {
    throw new UnsafePathError(`路径越出项目根目录：${relPath}`);
  }

  const segments = rel.split(path.sep).filter((part) => part.length > 0);
  let cursor = realRoot;
  let deepestExisting = realRoot;
  let targetExists = true;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]!);
    const isLast = index === segments.length - 1;
    let segStat: Awaited<ReturnType<typeof lstat>>;
    try {
      segStat = await lstat(cursor);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        targetExists = false;
        break;
      }
      throw error;
    }
    if (segStat.isSymbolicLink()) {
      throw new UnsafePathError(`拒绝访问符号链接${isLast ? "文件" : "目录"}：${relPath}`);
    }
    if (isLast && !segStat.isFile()) {
      throw new UnsafePathError(`目标不是普通文件，已拒绝访问：${relPath}`);
    }
    if (!isLast && !segStat.isDirectory()) {
      throw new UnsafePathError(`父路径不是目录，已拒绝访问：${relPath}`);
    }
    deepestExisting = cursor;
  }
  const realDeepest = await realpath(deepestExisting);
  if (!isInsideOrSamePath(realRoot, realDeepest)) {
    throw new UnsafePathError(`目标路径解析后越出项目根目录：${relPath}`);
  }
  if (targetExists) {
    const realParent = await realpath(path.dirname(cursor));
    if (!isInsideOrSamePath(realRoot, realParent)) {
      throw new UnsafePathError(`目标父目录解析后越出项目根目录：${relPath}`);
    }
  }
  return { exists: targetExists };
}

export function isReadOnlySummarySheet(relPath: string): boolean {
  const normalized = path.posix
    .normalize(toPosix(relPath).trim())
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
  return classifyAutoSummaryFile(normalized)?.tier === 1;
}

/** Windows 反斜杠路径转 posix（回执与备份相对路径统一 posix 风格）。 */
function toPosix(relPath: string): string {
  return relPath.split("\\").join("/");
}

/** 提案工作区（.cranefilm/proposals/{pending,handled}）的 posix 前缀：备份/版本快照是本执行器自己的附属产物，不参与自检。 */
const PROPOSAL_AREA_PREFIXES = [toPosix(AVW_PROPOSALS_PENDING_REL_DIR), toPosix(AVW_PROPOSALS_HANDLED_REL_DIR)];

/** 问题路径是否落在提案工作区内（备份副本里的相对链接必然断链，属自检自噪音，排除）。 */
function isInsideProposalArea(issuePath: string | undefined): boolean {
  if (issuePath === undefined) return false;
  const posix = toPosix(issuePath);
  return PROPOSAL_AREA_PREFIXES.some((prefix) => posix.startsWith(`${prefix}/`));
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 追加一个标志（去重）。 */
function appendFlag(flags: string[], flag: string): string[] {
  return flags.includes(flag) ? flags : [...flags, flag];
}

/** 收敛写入类标志：清掉历史写入结果标志后落上本轮结果（其他业务标志保留）。 */
function settleFlags(flags: string[], flag: string): string[] {
  const cleared = flags.filter(
    (item) => item !== "write-conflict" && item !== "write-failed" && item !== "rolled-back",
  );
  return appendFlag(cleared, flag);
}

/** 递归列出目录下全部 .md 文件的绝对路径（目录不存在返回空）。 */
async function listMarkdownFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(child)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(child);
    }
  }
  return files.sort();
}

/** 仅从实际写入目标取影响；项目级上游材料才回退到声明作用域或全图。 */
export async function resolveAffectedShots(
  projectRoot: string,
  record: { targets: ReadonlyArray<{ relPath: string }>; shotIds?: readonly string[] },
  graph: ShotGraph,
): Promise<string[]> {
  const ids = new Set<string>();
  for (const target of record.targets) {
    const normalized = toPosix(target.relPath);
    const targetIds = new Set<string>();
    const direct = graph.files.find((file) => file.relPath === normalized);
    if (direct?.shotId !== undefined) targetIds.add(direct.shotId);
    for (const segment of normalized.split("/")) {
      const fromDirectory = shotIdFromDirectory(segment);
      if (fromDirectory !== null) targetIds.add(fromDirectory);
      const fromFile = shotIdFromFileName(segment);
      if (fromFile !== undefined) targetIds.add(fromFile);
    }
    if (targetIds.size === 0 && [0, 1, 2].some((step) => normalized.startsWith(`${STEP_DIR_BY_NUMBER[step]}/`))) {
      for (const id of (record.shotIds && record.shotIds.length > 0 ? record.shotIds : graph.shots.map((shot) => shot.id))) {
        targetIds.add(id);
      }
    }
    for (const id of targetIds) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * content-tree 模式写后刷新：assembleContentTree 全量整理（不 force）+ verifyProject 全量后缩范围过滤
 * （复用任务层体检口径：问题落到受影响镜头，或属于汇总层「改完没重看」族）。刷新结果只进回执，
 * 不改变写入成败——正文写入已成功，对齐层的残余问题如实上报。
 * 受影响镜头由调用方传入（E6：同一份口径同时进回执 impact 与缩范围过滤，避免重复计算）。
 */
async function refreshContentTree(
  projectRoot: string,
  record: ProposalRecord,
  graph: ShotGraph,
  affectedShots: string[],
): Promise<ProposalRefreshSummary> {
  const assembleResult = await assembleContentTree(projectRoot);
  const scopedIssues: ProposalRefreshSummary["verify"]["issues"] = [];
  let verifyOk = true;
  try {
    const { config } = await readProjectConfig(projectRoot);
    if (config === null) {
      verifyOk = false;
      scopedIssues.push({
        code: "verify-skipped-invalid-config",
        message: "project.config.yaml 无法使用，写入后自检未执行。",
        shotIds: [],
      });
    } else {
      const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
      const verification = await verifyProject({
        projectRoot: canonicalRoot,
        ide: config.ide,
        pack: config.pack ?? DEFAULT_PACK,
        strict: false,
      });
      for (const issue of verification.issues) {
        if (isInsideProposalArea(issue.path)) continue;
        const shotIds = mapIssueToShotIds(issue.path, graph);
        const inScope =
          shotIds.some((id) => affectedShots.includes(id)) || NEEDS_RECHECK_CODES.has(issue.code);
        if (inScope) {
          scopedIssues.push({
            code: issue.code,
            message: issue.message,
            ...(issue.path === undefined ? {} : { path: issue.path }),
            shotIds,
          });
        }
      }
      verifyOk = scopedIssues.length === 0;
    }
  } catch (error: unknown) {
    verifyOk = false;
    scopedIssues.push({
      code: "verify-failed",
      message: `写入后自检执行失败：${errorToMessage(error)}`,
      shotIds: [],
    });
  }
  return {
    assemble: {
      ok: assembleResult.ok && assembleResult.writeFailures.length === 0,
      changedFiles: assembleResult.changes
        .filter((change) => change.kind !== "unchanged")
        .map((change) => change.relPath),
      issues: assembleResult.issues.length,
      writeFailures: assembleResult.writeFailures.map((failure) => ({
        relPath: failure.relPath,
        message: failure.message,
      })),
    },
    verify: { ok: verifyOk, affectedShots, issues: scopedIssues },
  };
}

/** 校验备份相对路径不逃逸出附属目录，返回绝对路径；不合法返回 null。 */
function resolveBackupPath(attachmentRoot: string, backupRelPath: string): string | null {
  const normalized = toPosix(backupRelPath);
  if (normalized.length === 0 || normalized.includes("..") || path.isAbsolute(normalized)) {
    return null;
  }
  const resolved = path.resolve(attachmentRoot, normalized);
  const rootWithSeparator = attachmentRoot.endsWith(path.sep) ? attachmentRoot : attachmentRoot + path.sep;
  return resolved.startsWith(rootWithSeparator) ? resolved : null;
}

/**
 * 执行提案写入（逐目标流水线）。调用方保证提案处于 pending；回执经提案仓 update 回填，
 * 状态流转（applying/archived/回 pending）也由本函数驱动。
 */
export async function executeProposalWrite(
  options: WriteExecutorOptions,
  record: ProposalRecord,
  execOptions: ExecuteWriteOptions = {},
): Promise<WriteExecutorOutcome> {
  return withProjectWriteLock(options.projectRoot, async () => {
    const current = await options.store.get(record.id);
    if (current === null) return { ok: false, code: "proposal-not-found", message: "提案不存在。", record };
    const invalid = validateProposalApply(current, execOptions);
    if (invalid !== null) return { ok: false, ...invalid, record: current };
    return executeProposalWriteLocked(options, current, execOptions);
  });
}

async function executeProposalWriteLocked(
  options: WriteExecutorOptions,
  record: ProposalRecord,
  execOptions: ExecuteWriteOptions,
): Promise<WriteExecutorOutcome> {
  const { projectRoot, store } = options;
  const onEvent = options.onEvent;
  const now = options.now ?? (() => new Date());
  const at = now().toISOString();
  const auto = execOptions.auto === true;

  if (record.status !== "pending") {
    return {
      ok: false,
      code: "invalid-state",
      message: `提案 ${record.id} 当前状态为 ${record.status}，只有待确认提案可执行写入。`,
      record,
    };
  }
  const selected = selectedProposalTargets(record, auto);
  if (selected.targets.length === 0) {
    return {
      ok: false,
      code: "no-confirmed-targets",
      message: `提案 ${record.id} 没有任何已确认目标，无可写内容。`,
      record,
    };
  }
  if (record.writeResult?.files.some((file) => file.status === "written") && !record.writeResult.rolledBack) {
    return { ok: false, code: "partial-write-needs-rollback", message: "提案已有写入部分，请先撤回或另建基线；原备份未覆盖。", record };
  }
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode === "legacy") {
    return {
      ok: false,
      code: "unsupported-content-format",
      message: resolution.issues[0]?.message ?? "项目格式版本不受支持，已只读拒绝写入。",
      record,
    };
  }
  const mode = resolution.mode;

  /* ---- 写前批检（只读总单拦截 / 外部盘符拦截 / 逐目标基线冲突预检） ---- */
  for (const target of selected.targets) {
    if (isReadOnlySummarySheet(target.relPath)) {
      return {
        ok: false,
        code: "readonly-summary-sheet",
        message:
          `文件「${target.relPath}」是系统自动汇总的只读总表/发片总单，禁止提案直接修改；` +
          "请改为修改对应可编辑源文件（02_世界设定/<类别>/<对象名>/00_<对象名>.md 或 03_分镜与镜头/），或在桌面端 Step 4/5 工作台调整提示词。",
        record,
      };
    }
  }
  for (const target of selected.targets) {
    if (toPosix(target.relPath).toLowerCase().endsWith(".md")) {
      const leaks = findExternalPathLeaksInDocumentContent(target.newText, projectRoot);
      if (leaks.length > 0) {
        return {
          ok: false,
          code: "external-path-in-document",
          message: `禁止把项目外路径写入正式项目文档：${leaks[0]}`,
          record,
        };
      }
    }
  }

  const chosenByPath = new Map(selected.targets.map((target) => [target.relPath, target]));
  const preConflicts: ProposalWriteFileResult[] = [];
  let hasPreConflict = false;
  for (const original of record.targets) {
    const target = chosenByPath.get(original.relPath);
    if (target === undefined) {
      preConflicts.push({ relPath: original.relPath, status: "skipped", reason: "未应用：未确认该文件的任何改动。" });
      continue;
    }
    const resolved = safeResolveProjectPath(projectRoot, target.relPath);
    if (resolved.ok === false) {
      preConflicts.push({ relPath: target.relPath, status: "skipped", reason: "等待处理。" });
      continue;
    }
    let pathCheck: { exists: boolean };
    try {
      pathCheck = await assertSafeProjectPathNoSymlink(projectRoot, resolved.absolutePath, target.relPath);
    } catch (error: unknown) {
      if (error instanceof UnsafePathError) {
        return { ok: false, code: "symlink-unsafe", message: error.message, record };
      }
      throw error;
    }
    if (target.mode === "create") {
      const existing = pathCheck.exists ? await readFile(resolved.absolutePath, "utf8").catch(() => null) : null;
      if (existing !== null && sha256Of(existing) !== target.baselineSha256) {
        hasPreConflict = true;
        preConflicts.push({
          relPath: target.relPath,
          status: "conflict",
          reason: `目标文件 ${target.relPath} 在磁盘已存在且内容变化，未覆盖。`,
          conflictDetail: {
            baselineSha256: target.baselineSha256,
            diskSha256: sha256Of(existing),
            baseText: target.anchor.oldText,
            diskText: existing,
            proposedText: target.newText,
          },
        });
      } else {
        preConflicts.push({ relPath: target.relPath, status: "skipped", reason: "待写入。" });
      }
      continue;
    }
    if (!pathCheck.exists) {
      hasPreConflict = true;
      preConflicts.push({
        relPath: target.relPath,
        status: "conflict",
        reason: `目标文件 ${target.relPath} 在磁盘上已不存在，已阻止写入。`,
        conflictDetail: {
          baselineSha256: target.baselineSha256,
          diskSha256: "<missing>",
          baseText: target.anchor.oldText,
          diskText: "",
          proposedText: target.newText,
        },
      });
      continue;
    }
    const diskContent = await readFile(resolved.absolutePath, "utf8").catch(() => null);
    if (diskContent === null) {
      hasPreConflict = true;
      preConflicts.push({
        relPath: target.relPath,
        status: "conflict",
        reason: `目标文件 ${target.relPath} 当前不可读，已阻止写入。`,
        conflictDetail: {
          baselineSha256: target.baselineSha256,
          diskSha256: "<unreadable>",
          baseText: target.anchor.oldText,
          diskText: "",
          proposedText: target.newText,
        },
      });
      continue;
    }
    const diskSha = sha256Of(diskContent);
    if (diskSha !== target.baselineSha256) {
      hasPreConflict = true;
      preConflicts.push({
        relPath: target.relPath,
        status: "conflict",
        reason:
          `基线指纹不符：${target.relPath} 在提案落盘后被外部修改` +
          `（提案基线 ${target.baselineSha256.slice(0, 12)}…，现状 ${diskSha.slice(0, 12)}…）；未覆盖。`,
        conflictDetail: {
          baselineSha256: target.baselineSha256,
          diskSha256: diskSha,
          baseText: target.anchor.oldText,
          diskText: diskContent,
          proposedText: target.newText,
        },
      });
    } else {
      preConflicts.push({ relPath: target.relPath, status: "skipped", reason: "待写入。" });
    }
  }
  if (hasPreConflict) {
    const writeResult: ProposalWriteResult = {
      at,
      mode,
      status: "conflict",
      files: preConflicts.map((f) =>
        f.status === "conflict" || f.reason === "未应用：未确认该文件的任何改动。"
          ? f
          : { relPath: f.relPath, status: "skipped", reason: "同批存在基线冲突，整单未写入。" },
      ),
    };
    const updated = await store.update(record.id, (rec) => ({
      ...rec,
      flags: settleFlags(rec.flags, "write-conflict"),
      writeResult,
    }));
    return {
      ok: false,
      code: "baseline-conflict",
      message: `提案 ${record.id} 检测到基线冲突，未改写任何文件；请在合并视图查看三方对比。`,
      record: updated,
    };
  }

  /* ---- 写入（pending → applying；逐文件 基线复验 → 锚点复检 → 备份 → 写正文 → 写后复验） ---- */
  await store.transition(record.id, "applying");
  const attachmentRoot = proposalAttachmentRoot(projectRoot, record.id, "applying");
  const backupDirectory = path.join(attachmentRoot, proposalBackupSubdirectory);
  const manifestPath = path.join(backupDirectory, proposalBackupManifestFileName);
  const manifestEntries: BackupManifestEntry[] = [];

  const writtenFiles: ProposalWriteFileResult[] = [];
  let stopKind: "conflict" | "failed" | null = null;
  for (const original of record.targets) {
    const target = chosenByPath.get(original.relPath);
    if (target === undefined) {
      writtenFiles.push({ relPath: original.relPath, status: "skipped", reason: "未应用：未确认该文件的任何改动。" });
      continue;
    }
    if (stopKind !== null) {
      writtenFiles.push({ relPath: target.relPath, status: "skipped", reason: "前置文件未写入成功，未执行。" });
      continue;
    }
    const resolved = safeResolveProjectPath(projectRoot, target.relPath);
    if (resolved.ok === false) {
      writtenFiles.push({ relPath: target.relPath, status: "failed", reason: `路径不可用：${resolved.reason}` });
      stopKind = "failed";
      continue;
    }
    try {
      const isCreate = target.mode === "create";
      const pathCheck = await assertSafeProjectPathNoSymlink(projectRoot, resolved.absolutePath, target.relPath);
      const content = isCreate && !pathCheck.exists
        ? ""
        : await readFile(resolved.absolutePath, "utf8");
      const preSha256 = sha256Of(content);
      if (preSha256 !== target.baselineSha256) {
        writtenFiles.push({
          relPath: target.relPath,
          status: "conflict",
          reason:
            `基线指纹不符：${target.relPath} 在提案落盘后被外部修改` +
            `（提案基线 ${target.baselineSha256.slice(0, 12)}…，现状 ${preSha256.slice(0, 12)}…）；未覆盖。`,
          conflictDetail: {
            baselineSha256: target.baselineSha256,
            diskSha256: preSha256,
            baseText: target.anchor.oldText,
            diskText: content,
            proposedText: target.newText,
          },
        });
        stopKind = "conflict";
        continue;
      }
      const location = locateAnchor(content, target.anchor.oldText, target.newText, target.relPath, target.mode ?? "edit");
      if (location.ok === false) {
        writtenFiles.push({
          relPath: target.relPath,
          status: "failed",
          reason: `锚点复检失败（${location.issue.code}）：${location.issue.message}`,
        });
        stopKind = "failed";
        continue;
      }
      const proposed = buildProposedContent(content, target.anchor.oldText, target.newText, target.mode ?? "edit");
      const backupRelPath = `${proposalBackupSubdirectory}/${toPosix(target.relPath)}`;
      const backupPath = path.join(backupDirectory, target.relPath);
      if (!isCreate) {
        const backupCheck = await assertSafeProjectPathNoSymlink(projectRoot, backupPath, backupRelPath);
        const existingBackup = backupCheck.exists ? await readFile(backupPath, "utf8") : null;
        if (existingBackup !== null && sha256Of(existingBackup) !== preSha256) throw new Error("已有备份与原文不同，拒绝覆盖旧备份。");
        if (existingBackup === null) await atomicWriteFile(backupPath, content, { allowedRoot: projectRoot });
      }
      manifestEntries.push({
        relPath: target.relPath,
        backupRelPath,
        preSha256,
        postSha256: sha256Of(proposed),
        writtenAt: now().toISOString(),
        ...(isCreate ? { created: true } : {}),
      });
      await atomicWriteFile(manifestPath, `${JSON.stringify({ entries: manifestEntries }, null, 2)}\n`, {
        allowedRoot: projectRoot,
      });
      await atomicWriteFile(resolved.absolutePath, proposed, { allowedRoot: projectRoot });
      await assertSafeProjectPathNoSymlink(projectRoot, resolved.absolutePath, target.relPath);
      const afterWrite = await readFile(resolved.absolutePath, "utf8");
      const postSha256 = sha256Of(afterWrite);
      if (postSha256 !== sha256Of(proposed)) {
        writtenFiles.push({
          relPath: target.relPath,
          status: "failed",
          reason: "写后复验不符：磁盘内容与待写正文不一致（已写内容保留，如实上报）。",
        });
        stopKind = "failed";
        continue;
      }
      writtenFiles.push({
        relPath: target.relPath,
        status: "written",
        preSha256,
        postSha256,
        backupRelPath,
        ...(isCreate ? { created: true } : {}),
      });
      onEvent?.({ type: "write.fingerprint", proposalId: record.id, relPath: target.relPath, preSha256, postSha256 });
    } catch (error: unknown) {
      writtenFiles.push({ relPath: target.relPath, status: "failed", reason: `写入失败：${errorToMessage(error)}` });
      stopKind = "failed";
    }
  }

  /* ---- 收尾：失败回 pending（已写部分保留）；全成功 → 刷新对齐 → archived ---- */
  if (stopKind !== null) {
    const partialWrittenPaths = writtenFiles.filter((f) => f.status === "written").map((f) => f.relPath);
    if (partialWrittenPaths.length > 0) {
      await syncBaselineAfterDesktopWrite(projectRoot, partialWrittenPaths);
    }
    await store.transition(record.id, "pending");
    const writeResult: ProposalWriteResult = {
      at,
      mode,
      status: stopKind === "conflict" ? "conflict" : "failed",
      files: writtenFiles,
    };
    const updated = await store.update(record.id, (rec) => ({
      ...rec,
      flags: settleFlags(rec.flags, stopKind === "conflict" ? "write-conflict" : "write-failed"),
      writeResult,
    }));
    return {
      ok: false,
      code: stopKind === "conflict" ? "baseline-conflict" : "write-failed",
      message:
        `提案 ${record.id} 写入未全部完成：已写部分保留、未写部分停留，提案回到待确认；` +
        "回执逐文件记录了成功/失败/原因。",
      record: updated,
    };
  }

  /* ---- 影响面（E6）：受影响镜头 = 提案 shotIds ∪ 体检同款路径映射；媒体指纹供待重看清单哈希派生 ---- */
  const writtenRecord = { ...record, targets: selected.targets };
  let graph: ShotGraph | undefined;
  let affectedShots: string[] = [];
  let refresh: ProposalRefreshSummary | undefined;
  let impact: ProposalWriteImpact = { affectedShotIds: [], shots: [] };
  try {
    graph = await buildShotGraph(projectRoot);
    affectedShots = await resolveAffectedShots(projectRoot, writtenRecord, graph);
    refresh = await refreshContentTree(projectRoot, writtenRecord, graph, affectedShots);
    const mediaFingerprints = await scopedMediaFingerprints(projectRoot, affectedShots);
    impact = {
      affectedShotIds: affectedShots,
      shots: affectedShots.flatMap((shotId) => {
        const mediaFingerprint = mediaFingerprints.get(shotId);
        return mediaFingerprint === undefined ? [] : [{ shotId, mediaFingerprint }];
      }),
    };
  } catch (error: unknown) {
    console.warn(
      `[write-executor] 提案 ${record.id} 写后分析或刷新失败，已降级保留写入回执与可撤回备份：`,
      error instanceof Error ? error.message : String(error),
    );
  }

  const writeResult: ProposalWriteResult = {
    at,
    mode,
    status: "written",
    files: writtenFiles,
    impact,
    ...(refresh === undefined ? {} : { refresh }),
    ...(auto ? { autoApplied: true } : {}),
  };
  const writtenPaths = writtenFiles.filter((f) => f.status === "written").map((f) => f.relPath);
  try {
    await store.transition(record.id, "archived");
  } catch (archiveError: unknown) {
    // 归档迁移（如 Windows 暂态占用 pending/<id>/ 备份目录）失败时，先保住已写回执并退回 pending，
    // 避免提案卡死在 applying 且 writeResult=null 导致无法撤回或丢失基线/联动。
    let fallbackRecord = record;
    try {
      await store.transition(record.id, "pending");
      fallbackRecord = await store.update(record.id, (rec) => ({
        ...rec,
        flags: settleFlags(rec.flags, "failed"),
        writeResult,
      }));
    } catch {
      fallbackRecord = await store.update(record.id, (rec) => ({
        ...rec,
        flags: settleFlags(rec.flags, "failed"),
        writeResult,
      })).catch(() => record);
    }
    await syncBaselineAfterDesktopWrite(projectRoot, [
      ...writtenPaths,
      ...(refresh?.assemble.changedFiles ?? []),
    ]).catch(() => undefined);
    await applyUpstreamCascadeForPathsUnlocked(projectRoot, {
      relPaths: writtenPaths,
      ...(record.shotIds ? { shotIds: record.shotIds } : {}),
      ...(graph ? { graph } : {}),
      proposalId: record.id,
      reason: `提案 ${record.id} 已写入但归档失败`,
    }).catch(() => undefined);
    return {
      ok: false,
      code: "archive-failed",
      message: `提案 ${record.id} 正文已写入，但归档备份目录失败（${errorToMessage(archiveError)}）；已保留写入回执与可撤回备份，请稍后重试或撤回。`,
      record: fallbackRecord,
    };
  }
  const updated = await store.update(record.id, (rec) => ({
    ...rec,
    flags: settleFlags(rec.flags, "written"),
    writeResult,
  }));
  onEvent?.({
    type: "write.applied",
    proposalId: record.id,
    mode,
    files: writtenFiles.flatMap((file) =>
      file.status === "written" && file.postSha256 !== undefined
        ? [{ relPath: file.relPath, postSha256: file.postSha256 }]
        : [],
    ),
    ...(auto ? { autoApplied: true } : {}),
  });
  if (refresh?.verify.ok === true) {
    onEvent?.({ type: "verify.passed", proposalId: record.id, affectedShots });
  }
  await syncBaselineAfterDesktopWrite(projectRoot, [
    ...writtenPaths,
    ...(refresh?.assemble.changedFiles ?? []),
  ]).catch(() => undefined);
  await applyUpstreamCascadeForPathsUnlocked(projectRoot, {
    relPaths: writtenPaths,
    shotIds: affectedShots,
    ...(graph === undefined ? {} : { graph }),
    proposalId: record.id,
    reason: `AI 提案 ${record.id} 已修改上游文档`,
  }).catch(() => undefined);
  await markPendingProposalsStaleForFiles(
    store,
    writtenFiles.filter((f) => f.status === "written").map((f) => f.relPath),
    `同文件已被提案 ${record.id} 写入覆盖，原待确认提案自动过期。`,
    record.id,
  ).catch(() => undefined);
  return { ok: true, record: updated };
}

/** 已持有项目写锁时，根据本次写入的上游文稿路径自动计算受影响镜头并登记 4 级联动标记。 */
export async function applyUpstreamCascadeForPathsUnlocked(
  projectRoot: string,
  input: {
    relPaths: readonly string[];
    shotIds?: readonly string[];
    graph?: ShotGraph;
    proposalId?: string;
    reason: string;
  },
): Promise<void> {
  const posixPaths = input.relPaths.map((rel) => toPosix(rel));
  const upstreamTouched = posixPaths.some(
    (posix) =>
      !isReadOnlySummarySheet(posix)
      && !posix.startsWith(`${STEP_DIR_BY_NUMBER[4]}/`)
      && !posix.startsWith(`${STEP_DIR_BY_NUMBER[5]}/`),
  );
  if (!upstreamTouched) return;
  const graph = input.graph ?? (await buildShotGraph(projectRoot));
  const affectedShots = await resolveAffectedShots(
    projectRoot,
    {
      targets: posixPaths.map((relPath) => ({ relPath })),
      ...(input.shotIds ? { shotIds: input.shotIds } : {}),
    },
    graph,
  );
  const hasPlanningWrite = posixPaths.some((rel) => rel.startsWith(`${STEP_DIR_BY_NUMBER[1]}/`));
  const hasSettingWrite = posixPaths.some((rel) => rel.startsWith(`${STEP_DIR_BY_NUMBER[2]}/`));
  const hasPlanningOrSetting = hasPlanningWrite || hasSettingWrite;
  if (affectedShots.length === 0 && !hasPlanningOrSetting) return;
  const changeKind = hasPlanningWrite ? "global-script-rebuild" : hasSettingWrite ? "setting-entity" : "shot-detail";
  await applyCascadeImpactUnlocked(projectRoot, {
    changeKind,
    targetShotIds: affectedShots,
    allShotIds: graph.shots.map((s) => s.id),
    scope: "all",
    ...(input.proposalId ? { proposalId: input.proposalId } : {}),
    reason: input.reason,
  });
}

export type RollbackOutcome =
  | { ok: true; record: ProposalRecord }
  | { ok: false; code: string; message: string; record?: ProposalRecord };

/**
 * 撤回写入：按提案附属目录中的备份回写 + 哈希重验。
 * 适用于 已写入（archived）提案的撤回（撤回事实入归档记录），也适用于 部分失败回到 pending
 * 的提案清理已写部分。撤回前先逐文件验证当前哈希仍等于写后哈希，任一漂移即整体拒绝（绝不覆盖外部改动）。
 */
export async function rollbackProposalWrite(
  options: WriteExecutorOptions,
  record: ProposalRecord,
): Promise<RollbackOutcome> {
  return withProjectWriteLock(options.projectRoot, async () => {
    const current = await options.store.get(record.id);
    if (current === null) return { ok: false, code: "proposal-not-found", message: "提案不存在。" };
    return rollbackProposalWriteLocked(options, current);
  });
}

async function rollbackProposalWriteLocked(options: WriteExecutorOptions, record: ProposalRecord): Promise<RollbackOutcome> {
  const { projectRoot, store } = options;
  const now = options.now ?? (() => new Date());
  const at = now().toISOString();

  if (record.status === "applying") {
    return { ok: false, code: "invalid-state", message: `提案 ${record.id} 正在写入中，无法撤回。` };
  }
  const writeResult = record.writeResult;
  if (writeResult === null) {
    return { ok: false, code: "nothing-to-rollback", message: `提案 ${record.id} 从未执行过写入，无可撤回内容。` };
  }
  if (writeResult.rolledBack !== undefined && writeResult.rolledBack !== null) {
    return {
      ok: false,
      code: "already-rolled-back",
      message: `提案 ${record.id} 已于 ${writeResult.rolledBack.at} 撤回过，不能重复撤回。`,
    };
  }
  const writtenFiles = writeResult.files.filter(
    (file) =>
      file.status === "written" &&
      file.backupRelPath !== undefined &&
      file.preSha256 !== undefined &&
      file.postSha256 !== undefined,
  );
  if (writtenFiles.length === 0) {
    return { ok: false, code: "nothing-to-rollback", message: "回执中没有已写入且有备份的文件，无可撤回内容。" };
  }

  const attachmentRoot = proposalAttachmentRoot(projectRoot, record.id, record.status);

  // 预检：逐文件当前哈希必须仍等于写后哈希；任一漂移整体拒绝（撤回绝不覆盖外部改动）。
  const drifted: string[] = [];
  for (const file of writtenFiles) {
    const resolved = safeResolveProjectPath(projectRoot, file.relPath);
    if (resolved.ok === false) {
      drifted.push(file.relPath);
      continue;
    }
    try {
      const pathCheck = await assertSafeProjectPathNoSymlink(projectRoot, resolved.absolutePath, file.relPath);
      if (!pathCheck.exists) {
        drifted.push(file.relPath);
        continue;
      }
      const current = await readFile(resolved.absolutePath, "utf8");
      if (sha256Of(current) !== file.postSha256) drifted.push(file.relPath);
    } catch (error: unknown) {
      if (error instanceof UnsafePathError) {
        return {
          ok: false,
          code: "rollback-failed",
          message: `路径不安全，撤回已拒绝：${file.relPath}（${error.message}）。`,
          record,
        };
      }
      drifted.push(file.relPath);
    }
  }
  if (drifted.length > 0) {
    return {
      ok: false,
      code: "rollback-drift",
      message:
        `以下文件在写入后又被外部修改，撤回将覆盖这些改动，已整体拒绝：${drifted.join("、")}。` +
        "如确认要覆盖，请先人工处理这些文件。",
      record,
    };
  }

  // 预检全部备份文件存在、无符号链接且哈希等于 preSha256，防止回写中途才发现备份缺失/损坏造成半恢复锁死。
  const verifiedBackups = new Map<string, string>();
  const resolvedTargets = new Map<string, string>();
  for (const file of writtenFiles) {
    const resolved = safeResolveProjectPath(projectRoot, file.relPath);
    if (resolved.ok === false) {
      return {
        ok: false,
        code: "rollback-failed",
        message: `目标路径不合法，撤回前预检已拒绝：${file.relPath}。`,
        record,
      };
    }
    resolvedTargets.set(file.relPath, resolved.absolutePath);
    if (file.created === true) continue;
    const backupPath =
      file.backupRelPath !== undefined ? resolveBackupPath(attachmentRoot, file.backupRelPath) : null;
    if (backupPath === null) {
      return {
        ok: false,
        code: "rollback-failed",
        message: `备份路径不合法，撤回前预检已拒绝：${file.relPath}。`,
        record,
      };
    }
    try {
      await assertSafeProjectPathNoSymlink(projectRoot, backupPath, file.backupRelPath ?? file.relPath);
      const backupContent = await readFile(backupPath, "utf8");
      if (sha256Of(backupContent) !== file.preSha256) {
        return {
          ok: false,
          code: "rollback-failed",
          message: `备份文件哈希与写入前原文不一致，撤回前预检已拒绝：${file.relPath}。`,
          record,
        };
      }
      verifiedBackups.set(file.relPath, backupContent);
    } catch (error: unknown) {
      return {
        ok: false,
        code: "rollback-failed",
        message: `备份缺失或不可读，撤回前预检已拒绝：${file.relPath}（${errorToMessage(error)}）。`,
        record,
      };
    }
  }

  // 回写 + 哈希重验（重验或写入失败立即停，同步已恢复部分基线并如实上报）。
  const restored: string[] = [];
  for (const file of writtenFiles) {
    const absTarget = resolvedTargets.get(file.relPath)!;
    if (file.created === true) {
      try {
        const pathCheck = await assertSafeProjectPathNoSymlink(projectRoot, absTarget, file.relPath);
        if (pathCheck.exists) {
          await rm(absTarget, { force: true });
        }
      } catch (error: unknown) {
        if (restored.length > 0) {
          await syncBaselineAfterDesktopWrite(projectRoot, restored).catch(() => undefined);
        }
        return {
          ok: false,
          code: "rollback-failed",
          message: `路径不安全，拒绝删除：${file.relPath}（${errorToMessage(error)}；已恢复 ${restored.length} 个文件）。`,
          record,
        };
      }
      restored.push(file.relPath);
      continue;
    }
    const backupContent = verifiedBackups.get(file.relPath)!;
    try {
      await atomicWriteFile(absTarget, backupContent, { allowedRoot: projectRoot });
      await assertSafeProjectPathNoSymlink(projectRoot, absTarget, file.relPath);
      const after = await readFile(absTarget, "utf8");
      if (sha256Of(after) !== file.preSha256) {
        if (restored.length > 0) {
          await syncBaselineAfterDesktopWrite(projectRoot, restored).catch(() => undefined);
        }
        return {
          ok: false,
          code: "rollback-verify-failed",
          message:
            `撤回后哈希重验失败：${file.relPath}（已恢复 ${restored.length} 个文件；` +
            "本文件当前内容与备份不一致，请人工核查）。",
          record,
        };
      }
    } catch (error: unknown) {
      if (restored.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, restored).catch(() => undefined);
      }
      return {
        ok: false,
        code: "rollback-failed",
        message: `撤回写入失败：${file.relPath}（${errorToMessage(error)}；已恢复 ${restored.length} 个文件）。`,
        record,
      };
    }
    restored.push(file.relPath);
  }

  // 撤回后重跑内容树整理，防止 00_镜头总表 / 01_分镜总表 / 第 4、5 步发片提示词总单残留被撤回的旧内容。
  let assembledChangedFiles: string[] = [];
  try {
    const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
    assembledChangedFiles = assembled.changes
      .filter((change) => change.kind !== "unchanged")
      .map((change) => change.relPath);
  } catch (error: unknown) {
    console.warn(
      `[write-executor] 提案 ${record.id} 撤回后重整内容树失败（源文件已恢复）：`,
      errorToMessage(error),
    );
  }

  await removeCascadeImpactsByProposalUnlocked(projectRoot, record.id);
  await syncBaselineAfterDesktopWrite(projectRoot, [...restored, ...assembledChangedFiles]);

  const updated = await store.update(record.id, (rec) => ({
    ...rec,
    flags: settleFlags(rec.flags, "rolled-back"),
    writeResult: {
      ...writeResult,
      rolledBack: { at, files: restored, verified: true },
    },
  }));
  return { ok: true, record: updated };
}
