import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CliUserError } from "../cli-errors.js";
import { assertNoSymlinkInsideRoot } from "../fs-utils.js";
import { withProjectFileLock } from "../project-file-lock.js";
import type { LibTvAnchorState, LibTvProjectBinding, LibTvState } from "./types.js";

/**
 * 按 token 查找锚点状态，优先返回带有非空 finalNodeId/nodeId 的最新有效记录，
 * 避免历史脏数据中的空 nodeId 占位记录遮蔽已重新上传的有效锚点。
 */
export function findBestAnchorByToken(
  anchors: readonly LibTvAnchorState[] | undefined,
  token: string
): LibTvAnchorState | undefined {
  if (!anchors || anchors.length === 0) return undefined;
  const normalizedTarget = token.replace(/^@/u, "").trim();
  let fallback: LibTvAnchorState | undefined;
  for (let i = anchors.length - 1; i >= 0; i -= 1) {
    const candidate = anchors[i]!;
    const matches =
      candidate.token === token ||
      (normalizedTarget.length > 0 && candidate.token.replace(/^@/u, "").trim() === normalizedTarget);
    if (!matches) continue;
    if (candidate.finalNodeId?.trim() || candidate.nodeId?.trim()) {
      return candidate;
    }
    if (!fallback) fallback = candidate;
  }
  return fallback;
}

const BINDING_FILE = ".libtv/project.json";
const STATE_FILE = ".libtv/state.json";
const TRANSIENT_FS_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

export interface ReadLibTvJsonOptions {
  /** 为 true 时，文件存在但 JSON 损坏或结构无效会抛出 CliUserError；默认 false（供只读视图兼容）返回 null。 */
  strict?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalId(value: unknown): boolean {
  return value === undefined || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isValidBindingShape(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  return (
    isOptionalString(value.projectUuid) &&
    isOptionalId(value.workspaceId) &&
    isOptionalId(value.teamId) &&
    isOptionalString(value.groupNodeKey)
  );
}

function isValidStateShape(value: unknown): value is LibTvState {
  if (!isPlainObject(value)) return false;
  return (
    Array.isArray(value.anchors) &&
    Array.isArray(value.keyframes) &&
    Array.isArray(value.videos)
  );
}

async function retryTransientFsError<T>(operation: () => Promise<T>): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!isTransient || attempt >= TRANSIENT_FS_RETRY_DELAYS_MS.length) {
        throw error;
      }
      const delayMs = TRANSIENT_FS_RETRY_DELAYS_MS[attempt];
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.ensureDir(directory);
  const temp = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  );
  const buffer = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await retryTransientFsError(() => rename(temp, filePath));
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function libTvDir(projectRoot: string): string {
  return path.join(projectRoot, ".libtv");
}

export function bindingPath(projectRoot: string): string {
  return path.join(libTvDir(projectRoot), "project.json");
}

export function statePath(projectRoot: string): string {
  return path.join(libTvDir(projectRoot), "state.json");
}

export function assertStateMatchesBinding(
  state: Pick<LibTvState, "projectUuid"> | null | undefined,
  bindingProjectUuid: string | undefined
): void {
  const stateUuid = state?.projectUuid?.trim();
  const bindingUuid = bindingProjectUuid?.trim();
  if (stateUuid && bindingUuid && stateUuid !== bindingUuid) {
    throw new CliUserError(
      `本地状态文件 (.libtv/state.json) 绑定的画布 (${stateUuid}) 与当前 .libtv/project.json 绑定的画布 (${bindingUuid}) 不一致。请切回原画布，或先手动备份/重置 .libtv/state.json 后再执行。`
    );
  }
}

/**
 * 解析并校验 `.libtv/` 下目标路径的内层符号链接边界：
 * - 允许桌面端 Strategy B 目录联结（Junction）作为 `projectRoot` 本身（先 `fs.stat` 确认目录再 `realpath`）；
 * - 拒绝指向不存在目标的悬空符号链接 `projectRoot`；
 * - 对规范化真实根目录 `realRoot` 内部的 `.libtv/` 及子文件严格执行 `assertNoSymlinkInsideRoot`，
 *   任何内层符号链接均抛出 `CliUserError`。
 */
