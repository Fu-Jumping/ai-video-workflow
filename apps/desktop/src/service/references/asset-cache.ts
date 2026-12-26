// 远端素材复用缓存（.cranefilm/libtv/asset-cache.json）：按 localSha256 + platform 键复用已上传节点，离线准备 0 外呼；
// 同源提供有序占位符提取（promptPlaceholders）与下单哈希（computeOrderHash），与 CLI libtv/order.ts 合同对齐。
import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { libtvAssetCachePath, libtvOrderContractsPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { verifyNoSymlinkInsideRoot } from "./safe-media-ref.js";

export const DEFAULT_ASSET_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ASSET_CACHE_ENTRIES = 1000;
export const MAX_ORDER_CONTRACT_SNAPSHOTS = 500;
export const MAX_CORRUPT_BACKUPS = 3;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function createNullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function toSafeRecord<T>(raw: Record<string, T>): Record<string, T> {
  const out = createNullProtoRecord<T>();
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    out[key] = raw[key]!;
  }
  return out;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function isEntryFresh(entry: { updatedAt?: unknown } | undefined, ttlMs: number, nowMs: number): boolean {
  if (!entry) return false;
  const ts = parseTimestampMs(entry.updatedAt);
  if (ts === null) return false;
  return nowMs - ts <= ttlMs;
}

function pruneRecordByAgeAndCap<T extends { updatedAt?: unknown }>(
  record: Record<string, T>,
  maxEntries: number,
  options?: { ttlMs?: number; nowMs?: number; preferredKey?: string },
): Record<string, T> {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs;
  const preferredKey = options?.preferredKey;
  const candidates: Array<{ key: string; value: T; ts: number; order: number; preferred: boolean }> = [];
  let order = 0;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = record[key];
    if (typeof value !== "object" || value === null) continue;
    const ts = parseTimestampMs(value.updatedAt);
    if (ttlMs !== undefined && (ts === null || nowMs - ts > ttlMs)) {
      continue;
    }
    candidates.push({
      key,
      value,
      ts: ts ?? 0,
      order,
      preferred: preferredKey !== undefined && key === preferredKey,
    });
    order += 1;
  }
  if (candidates.length > maxEntries) {
    candidates.sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      if (b.ts !== a.ts) return b.ts - a.ts;
      return b.order - a.order;
    });
    candidates.length = maxEntries;
  }
  const out = createNullProtoRecord<T>();
  for (const item of candidates) {
    out[item.key] = item.value;
  }
  return out;
}

async function assertSafeCacheFilePath(projectRoot: string, filePath: string): Promise<void> {
  const check = await verifyNoSymlinkInsideRoot(projectRoot, filePath, { allowMissing: true, expect: "file" });
  if (!check.ok) {
    throw new Error(`安全拦截：缓存文件路径包含符号链接或已越出项目目录（${check.reason}）。`);
  }
}

export class CorruptAssetCacheError extends Error {
  readonly code = "asset-cache-corrupt" as const;
  readonly filePath: string;
  readonly backupPath: string;

  constructor(filePath: string, backupPath: string, detail?: string) {
    super(
      backupPath
        ? `远端素材缓存文件已损坏，已备份至 ${path.basename(backupPath)} 并阻断静默覆盖${detail ? `：${detail}` : "。"}`
        : `远端素材缓存文件已损坏（只读检查未自动写入备份）${detail ? `：${detail}` : "。"}`,
    );
    this.name = "CorruptAssetCacheError";
    this.filePath = filePath;
    this.backupPath = backupPath;
  }
}

async function pruneOldCorruptBackups(
  projectRoot: string,
  dir: string,
  prefix: string,
  keepPath: string,
): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const backups: Array<{ absPath: string; mtimeMs: number; name: string }> = [];
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const absPath = path.join(dir, name);
    const check = await verifyNoSymlinkInsideRoot(projectRoot, absPath, { expect: "file" });
    if (!check.ok) continue;
    const info = await stat(absPath).catch(() => null);
    backups.push({ absPath, mtimeMs: info?.mtimeMs ?? 0, name });
  }
  if (backups.length <= MAX_CORRUPT_BACKUPS) return;
  const keepResolved = path.resolve(keepPath);
  backups.sort((a, b) => {
    const aKeep = path.resolve(a.absPath) === keepResolved;
    const bKeep = path.resolve(b.absPath) === keepResolved;
    if (aKeep !== bKeep) return aKeep ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });
  for (const stale of backups.slice(MAX_CORRUPT_BACKUPS)) {
    const check = await verifyNoSymlinkInsideRoot(projectRoot, stale.absPath, { expect: "file" });
    if (!check.ok) continue;
    await rm(stale.absPath, { force: true }).catch(() => undefined);
  }
}

