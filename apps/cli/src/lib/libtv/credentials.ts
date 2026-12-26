import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliUserError } from "../cli-errors.js";
import type { LibTvCredentials } from "./types.js";

const CREDENTIALS_FILE = "credentials.json";
const TRANSIENT_FS_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

export function libTvConfigDir(): string {
  const configured = process.env.LIBTV_CONFIG_DIR?.trim();
  return configured ? configured : path.join(os.homedir(), ".libtv");
}

export function libTvCredentialsPath(): string {
  return path.join(libTvConfigDir(), CREDENTIALS_FILE);
}

export function libTvTokenFromEnv(): string | undefined {
  return process.env.LIBTV_TOKEN?.trim() || undefined;
}

export function libTvAccountIdFromEnv(): number | undefined {
  const raw = process.env.LIBTV_ACCOUNT_ID?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/u.test(raw)) {
    throw new CliUserError(`无效的环境变量 LIBTV_ACCOUNT_ID: ${raw}，必须是正整数`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliUserError(`无效的环境变量 LIBTV_ACCOUNT_ID: ${raw}，必须是正整数`);
  }
  return parsed;
}

// Masks an account identifier for display: keeps the first/last 4 chars (or the
// last 2 for short values) so logs never carry a full account identity.
export function maskLibTvAccountIdentifier(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) {
    return `****${value.slice(-2)}`;
  }
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

// Single-line visibility notice describing which credential source a real
// backend call will use. File credentials are machine-global in scope, so the
// source (and a masked account identity when available) is printed to stderr
// before any real network call.
export function describeLibTvCredentialsSource(creds: LibTvCredentials): string {
  if (libTvTokenFromEnv()) {
    const envIdentity =
      creds.activeAccountId !== undefined
        ? maskLibTvAccountIdentifier(String(creds.activeAccountId))
        : undefined;
    const identityLabel = envIdentity ? `（账户 ${envIdentity}）` : "";
    return `使用 LibTV 凭据：环境变量 LIBTV_TOKEN（已隔离凭据文件 ${libTvCredentialsPath()} 的账户信息）${identityLabel}`;
  }
  const identity =
    maskLibTvAccountIdentifier(creds.useruuid) ??
    (creds.activeAccountId !== undefined ? maskLibTvAccountIdentifier(String(creds.activeAccountId)) : undefined);
  const identityLabel = identity ? `（账户 ${identity}）` : "";
  return `使用 LibTV 凭据：凭据文件 ${libTvCredentialsPath()}${identityLabel}`;
}

export function printLibTvCredentialsSource(creds: LibTvCredentials): void {
  console.error(describeLibTvCredentialsSource(creds));
}

async function readCredentialsFileRaw(): Promise<Record<string, unknown> | null> {
  const credsPath = libTvCredentialsPath();
  if (!(await fs.pathExists(credsPath))) {
    return null;
  }
  const parsed = await fs.readJson(credsPath).catch(() => null);
  return isPlainObject(parsed) ? parsed : null;
}

export async function readLibTvCredentials(): Promise<LibTvCredentials | null> {
  const envToken = libTvTokenFromEnv();
  if (envToken) {
    const envAccountId = libTvAccountIdFromEnv();
    return {
      usertoken: envToken,
      useruuid: "",
      webid: "",
      ...(envAccountId !== undefined ? { activeAccountId: envAccountId } : {})
    };
  }
  const existing = await readCredentialsFileRaw();
  if (!existing) {
    return null;
  }
  if (typeof existing.usertoken !== "string" || existing.usertoken.trim().length === 0) {
    return null;
  }
  return existing as unknown as LibTvCredentials;
}

export async function writeLibTvCredentials(
  token: string,
  extra: Partial<LibTvCredentials> = {},
  options: { mergeExisting?: boolean } = {}
): Promise<string> {
  const existingRaw = options.mergeExisting === true ? await readCredentialsFileRaw() : null;
  const existing =
    existingRaw && typeof existingRaw.usertoken === "string" && existingRaw.usertoken.trim().length > 0
      ? (existingRaw as unknown as LibTvCredentials)
      : null;
  const creds: LibTvCredentials = {
    ...(existing ?? { usertoken: "", useruuid: "", webid: "" }),
    ...extra,
    usertoken: token,
    savedAt: new Date().toISOString()
  };
  const credsPath = libTvCredentialsPath();
  const dir = path.dirname(credsPath);
  await fs.ensureDir(dir);
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const temp = path.join(dir, `.${path.basename(credsPath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  const buffer = Buffer.from(`${JSON.stringify(creds, null, 2)}\n`, "utf8");
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", 0o600);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await retryTransientFsError(() => rename(temp, credsPath));
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  await fs.chmod(credsPath, 0o600).catch(() => undefined);
  return credsPath;
}

/**
 * 同步当前激活账户 ID 到本机 credentials.json（仅在使用凭据文件、未设置 LIBTV_TOKEN 时写入）。
 */
export async function updateLibTvActiveAccountId(accountId: number): Promise<boolean> {
  if (libTvTokenFromEnv()) {
    return false;
  }
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    return false;
  }
  const existingRaw = await readCredentialsFileRaw();
  if (!existingRaw || typeof existingRaw.usertoken !== "string" || existingRaw.usertoken.trim().length === 0) {
    return false;
  }
  const existing = existingRaw as unknown as LibTvCredentials;
  await writeLibTvCredentials(existing.usertoken, {
    ...existing,
    activeAccountId: accountId
  });
  return true;
}

export async function requireLibTvCredentials(): Promise<LibTvCredentials> {
  const creds = await readLibTvCredentials();
  if (!creds) {
    throw new CliUserError(
      "未找到 LibTV 登录凭据。请先执行 `cranefilm libtv login web` 或 `libtv login phone`。"
    );
  }
  return creds;
}

export function libTvAuthHeaders(creds: LibTvCredentials): Record<string, string> {
  return {
    token: creds.usertoken,
    "X-from-client": "cli",
    ...(creds.activeAccountId ? { "x-account-id": String(creds.activeAccountId) } : {})
  };
}
