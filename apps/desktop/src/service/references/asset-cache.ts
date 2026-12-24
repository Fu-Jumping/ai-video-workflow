// 远端素材复用缓存（.cranefilm/libtv/asset-cache.json）：按 localSha256 + platform 键复用已上传节点，离线准备 0 外呼；
// 同源提供有序占位符提取（promptPlaceholders）与下单哈希（computeOrderHash），与 CLI libtv/order.ts 合同对齐。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { libtvAssetCachePath, libtvOrderContractsPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";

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

async function backupCorruptCacheFile(projectRoot: string, filePath: string, rawText: string): Promise<string> {
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const digest = createHash("sha256").update(rawText, "utf8").digest("hex");
  const existingEntries = await readdir(dir).catch(() => [] as string[]);
  const prefix = `${baseName}.corrupt-`;
  for (const name of existingEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const candidatePath = path.join(dir, name);
    try {
      const existingContent = await readFile(candidatePath, "utf8");
      if (createHash("sha256").update(existingContent, "utf8").digest("hex") === digest) {
        return candidatePath;
      }
    } catch {
      // Ignore unreadable backup candidate.
    }
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await atomicWriteFile(backupPath, rawText, {
    encoding: "utf8",
    allowedRoot: path.resolve(projectRoot),
  });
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
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: {}, updatedAt: new Date().toISOString() };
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
    entries: typed.entries as Record<string, LibtvAssetCacheEntry>,
    updatedAt: typeof typed.updatedAt === "string" ? typed.updatedAt : new Date().toISOString(),
  };
}

async function readAssetCacheUnsafe(projectRoot: string): Promise<AssetCacheFile> {
  const filePath = libtvAssetCachePath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, entries: {}, updatedAt: new Date().toISOString() };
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
    entries: typed.entries as Record<string, LibtvAssetCacheEntry>,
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
    const entry: LibtvAssetCacheEntry = {
      ...input,
      localSha256: input.localSha256.toLowerCase(),
      platform: input.platform.trim().toLowerCase(),
      cacheKey,
      updatedAt: new Date().toISOString(),
    };
    store.entries[cacheKey] = entry;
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
): Promise<LibtvAssetCacheEntry | null> {
  const store = await readAssetCacheReadOnly(projectRoot);
  return store.entries[makeAssetCacheKey(localSha256, platform)] ?? null;
}

/** 离线核验参考图是否已全部命中远端复用缓存（100% 本地查表，零网络请求）。 */
export async function checkOfflineAssetCacheHits(
  projectRoot: string,
  references: ReadonlyArray<{ sha256: string; path: string }>,
  platform = "mock",
): Promise<{
  total: number;
  cachedCount: number;
  missingCount: number;
  hits: Array<{ path: string; sha256: string; cached: boolean; remoteAssetId?: string }>;
}> {
  const store = await readAssetCacheReadOnly(projectRoot);
  const hits = references.map((ref) => {
    const hit = store.entries[makeAssetCacheKey(ref.sha256, platform)];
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
  const filePath = libtvOrderContractsPath(projectRoot);
  await withProjectWriteLock(projectRoot, async () => {
    let existing: Record<string, unknown> = {};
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
      existing = parsed as Record<string, unknown>;
    }
    existing[contractKey] = {
      orderHash,
      ...payload,
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteFile(filePath, `${JSON.stringify(existing, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: projectRoot,
    });
  });
}