async function backupCorruptCacheFile(projectRoot: string, filePath: string, rawText: string): Promise<string> {
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const digest = createHash("sha256").update(rawText, "utf8").digest("hex");
  const existingEntries = await readdir(dir).catch(() => [] as string[]);
  const prefix = `${baseName}.corrupt-`;
  for (const name of existingEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const candidatePath = path.join(dir, name);
    const candidateCheck = await verifyNoSymlinkInsideRoot(projectRoot, candidatePath, { expect: "file" });
    if (!candidateCheck.ok) continue;
    try {
      const existingContent = await readFile(candidatePath, "utf8");
      if (createHash("sha256").update(existingContent, "utf8").digest("hex") === digest) {
        await pruneOldCorruptBackups(projectRoot, dir, prefix, candidatePath);
        return candidatePath;
      }
    } catch {
      // Ignore unreadable backup candidate.
    }
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}-${digest.slice(0, 8)}.bak`;
  await atomicWriteFile(backupPath, rawText, {
    encoding: "utf8",
    allowedRoot: path.resolve(projectRoot),
  });
  await pruneOldCorruptBackups(projectRoot, dir, prefix, backupPath);
  return backupPath;
}

export function promptPlaceholders(prompt: string): Array<{ kind: string; index: number }> {
  const result: Array<{ kind: string; index: number }> = [];
  const pattern = /\{\{\s*(Image|Mixed)\s+(\d+)\s*\}\}/gu;
  for (const match of prompt.matchAll(pattern)) {
    result.push({ kind: match[1] ?? "", index: Number(match[2] ?? 0) });
  }
  return result;
}

export function computeOrderHash(
  nodeKey: string,
  modeType: string,
  referenceKind: string,
  orderSource: string,
  orderIds: string[],
): string {
  return createHash("sha256")
    .update([nodeKey, modeType, referenceKind, orderSource, orderIds.join(",")].join("|"))
    .digest("hex");
}

export interface LibtvAssetCacheEntry {
  cacheKey: string;
  localSha256: string;
  platform: string;
  remoteAssetId: string;
  remoteUrl?: string;
  mime?: string;
  bytes?: number;
  updatedAt: string;
}

interface AssetCacheFile {
  version: 1;
  entries: Record<string, LibtvAssetCacheEntry>;
  updatedAt: string;
}

export function makeAssetCacheKey(localSha256: string, platform: string): string {
  return `${localSha256.toLowerCase()}:${platform.trim().toLowerCase()}`;
}

async function readAssetCacheReadOnly(projectRoot: string): Promise<AssetCacheFile> {
  const filePath = libtvAssetCachePath(projectRoot);
  await assertSafeCacheFilePath(projectRoot, filePath);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: createNullProtoRecord<LibtvAssetCacheEntry>(), updatedAt: new Date().toISOString() };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    throw new CorruptAssetCacheError(filePath, "", error instanceof Error ? error.message : String(error));
  }
  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || typeof (parsed as Partial<AssetCacheFile>).entries !== "object"
    || (parsed as Partial<AssetCacheFile>).entries === null
    || Array.isArray((parsed as Partial<AssetCacheFile>).entries)
  ) {
    throw new CorruptAssetCacheError(filePath, "", "顶层结构缺失 entries 对象。");
  }
  const typed = parsed as Partial<AssetCacheFile>;
  return {
    version: 1,
    entries: toSafeRecord(typed.entries as Record<string, LibtvAssetCacheEntry>),
    updatedAt: typeof typed.updatedAt === "string" ? typed.updatedAt : new Date().toISOString(),
  };
}

async function readAssetCacheUnsafe(projectRoot: string): Promise<AssetCacheFile> {
  const filePath = libtvAssetCachePath(projectRoot);
  await assertSafeCacheFilePath(projectRoot, filePath);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: createNullProtoRecord<LibtvAssetCacheEntry>(), updatedAt: new Date().toISOString() };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    const backupPath = await backupCorruptCacheFile(projectRoot, filePath, raw);
    throw new CorruptAssetCacheError(filePath, backupPath, error instanceof Error ? error.message : String(error));
  }
  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || typeof (parsed as Partial<AssetCacheFile>).entries !== "object"
    || (parsed as Partial<AssetCacheFile>).entries === null
    || Array.isArray((parsed as Partial<AssetCacheFile>).entries)
  ) {
    const backupPath = await backupCorruptCacheFile(projectRoot, filePath, raw);
    throw new CorruptAssetCacheError(filePath, backupPath, "顶层结构缺失 entries 对象。");
  }
  const typed = parsed as Partial<AssetCacheFile>;
  return {
    version: 1,
    entries: toSafeRecord(typed.entries as Record<string, LibtvAssetCacheEntry>),
    updatedAt: typeof typed.updatedAt === "string" ? typed.updatedAt : new Date().toISOString(),
  };
}

export async function recordUploadedAssetCache(
  projectRoot: string,
  input: Omit<LibtvAssetCacheEntry, "cacheKey" | "updatedAt">,
): Promise<LibtvAssetCacheEntry> {
  return withProjectWriteLock(projectRoot, async () => {
    const store = await readAssetCacheUnsafe(projectRoot);
    const cacheKey = makeAssetCacheKey(input.localSha256, input.platform);
    if (FORBIDDEN_OBJECT_KEYS.has(cacheKey)) {
      throw new Error("远端素材缓存键名非法。");
    }
    const nowMs = Date.now();
    const entry: LibtvAssetCacheEntry = {
      ...input,
      localSha256: input.localSha256.toLowerCase(),
      platform: input.platform.trim().toLowerCase(),
      cacheKey,
      updatedAt: new Date(nowMs).toISOString(),
    };
    store.entries[cacheKey] = entry;
    store.entries = pruneRecordByAgeAndCap(store.entries, MAX_ASSET_CACHE_ENTRIES, {
      ttlMs: DEFAULT_ASSET_CACHE_TTL_MS,
      nowMs,
      preferredKey: cacheKey,
    });
    store.updatedAt = entry.updatedAt;
    await atomicWriteFile(libtvAssetCachePath(projectRoot), `${JSON.stringify(store, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: projectRoot,
    });
    return entry;
  });
}

