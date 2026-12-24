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
  const identity =
    maskLibTvAccountIdentifier(creds.useruuid) ??
    (creds.activeAccountId !== undefined ? maskLibTvAccountIdentifier(String(creds.activeAccountId)) : undefined);
  const identityLabel = identity ? `（账户 ${identity}）` : "";
  if (libTvTokenFromEnv()) {
    return `使用 LibTV 凭据：环境变量 LIBTV_TOKEN（覆盖凭据文件 ${libTvCredentialsPath()} 的 token）${identityLabel}`;
  }
  return `使用 LibTV 凭据：凭据文件 ${libTvCredentialsPath()}${identityLabel}`;
}

export function printLibTvCredentialsSource(creds: LibTvCredentials): void {
  console.error(describeLibTvCredentialsSource(creds));
}

export async function readLibTvCredentials(): Promise<LibTvCredentials | null> {
  const envToken = libTvTokenFromEnv();
  const credsPath = libTvCredentialsPath();
  let existing: Record<string, unknown> | null = null;
  if (await fs.pathExists(credsPath)) {
    const parsed = await fs.readJson(credsPath).catch(() => null);
    if (isPlainObject(parsed)) {
      existing = parsed;
    }
  }
  if (envToken) {
    return {
      ...(existing ?? {}),
      useruuid: typeof existing?.useruuid === "string" ? existing.useruuid : "",
      webid: typeof existing?.webid === "string" ? existing.webid : "",
      usertoken: envToken
    } as LibTvCredentials;
  }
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
  const existing = options.mergeExisting === true ? await readLibTvCredentials() : null;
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
