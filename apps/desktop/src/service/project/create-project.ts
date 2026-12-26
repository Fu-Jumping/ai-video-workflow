// 桌面端「从空文件夹新建项目」——service 层。
// 合同：所选文件夹就是项目根（不再在它下面套一层同名目录）；只对「已存在且完全为空」的目录写入，
// 任何拒绝路径都只读、零覆盖。初始化不另造一套模板，直接复用 CLI 的 createProject，
// 这样 pack 模板、内容树骨架、AGENTS/IDE 同步与 CLI `init` 完全同源；成功后再用只读的
// openProject 复验一次，保证「新建完立即可打开」不是靠巧合。
// 所有失败折叠为 ProjectCreateError（错误码 + 人能处理的信息 + 做法），不裸崩。
import { lstat, mkdir, mkdtemp, readdir, realpath, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import { DEFAULT_PACK, DEFAULT_VIDEO_PLATFORM, SCRIPT_FILE, STEP_DIR_BY_NUMBER, SUPPORTED_IDES } from "cranefilm/lib/constants";
import { createProject, type ExtendedCreateProjectOptions } from "cranefilm/lib/init";
import { validateSafeDirectoryName } from "cranefilm/lib/name-validation";
import { findContainingProjectRoot, isToolRepositoryRoot } from "cranefilm/lib/project-root";
import { initOrReadReviewBaseline } from "cranefilm/lib/review-queue";
import type { Ide, KeyframeMode, WorkflowProfile } from "cranefilm/lib/types";

import { atomicWriteFile } from "./atomic-write.js";
import { renameWithTransientRetry, unlinkWithTransientRetry } from "./fs-transient-retry.js";
import { openProject } from "./open-project.js";

export type StarterMode = "idea" | "outline" | "script";

export interface CreateProjectRequest {
  path: string;
  projectName?: string;
  starterMode?: StarterMode;
  initialScript?: string;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  ide?: Ide;
}

/** 新建失败的错误码（与 error-guidance.ts 的界面做法一一对应）。 */
export type ProjectCreateErrorCode =
  /** 路径为空、或目标文件夹不存在。 */
  | "create-path-not-found"
  /** 路径存在但不是文件夹。 */
  | "create-not-a-directory"
  /** 选中的是盘符根、用户主目录、桌面、文档目录或工具仓库根目录等高危位置。 */
  | "create-unsafe-directory"
  /** 目标文件夹已经是创作项目。 */
  | "create-existing-project"
  /** 目标文件夹非空：绝不覆盖用户已有内容。 */
  | "create-directory-not-empty"
  /** 目标文件夹位于另一个项目内部。 */
  | "create-nested-project"
  /** 文件夹名不符合命名规则。 */
  | "create-invalid-name"
  /** 初始化过程中的其他意外失败。 */
  | "create-failed";

/** 新建失败的结构化错误：错误码 + 人话信息 + 可选做法。 */
export class ProjectCreateError extends Error {
  readonly code: ProjectCreateErrorCode;
  readonly hint?: string;

  constructor(code: ProjectCreateErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "ProjectCreateError";
    this.code = code;
    this.hint = hint;
  }
}

/** 纯函数规划结果：所选目录即项目根。 */
export interface CreateTargetPlan {
  /** 项目根的绝对路径（= 用户在目录窗里选中的那个文件夹）。 */
  projectRoot: string;
  /** CLI createProject 需要的父目录。 */
  targetRoot: string;
  /** 项目名：路径末段，与 openProject 的 basename 口径一致。 */
  projectName: string;
}

function normalizePathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isProtectedSystemDirectory(candidatePath: string): boolean {
  const resolved = path.resolve(candidatePath);
  if (path.parse(resolved).root === resolved) return true;
  const home = os.homedir();
  if (home.trim().length > 0) {
    const blocked = [
      home,
      path.join(home, "Desktop"),
      path.join(home, "桌面"),
      path.join(home, "Documents"),
      path.join(home, "文档"),
    ];
    const key = normalizePathKey(resolved);
    if (blocked.some((item) => normalizePathKey(item) === key)) return true;
  }
  return false;
}

/**
 * 把用户选定的目录拆成初始化所需三元组的纯函数（不读盘、不写盘）。
 * 高危位置与不符合命名的文件夹名在此就地拒绝，避免带着坏输入进入写入链。
 */
export function planCreateTarget(target: string): CreateTargetPlan {
  if (target.trim().length === 0) {
    throw new ProjectCreateError(
      "create-path-not-found",
      "还没有选择要新建项目的文件夹：路径为空。",
      "请用系统目录窗选择一个已经建好的空文件夹。",
    );
  }
  const resolvedTarget = path.resolve(target);
  if (isProtectedSystemDirectory(resolvedTarget)) {
    throw new ProjectCreateError(
      "create-unsafe-directory",
      `这个位置不能直接作为创作项目目录：${resolvedTarget}`,
      "盘符根目录、用户主目录、桌面或文档目录不宜直接当成项目根。请先在里面建一个专属空子文件夹后再选择。",
    );
  }
  // 校验「原始输入的最后一段」而不是 resolve 之后的 basename：path.resolve 会吃掉
  // 末尾的 .. 与空格，先把坏名字吞掉再当成合法目录，等于悄悄改了用户选中的文件夹。
  const rawName = target.split(/[\\/]/u).filter((segment) => segment.length > 0).at(-1) ?? "";
  try {
    validateSafeDirectoryName(rawName, "项目文件夹名");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProjectCreateError(
      "create-invalid-name",
      `文件夹名不能用作项目名：${rawName}（${reason}）`,
      "请把文件夹改成普通的中文或英文名称：不要以点或空格结尾，不要用系统保留名，也不要含控制字符。",
    );
  }
  const projectRoot = resolvedTarget;
  const projectName = path.basename(projectRoot);
  return { projectRoot, targetRoot: path.dirname(projectRoot), projectName };
}

/** 写盘前的只读预检：任何一条不满足都在第一个字节写入之前拒绝。 */
async function assertCreateTarget(plan: CreateTargetPlan): Promise<void> {
  if (isProtectedSystemDirectory(plan.projectRoot) || (await isToolRepositoryRoot(plan.projectRoot))) {
    throw new ProjectCreateError(
      "create-unsafe-directory",
      `这个位置受到保护，不能直接建为创作项目：${plan.projectRoot}`,
      "请在桌面或个人目录内先新建一个专用空文件夹，再选择那个子文件夹来创建项目。",
    );
  }
  const targetStat = await stat(plan.projectRoot).catch(() => null);
  if (targetStat === null) {
    throw new ProjectCreateError(
      "create-path-not-found",
      `要新建项目的文件夹不存在：${plan.projectRoot}`,
      "请先在资源管理器里建好这个空文件夹，再用「新建项目」选中它。",
    );
  }
  if (!targetStat.isDirectory()) {
    throw new ProjectCreateError(
      "create-not-a-directory",
      `所选路径不是文件夹：${plan.projectRoot}`,
      "「新建项目」只能选文件夹，不能选文件或快捷方式。",
    );
  }

  const realTarget = await realpath(plan.projectRoot).catch(() => plan.projectRoot);
  if (isProtectedSystemDirectory(realTarget) || (await isToolRepositoryRoot(realTarget))) {
    throw new ProjectCreateError(
      "create-unsafe-directory",
      `这个目录指向系统或工具保留位置，不能直接新建项目：${plan.projectRoot}`,
      "请另选一个普通的专用空文件夹来建立项目。",
    );
  }

  const configStat = await stat(path.join(plan.projectRoot, "project.config.yaml")).catch(() => null);
  if (configStat !== null) {
    throw new ProjectCreateError(
      "create-existing-project",
      `这个文件夹已经是创作项目，不会被覆盖：${plan.projectRoot}`,
      "想继续这个项目请用「打开项目」；想另起一个请新建另一个空文件夹。",
    );
  }

  // 从父目录向上找，命中已有项目即拒绝嵌套。
  const containingProject = await findContainingProjectRoot(plan.targetRoot);
  if (containingProject !== null) {
    throw new ProjectCreateError(
      "create-nested-project",
      `不能在已有项目内部新建项目：${containingProject}`,
      "请到该项目文件夹之外另选一个空文件夹。",
    );
  }

  const entries = await readdir(plan.projectRoot);
  if (entries.length > 0) {
    throw new ProjectCreateError(
      "create-directory-not-empty",
      `所选文件夹不是空的，已中止以免覆盖：${plan.projectRoot}`,
      "请换一个全新的空文件夹，或先把里面已有的文件移走。",
    );
  }
}

/** 把初始化阶段的任何异常折叠为结构化错误；已知错误码原样透传。 */
export function foldCreateError(error: unknown): ProjectCreateError {
  if (error instanceof ProjectCreateError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ProjectCreateError(
    "create-failed",
    `新建项目失败：${message}`,
    "请确认文件夹可写、磁盘空间充足，然后换一个空文件夹重试；反复失败请把错误码反馈给维护者。",
  );
}

// —— 失败安全的写入路径 ——
// CLI 的 createProject 是多步写盘：starter 骨架 → 各步骤目录 → project.config.yaml →
// 内容树整理 → README → IDE 运行镜像。任何一步抛错都会留下「看着像项目、其实缺文件」的目录：
// 用户既打不开它（配置或步骤目录不全），也无法重试（重试会撞上「目录非空」拒绝）。
// 所以桌面端不就地写：先把整个项目建在所选目录旁边的一次性临时目录里，通过只读校验后
// 再「换名」发布到用户选中的那一层。失败时用户目录从头到尾没被写过，临时目录由我们自己
// 创建、自己回收，删除范围有明确上界。

/** 临时目录前缀：只回收带这个前缀、且严格位于所选目录父层之内的目录。 */
const STAGING_PREFIX = ".avw-create-";

/** 一次清理的结果：清干净了 / 因「无法确认目录身份」主动跳过 / 删了但没删干净。 */
interface CleanupResult {
  /** 临时目录是否已经不在了（清理完成，或本来就没有）。 */
  cleaned: boolean;
  /** 是否因为无法确认「还是本次创建的那个真实目录」而主动放弃删除。 */
  skippedUnsafe: boolean;
}

const CLEANED: CleanupResult = { cleaned: true, skippedUnsafe: false };

/** 在所选目录旁边开一个一次性临时目录（同卷，发布时才能换名）。 */
async function makeStagingRoot(targetRoot: string): Promise<string> {
  return mkdtemp(path.join(targetRoot, STAGING_PREFIX));
}

/** 目录身份：卷序列号 + 文件索引。目录被换成链接或另一个目录后，这两个值必然改变。 */
interface DirectoryIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * 读取「这是一个普通目录」的身份信息。
 * 不存在、是文件、或是链接（含 Windows junction）时返回 null —— lstat 不跟随链接，
 * junction 在这里会以 isSymbolicLink() === true 被拒掉，因此它永远进不了删除流程。
 */
async function readDirectoryIdentity(dir: string): Promise<DirectoryIdentity | null> {
  const info = await lstat(dir, { bigint: true }).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) return null;
  return { dev: info.dev, ino: info.ino };
}

/** 规范化后比较两个路径（Windows 大小写不敏感）。 */
function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const normalized = path.normalize(value);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return normalize(left) === normalize(right);
}