export async function resolveSafeLibTvFilePath(
  projectRoot: string,
  relSegments: readonly string[],
  label: string
): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await fs.stat(resolvedRoot).catch(async (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      const lstat = await fs.lstat(resolvedRoot).catch(() => null);
      if (lstat?.isSymbolicLink()) {
        throw new CliUserError(`${label}所在根目录是无效符号链接，已拒绝操作：${resolvedRoot}`);
      }
      return null;
    }
    throw error;
  });
  if (!rootStat) {
    return null;
  }
  if (!rootStat.isDirectory()) {
    throw new CliUserError(`${label}所在根目录不是普通目录：${resolvedRoot}`);
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const targetPath = path.join(realRoot, ...relSegments);
  await assertNoSymlinkInsideRoot(realRoot, targetPath, label);
  return targetPath;
}

export async function readBinding(
  projectRoot: string,
  options: ReadLibTvJsonOptions = {}
): Promise<LibTvProjectBinding | null> {
  const file = await resolveSafeLibTvFilePath(projectRoot, [".libtv", "project.json"], BINDING_FILE);
  if (!file) {
    return null;
  }
  const strict = options.strict === true;
  let raw: string;
  try {
    raw = await retryTransientFsError(() => fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    if (strict) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliUserError(`读取 ${BINDING_FILE} 失败: ${detail}`);
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (strict) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliUserError(`${BINDING_FILE} 内容损坏，无法解析 JSON（已中止以免覆盖绑定信息）: ${detail}`);
    }
    return null;
  }

  if (!isValidBindingShape(parsed)) {
    if (strict) {
      throw new CliUserError(`${BINDING_FILE} 结构无效（必须是对象且字段类型正确，已中止以免覆盖绑定信息）。`);
    }
    return null;
  }

  const data = parsed as Partial<LibTvProjectBinding>;
  if (!data.projectUuid && !data.workspaceId) {
    return null;
  }
  return {
    projectUuid: data.projectUuid,
    workspaceId: data.workspaceId,
    teamId: data.teamId,
    groupNodeKey: data.groupNodeKey
  };
}

export interface BoundLibTvProjectBinding extends LibTvProjectBinding {
  projectUuid: string;
}

export async function requireBinding(projectRoot: string): Promise<BoundLibTvProjectBinding> {
  const binding = await readBinding(projectRoot, { strict: true });
  if (!binding?.projectUuid) {
    throw new CliUserError(
      `缺少画布：请在 ${projectRoot} 执行 cranefilm libtv project use <画布UUID> 写入 ${BINDING_FILE}`
    );
  }
  return { ...binding, projectUuid: binding.projectUuid };
}

async function writeBindingUnlocked(projectRoot: string, binding: LibTvProjectBinding): Promise<void> {
  const safePath =
    (await resolveSafeLibTvFilePath(projectRoot, [".libtv", "project.json"], BINDING_FILE)) ??
    bindingPath(projectRoot);
  await writeJsonAtomic(safePath, binding);
}

async function clearBindingUnlocked(projectRoot: string): Promise<void> {
  const safePath = await resolveSafeLibTvFilePath(projectRoot, [".libtv", "project.json"], BINDING_FILE);
  if (!safePath) return;
  await fs.remove(safePath);
}

export async function writeBinding(projectRoot: string, binding: LibTvProjectBinding): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    await writeBindingUnlocked(projectRoot, binding);
  });
}

export async function clearBinding(projectRoot: string): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    await clearBindingUnlocked(projectRoot);
  });
}

export async function writeGroupBinding(projectRoot: string, groupNodeKey: string): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    const binding = (await readBinding(projectRoot, { strict: true })) ?? { projectUuid: "" };
    if (!binding.projectUuid) {
      throw new CliUserError(`缺少项目：请先执行 cranefilm libtv project use <项目UUID> 写入 ${BINDING_FILE}`);
    }
    await writeBindingUnlocked(projectRoot, { ...binding, groupNodeKey });
  });
}

export async function clearGroupBinding(projectRoot: string): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    const binding = await readBinding(projectRoot, { strict: true });
    if (!binding) return;
    const { groupNodeKey: _groupNodeKey, ...rest } = binding;
    await writeBindingUnlocked(projectRoot, rest);
  });
}

export async function writeWorkspaceBinding(projectRoot: string, workspaceId: number | string, teamId?: number | string): Promise<LibTvProjectBinding> {
  return withProjectFileLock(projectRoot, "project-write", async () => {
    const binding: LibTvProjectBinding = { workspaceId, teamId };
    await writeBindingUnlocked(projectRoot, binding);
    return binding;
  });
}

