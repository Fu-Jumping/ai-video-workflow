import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { CliUserError } from "../cli-errors.js";
import type { LibTvProjectBinding, LibTvState } from "./types.js";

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

export async function readBinding(
  projectRoot: string,
  options: ReadLibTvJsonOptions = {}
): Promise<LibTvProjectBinding | null> {
  const file = bindingPath(projectRoot);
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
      `缺少画布：请在 ${projectRoot} 执行 ai-video-workflow libtv project use <画布UUID> 写入 ${BINDING_FILE}`
    );
  }
  return { ...binding, projectUuid: binding.projectUuid };
}

export async function writeBinding(projectRoot: string, binding: LibTvProjectBinding): Promise<void> {
  await writeJsonAtomic(bindingPath(projectRoot), binding);
}

export async function clearBinding(projectRoot: string): Promise<void> {
  await fs.remove(bindingPath(projectRoot));
}

export async function writeGroupBinding(projectRoot: string, groupNodeKey: string): Promise<void> {
  const binding = (await readBinding(projectRoot, { strict: true })) ?? { projectUuid: "" };
  if (!binding.projectUuid) {
    throw new CliUserError(`缺少项目：请先执行 ai-video-workflow libtv project use <项目UUID> 写入 ${BINDING_FILE}`);
  }
  await writeBinding(projectRoot, { ...binding, groupNodeKey });
}

export async function clearGroupBinding(projectRoot: string): Promise<void> {
  const binding = await readBinding(projectRoot, { strict: true });
  if (!binding) return;
  const { groupNodeKey: _groupNodeKey, ...rest } = binding;
  await writeBinding(projectRoot, rest);
}

export async function writeWorkspaceBinding(projectRoot: string, workspaceId: number | string, teamId?: number | string): Promise<LibTvProjectBinding> {
  const binding: LibTvProjectBinding = { workspaceId, teamId };
  await writeBinding(projectRoot, binding);
  return binding;
}

export async function clearWorkspaceBinding(projectRoot: string): Promise<LibTvProjectBinding | null> {
  const binding = await readBinding(projectRoot, { strict: true });
  if (!binding) return null;
  const { workspaceId: _workspaceId, teamId: _teamId, ...rest } = binding;
  if (rest.projectUuid) {
    await writeBinding(projectRoot, rest);
    return rest;
  }
  await clearBinding(projectRoot);
  return null;
}

export async function readState(
  projectRoot: string,
  options: ReadLibTvJsonOptions = {}
): Promise<LibTvState | null> {
  const file = statePath(projectRoot);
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

export async function writeState(projectRoot: string, state: LibTvState): Promise<void> {
  await writeJsonAtomic(statePath(projectRoot), state);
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
    `缺少项目：请使用 --project <path> 传入本地项目目录，或在当前目录执行 ai-video-workflow libtv project use <项目UUID>`
  );
}