/**
 * 确认 child 的真实路径就是 parent 下的同名子项。
 * 链接/junction 会把真实路径指到别处，这里必然不相等；这是身份校验之外的第二道独立证据
 * （某些文件系统不回报文件索引号，那时只能靠它）。
 */
async function isRealChildOf(parent: string, child: string): Promise<boolean> {
  const realParent = await realpath(parent).catch(() => null);
  if (realParent === null) return false;
  const realChild = await realpath(child).catch(() => null);
  if (realChild === null) return false;
  return samePath(realChild, path.join(realParent, path.basename(child)));
}

type RemoveOutcome = "removed" | "unsafe" | "partial";

/**
 * 收集阶段（只读）：把待删文件与目录记进 files/dirs，一个字节都不动。
 * 碰到链接立刻返回 false —— 链接指向的内容不属于本次创建，既不能遍历也不能删。
 */
async function collectRemovableTree(dir: string, files: string[], dirs: string[]): Promise<boolean> {
  const entries = await readdir(dir).catch(() => null);
  if (entries === null) return false;
  dirs.push(dir); // 父在前、子在后，删除时倒序即可先清子目录
  for (const name of entries) {
    const full = path.join(dir, name);
    const info = await lstat(full).catch(() => null);
    if (info === null) continue; // 收集期间自己消失了，无需处理
    if (info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      if (!(await collectRemovableTree(full, files, dirs))) return false;
      continue;
    }
    files.push(full);
  }
  return true;
}