export async function clearWorkspaceBinding(projectRoot: string): Promise<LibTvProjectBinding | null> {
  return withProjectFileLock(projectRoot, "project-write", async () => {
    const binding = await readBinding(projectRoot, { strict: true });
    if (!binding) return null;
    const { workspaceId: _workspaceId, teamId: _teamId, ...rest } = binding;
    if (rest.projectUuid) {
      await writeBindingUnlocked(projectRoot, rest);
      return rest;
    }
    await clearBindingUnlocked(projectRoot);
    return null;
  });
}

export async function readState(
  projectRoot: string,
  options: ReadLibTvJsonOptions = {}
): Promise<LibTvState | null> {
  const file = await resolveSafeLibTvFilePath(projectRoot, [".libtv", "state.json"], STATE_FILE);
  if (!file) {
    return null;
  }
  const strict = options.strict === true;
  let raw: string;
  try {
    raw = await retryTransientFsError(() => fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    if (strict) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliUserError(`读取 ${STATE_FILE} 失败: ${detail}`);
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (strict) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliUserError(`${STATE_FILE} 内容损坏，无法解析 JSON（已中止以免覆盖记录或重复计费生成）: ${detail}`);
    }
    return null;
  }

  if (!isValidStateShape(parsed)) {
    if (strict) {
      throw new CliUserError(`${STATE_FILE} 结构无效（anchors/keyframes/videos 必须是数组，已中止以免覆盖记录或重复计费生成）。`);
    }
    return null;
  }

  return parsed;
}

async function writeStateUnlocked(projectRoot: string, state: LibTvState): Promise<void> {
  const safePath =
    (await resolveSafeLibTvFilePath(projectRoot, [".libtv", "state.json"], STATE_FILE)) ??
    statePath(projectRoot);
  await writeJsonAtomic(safePath, state);
}

export async function writeState(projectRoot: string, state: LibTvState): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    await writeStateUnlocked(projectRoot, state);
  });
}

/**
 * 短临界区跨进程加锁读-改-原子写 `.libtv/state.json`。
 * 严禁在回调内发起远端网络请求或长时轮询；所有远端调用应在锁外完成后再通过本函数合并落盘。
 */
export async function mutateLibTvState<T>(
  projectRoot: string,
  updater: (
    state: LibTvState | null
  ) => Promise<{ state?: LibTvState; result: T }> | { state?: LibTvState; result: T }
): Promise<T> {
  return withProjectFileLock(projectRoot, "project-write", async () => {
    const latest = await readState(projectRoot, { strict: true });
    const outcome = await updater(latest);
    if (outcome.state !== undefined) {
      outcome.state.updatedAt = new Date().toISOString();
      await writeStateUnlocked(projectRoot, outcome.state);
    }
    return outcome.result;
  });
}

/**
 * 在跨进程项目写锁与防符号链接校验保护下原子写入 `.libtv/` 下的 JSON 文件（如 order-contracts.json）。
 */
export async function writeLibTvJsonLocked(
  projectRoot: string,
  filePath: string,
  label: string,
  data: unknown
): Promise<void> {
  await withProjectFileLock(projectRoot, "project-write", async () => {
    const rel = path.relative(path.resolve(projectRoot), path.resolve(filePath));
    const relSegments = rel.split(path.sep).filter((segment) => segment.length > 0);
    const safePath =
      rel && !rel.startsWith("..") && !path.isAbsolute(rel)
        ? ((await resolveSafeLibTvFilePath(projectRoot, relSegments, label)) ?? filePath)
        : (await assertNoSymlinkInsideRoot(projectRoot, filePath, label), filePath);
    await writeJsonAtomic(safePath, data);
  });
}

export async function resolveProjectRoot(projectOption: string | undefined, cwd: string): Promise<string> {
  if (projectOption) {
    const resolved = path.resolve(cwd, projectOption);
    if (!(await fs.pathExists(resolved))) {
      throw new CliUserError(`项目目录不存在: ${resolved}`);
    }
    return resolved;
  }
  const hasBinding = await readBinding(cwd);
  const hasConfig = await fs.pathExists(path.join(cwd, "project.config.yaml"));
  if (hasBinding || hasConfig) {
    return cwd;
  }
  throw new CliUserError(
    `缺少项目：请使用 --project <path> 传入本地项目目录，或在当前目录执行 cranefilm libtv project use <项目UUID>`
  );
}
