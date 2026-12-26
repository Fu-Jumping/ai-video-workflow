import { rename, rm, unlink } from "node:fs/promises";

export const DEFAULT_TRANSIENT_FS_RETRY_DELAYS_MS = [15, 30, 60, 120, 250] as const;

export interface TransientFsRetryOptions {
  delaysMs?: readonly number[];
  signal?: AbortSignal;
}

export interface RenameWithTransientRetryOptions extends TransientFsRetryOptions {
  renameImpl?: (sourcePath: string, targetPath: string) => Promise<void>;
}

export interface UnlinkWithTransientRetryOptions extends TransientFsRetryOptions {
  ignoreEnoent?: boolean;
  unlinkImpl?: (targetPath: string) => Promise<void>;
}

export interface RmWithTransientRetryOptions extends TransientFsRetryOptions {
  force?: boolean;
  recursive?: boolean;
  rmImpl?: (targetPath: string, options?: { force?: boolean; recursive?: boolean }) => Promise<void>;
}

export function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function createCancelledFsError(): Error & { code: string } {
  const err = new Error("写入已取消。") as Error & { code: string };
  err.code = "chat-cancelled";
  return err;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createCancelledFsError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createCancelledFsError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runWithTransientFsRetry<T>(
  operation: () => Promise<T>,
  options?: TransientFsRetryOptions,
): Promise<T> {
  const delays = options?.delaysMs ?? DEFAULT_TRANSIENT_FS_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    if (options?.signal?.aborted) {
      throw createCancelledFsError();
    }
    try {
      return await operation();
    } catch (error: unknown) {
      if (!isTransientFsError(error) || attempt >= delays.length) {
        throw error;
      }
      await sleepWithAbort(delays[attempt]!, options?.signal);
    }
  }
}

/**
 * 带 Windows 瞬时占用退避重试（EBUSY / EPERM / EACCES）的原子重命名。
 * 非瞬时错误（如 ENOENT / EXDEV / ENOTEMPTY）立即透传失败，不做无意义等待。
 */
export async function renameWithTransientRetry(
  sourcePath: string,
  targetPath: string,
  options?: RenameWithTransientRetryOptions,
): Promise<void> {
  const impl = options?.renameImpl ?? rename;
  await runWithTransientFsRetry(() => impl(sourcePath, targetPath), options);
}

/**
 * 带 Windows 瞬时占用退避重试（EBUSY / EPERM / EACCES）的文件删除。
 * 传入 `ignoreEnoent: true` 时将 ENOENT 视为已删除并静默成功。
 */
export async function unlinkWithTransientRetry(
  targetPath: string,
  options?: UnlinkWithTransientRetryOptions,
): Promise<void> {
  const impl = options?.unlinkImpl ?? unlink;
  const ignoreEnoent = options?.ignoreEnoent === true;
  await runWithTransientFsRetry(async () => {
    try {
      await impl(targetPath);
    } catch (error: unknown) {
      if (ignoreEnoent && (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
  }, options);
}

/**
 * 带 Windows 瞬时占用退避重试（EBUSY / EPERM / EACCES）的 rm 清理。
 */
export async function rmWithTransientRetry(
  targetPath: string,
  options?: RmWithTransientRetryOptions,
): Promise<void> {
  const impl = options?.rmImpl ?? rm;
  const rmOpts: { force?: boolean; recursive?: boolean } = {};
  if (options?.force !== undefined) rmOpts.force = options.force;
  if (options?.recursive !== undefined) rmOpts.recursive = options.recursive;
  await runWithTransientFsRetry(() => impl(targetPath, rmOpts), options);
}