/**
 * 先收集、后删除。收集阶段一旦碰到链接就整体放弃（返回 "unsafe"）：此时还没删任何东西，
 * 上层可以如实报告「已跳过清理」而不是「已清理」。
 * 删除沿用逐项 unlink/rmdir（不用递归 rm：本机 vitest worker 下会崩进程，且这里要能逐步兜错）。
 */
async function removeTreeDepthFirst(dir: string): Promise<RemoveOutcome> {
  const files: string[] = [];
  const dirs: string[] = [];
  if (!(await collectRemovableTree(dir, files, dirs))) return "unsafe";
  let ok = true;
  for (const file of files) {
    await unlinkWithTransientRetry(file).catch(() => {
      ok = false;
    });
  }
  for (const sub of [...dirs].reverse()) {
    await rmdir(sub).catch(() => {
      ok = false;
    });
  }
  return ok ? "removed" : "partial";
}

/**
 * 只清理由本次调用创建的一次性临时目录。
 * 四道独立校验，任一不满足就「不删」并如实报告，而不是删完再说已清理：
 * ① 路径是所选目录的直接子项且带本次前缀；② 现在仍然存在且是普通目录（链接/junction 直接拒）；
 * ③ 卷号+文件索引与创建时一致；④ 真实路径没有指到别处。
 */