export async function lookupAssetCacheEntry(
  projectRoot: string,
  localSha256: string,
  platform: string,
  options?: { ttlMs?: number; nowMs?: number },
): Promise<LibtvAssetCacheEntry | null> {
  const store = await readAssetCacheReadOnly(projectRoot);
  const key = makeAssetCacheKey(localSha256, platform);
  if (FORBIDDEN_OBJECT_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(store.entries, key)) {
    return null;
  }
  const entry = store.entries[key];
  const ttlMs =
    typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_ASSET_CACHE_TTL_MS;
  const nowMs = typeof options?.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!isEntryFresh(entry, ttlMs, nowMs)) {
    return null;
  }
  return entry ?? null;
}

/** 离线核验参考图是否已全部命中远端复用缓存（100% 本地查表，零网络请求）。 */
export async function checkOfflineAssetCacheHits(
  projectRoot: string,
  references: ReadonlyArray<{ sha256: string; path: string }>,
  platform = "mock",
  options?: { ttlMs?: number; nowMs?: number },
): Promise<{
  total: number;
  cachedCount: number;
  missingCount: number;
  hits: Array<{ path: string; sha256: string; cached: boolean; remoteAssetId?: string }>;
}> {
  const store = await readAssetCacheReadOnly(projectRoot);
  const ttlMs =
    typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_ASSET_CACHE_TTL_MS;
  const nowMs = typeof options?.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const hits = references.map((ref) => {
    const key = makeAssetCacheKey(ref.sha256, platform);
    const rawHit =
      !FORBIDDEN_OBJECT_KEYS.has(key) && Object.prototype.hasOwnProperty.call(store.entries, key)
        ? store.entries[key]
        : undefined;
    const hit = isEntryFresh(rawHit, ttlMs, nowMs) ? rawHit : undefined;
    return {
      path: ref.path,
      sha256: ref.sha256,
      cached: hit !== undefined,
      ...(hit === undefined ? {} : { remoteAssetId: hit.remoteAssetId }),
    };
  });
  const cachedCount = hits.filter((h) => h.cached).length;
  return {
    total: hits.length,
    cachedCount,
    missingCount: hits.length - cachedCount,
    hits,
  };
}

export async function saveOrderContractSnapshot(
  projectRoot: string,
  contractKey: string,
  orderHash: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const trimmedKey = typeof contractKey === "string" ? contractKey.trim() : "";
  if (!trimmedKey || FORBIDDEN_OBJECT_KEYS.has(trimmedKey)) {
    throw new Error("下单契约快照键名无效或为禁止的保留属性名。");
  }
  const filePath = libtvOrderContractsPath(projectRoot);
  await withProjectWriteLock(projectRoot, async () => {
    await assertSafeCacheFilePath(projectRoot, filePath);
    let existing: Record<string, { updatedAt?: unknown } & Record<string, unknown>> = createNullProtoRecord();
    let raw: string | null = null;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error: unknown) {
        const backupPath = await backupCorruptCacheFile(projectRoot, filePath, raw);
        throw new CorruptAssetCacheError(filePath, backupPath, error instanceof Error ? error.message : String(error));
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        const backupPath = await backupCorruptCacheFile(projectRoot, filePath, raw);
        throw new CorruptAssetCacheError(filePath, backupPath, "顶层结构不是合法 JSON 对象。");
      }
      existing = toSafeRecord(parsed as Record<string, { updatedAt?: unknown } & Record<string, unknown>>);
    }
    const nowMs = Date.now();
    existing[trimmedKey] = {
      orderHash,
      ...payload,
      updatedAt: new Date(nowMs).toISOString(),
    };
    const pruned = pruneRecordByAgeAndCap(existing, MAX_ORDER_CONTRACT_SNAPSHOTS, {
      nowMs,
      preferredKey: trimmedKey,
    });
    await atomicWriteFile(filePath, `${JSON.stringify(pruned, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: projectRoot,
    });
  });
}