async function removeStagingRoot(
  stagingRoot: string,
  targetRoot: string,
  identity: DirectoryIdentity | null,
): Promise<CleanupResult> {
  const relative = path.relative(targetRoot, stagingRoot);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) return CLEANED;
  if (!path.basename(stagingRoot).startsWith(STAGING_PREFIX)) return CLEANED;
  // 只承认「所选目录的直接子项」：多层相对路径说明参数已不可信。
  if (relative.includes(path.sep)) return CLEANED;

  const current = await readDirectoryIdentity(stagingRoot);
  if (current === null) {
    // 读不到身份：要么已经不存在（无需清理），要么已被换成文件/链接（不可清理）。
    const remaining = await lstat(stagingRoot).catch(() => null);
    return remaining === null ? CLEANED : { cleaned: false, skippedUnsafe: true };
  }
  if (identity !== null && (current.dev !== identity.dev || current.ino !== identity.ino)) {
    return { cleaned: false, skippedUnsafe: true };
  }
  if (!(await isRealChildOf(targetRoot, stagingRoot))) {
    return { cleaned: false, skippedUnsafe: true };
  }

  const outcome = await removeTreeDepthFirst(stagingRoot);
  if (outcome !== "removed") {
    const remaining = await lstat(stagingRoot).catch(() => null);
    if (remaining === null) return CLEANED;
    return { cleaned: false, skippedUnsafe: outcome === "unsafe" };
  }
  const remaining = await lstat(stagingRoot).catch(() => null);
  return remaining === null ? CLEANED : { cleaned: false, skippedUnsafe: false };
}

/** 发布因换名失败后，目标目录当前的真实状态（用于回执，不允许假设）。 */
interface RestoreState {
  /** 目标是否真的回到了「存在且为空目录」的状态。 */
  restored: boolean;
  /** 人话描述当前实际状态。 */
  detail: string;
}

/**
 * 把用户选中的空文件夹放回去，并如实回报结果。
 * mkdir 失败时不能假设「已恢复」：先看那个路径现在到底是什么，再决定怎么描述。
 */
async function restoreEmptyTargetDir(projectRoot: string): Promise<RestoreState> {
  try {
    await mkdir(projectRoot);
    return { restored: true, detail: "所选文件夹已恢复为空目录" };
  } catch (error: unknown) {
    const rawCode = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
    const code = rawCode ?? "未知错误";
    const current = await lstat(projectRoot).catch(() => null);
    if (current === null) {
      return { restored: false, detail: `所选文件夹现在不存在（恢复失败：${code}）` };
    }
    if (current.isSymbolicLink()) {
      return { restored: false, detail: `所选路径现在是一个链接（恢复失败：${code}）` };
    }
    if (!current.isDirectory()) {
      return { restored: false, detail: `所选路径现在被一个文件占用（恢复失败：${code}）` };
    }
    const entries = await readdir(projectRoot).catch(() => null);
    if (entries !== null && entries.length === 0) {
      return { restored: true, detail: "所选文件夹仍是空目录" };
    }
    return {
      restored: false,
      detail: `所选文件夹现在不是空目录（${entries === null ? "内容读取失败" : `已有 ${entries.length} 项内容`}；恢复失败：${code}）`,
    };
  }
}

/**
 * 把临时目录里「已经生成完整的项目」发布到用户选中的那一层。
 * 关键在 rmdir：它只在目录为空时成功，因此这一刻若目标里出现了外部文件，这里必然失败，
 * 我们据此拒绝发布 —— 既不覆盖，也不会把别人的文件连同临时目录一起删掉。
 * 换名失败时尽力把空文件夹放回原位，但回执只描述真实结果，绝不虚报「已恢复」。
 */
async function publishStagedProject(stagedProjectRoot: string, projectRoot: string): Promise<void> {
  const targetStat = await lstat(projectRoot).catch(() => null);
  if (targetStat !== null && targetStat.isSymbolicLink()) {
    throw new ProjectCreateError(
      "create-failed",
      `所选路径是链接而不是真实文件夹，已停止写入：${projectRoot}`,
      "请改选这个链接指向的那个真实空文件夹。",
    );
  }

  try {
    await rmdir(projectRoot);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason =
      code === "ENOENT" ? "所选文件夹在创建过程中消失了" : "创建过程中所选文件夹里出现了其他文件";
    throw new ProjectCreateError(
      "create-failed",
      `${reason}，已停止写入以免覆盖：${projectRoot}`,
      "本次生成的内容会被清理掉，你的文件不受影响；请检查该文件夹后重试。",
    );
  }

  try {
    await renameWithTransientRetry(stagedProjectRoot, projectRoot);
  } catch (error: unknown) {
    const restore = await restoreEmptyTargetDir(projectRoot);
    const message = error instanceof Error ? error.message : String(error);
    throw new ProjectCreateError(
      "create-failed",
      `项目已生成，但放入所选文件夹时失败：${message}；${restore.detail}`,
      restore.restored
        ? "所选文件夹现在是空目录，可以直接重试。"
        : `请先手动处理 ${projectRoot} 再重试：它现在不是本次创建的那个空目录，本次生成的内容没有写进去。`,
    );
  }
}

/** 失败折叠：区分「已明确说明目标状态的结构化错误」与「意外异常」，并如实交代临时目录去向。 */
function toCreateFailure(error: unknown, cleanup: CleanupResult, stagingRoot: string): ProjectCreateError {
  let leftoverNote = "";
  if (!cleanup.cleaned && stagingRoot.length > 0) {
    leftoverNote = cleanup.skippedUnsafe
      ? `；临时目录现在不像是本次创建的那个文件夹（可能被换成了链接），为免误删已停止自动清理，请手动确认后处理：${stagingRoot}`
      : `；临时目录没有清理干净：${stagingRoot}（可手动删除，不影响再次新建）`;
  }
  if (error instanceof ProjectCreateError) {
    if (leftoverNote.length === 0) return error;
    return new ProjectCreateError(error.code, `${error.message}${leftoverNote}`, error.hint);
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new ProjectCreateError(
    "create-failed",
    `新建项目失败，所选文件夹没有被写入任何内容：${reason}${leftoverNote}`,
    "修好原因后可以直接用同一个空文件夹重试；反复失败请把错误码反馈给维护者。",
  );
}

/**
 * 在选定的空文件夹里建立创作项目并返回项目根。
 * 写盘先在临时目录完成、校验通过后才发布，所以失败时用户目录通常保持原样（仍是空目录），
 * 可以直接重试；成功时目录已含有与 CLI `init` 完全一致的骨架。
 * 唯一的例外是「换名失败且空目录放不回去」：那时错误消息会说明目标目录的真实状态，
 * 不假装已恢复。
 */
export async function createProjectAt(input: string | CreateProjectRequest): Promise<{ projectRoot: string }> {
  const normalized: CreateProjectRequest = typeof input === "string" ? { path: input } : input;
  const starterMode: StarterMode = normalized.starterMode ?? "idea";
  const requestedName = normalized.projectName?.trim();
  let plan: CreateTargetPlan;
  try {
    plan = planCreateTarget(normalized.path);
    if (requestedName !== undefined && requestedName.length > 0) {
      try {
        validateSafeDirectoryName(requestedName, "项目名称");
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ProjectCreateError(
          "create-invalid-name",
          `项目名称不合法：${requestedName}（${reason}）`,
          "请改用常规的中文或英文名称，不要以点或空格结尾，也不要包含系统保留字符。",
        );
      }
    }
    await assertCreateTarget(plan);
  } catch (error: unknown) {
    throw foldCreateError(error);
  }

  const projectName = requestedName && requestedName.length > 0 ? requestedName : plan.projectName;
  const options: ExtendedCreateProjectOptions = {
    targetRoot: plan.targetRoot,
    projectName,
    pack: DEFAULT_PACK,
    ide: normalized.ide ?? "codex",
    imagePlatform: "openai",
    videoPlatform: DEFAULT_VIDEO_PLATFORM,
    startFrom: starterMode === "script" ? "script" : "research",
    force: false,
    ...(normalized.workflowProfile ? { profile: normalized.workflowProfile } : {}),
    ...(normalized.keyframeMode ? { keyframeMode: normalized.keyframeMode } : {}),
  };

  let stagingRoot: string | null = null;
  let stagingIdentity: DirectoryIdentity | null = null;
  let failure: unknown = null;
  try {
    stagingRoot = await makeStagingRoot(plan.targetRoot);
    // 建完立刻记下身份：清理前要与它比对，确认真的是「我们建的那个目录」而不是事后被换上的链接。
    stagingIdentity = await readDirectoryIdentity(stagingRoot);
    const stagedProjectRoot = path.join(stagingRoot, projectName);
    await createProject({ ...options, targetRoot: stagingRoot });
    let wroteInitialScript = false;
    if (starterMode === "script" && normalized.initialScript && normalized.initialScript.trim().length > 0) {
      const trimmed = normalized.initialScript.trim();
      const body = /^#\s+/u.test(trimmed) ? `${trimmed}\n` : `# 剧本\n\n${trimmed}\n`;
      const scriptTarget = path.join(stagedProjectRoot, STEP_DIR_BY_NUMBER[1]!, SCRIPT_FILE);
      await atomicWriteFile(scriptTarget, body, { allowedRoot: stagedProjectRoot });
      wroteInitialScript = true;
    }
    // 写入 initialScript 后立即刷新/初始化审阅基线，确保新建项目即带完整基线且不把 initialScript 误当外部改稿。
    await initOrReadReviewBaseline(stagedProjectRoot, { force: wroteInitialScript });
    // 只读复验：能在临时目录里被现有打开链读出来，才算「生成完整」；不完整就绝不发布。
    await openProject(stagedProjectRoot);
    await publishStagedProject(stagedProjectRoot, plan.projectRoot);
  } catch (error: unknown) {
    failure = error;
  }

  const cleanup =
    stagingRoot === null ? CLEANED : await removeStagingRoot(stagingRoot, plan.targetRoot, stagingIdentity);
  if (failure !== null) throw toCreateFailure(failure, cleanup, stagingRoot ?? "");
  return { projectRoot: plan.projectRoot };
}

/** POST /api/project/create 的入参 schema：与 open 端点同款 strict 纪律，多余字段一律 400。 */
export const createProjectInputSchema = z.object({
  path: z.string().min(1, "path 不能为空"),
  projectName: z.string().trim().min(1).max(120).optional(),
  starterMode: z.enum(["idea", "outline", "script"]).optional(),
  initialScript: z.string().max(500_000).optional(),
  workflowProfile: z.enum(["standard", "agile"]).optional(),
  keyframeMode: z.enum(["all", "on_demand", "skip"]).optional(),
  ide: z.enum(SUPPORTED_IDES as [Ide, ...Ide[]]).optional(),
}).strict();
