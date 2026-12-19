// 远端素材复用缓存（.avw/libtv/asset-cache.json）：按 localSha256 + platform 键复用已上传节点，离线准备 0 外呼；
// 同源提供有序占位符提取（promptPlaceholders）与下单哈希（computeOrderHash），与 CLI libtv/order.ts 合同对齐。
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { libtvAssetCachePath, libtvOrderContractsPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";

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

async function readAssetCacheUnsafe(projectRoot: string): Promise<AssetCacheFile> {
  try {
    const raw = await readFile(libtvAssetCachePath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as Partial<AssetCacheFile>;
    if (typeof parsed?.entries === "object" && parsed.entries !== null) {
      return {
        version: 1,
        entries: parsed.entries as Record<string, LibtvAssetCacheEntry>,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      };
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[asset-cache] 读取异常，已回退为空缓存。", error);
    }
  }
  return { version: 1, entries: {}, updatedAt: new Date().toISOString() };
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
  const store = await readAssetCacheUnsafe(projectRoot);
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
  const store = await readAssetCacheUnsafe(projectRoot);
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
  await withProjectWriteLock(projectRoot, async () => {
    let existing: Record<string, unknown> = {};
    try {
      const raw = await readFile(libtvOrderContractsPath(projectRoot), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") existing = parsed;
    } catch {
      existing = {};
    }
    existing[contractKey] = {
      orderHash,
      ...payload,
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteFile(libtvOrderContractsPath(projectRoot), `${JSON.stringify(existing, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: projectRoot,
    });
  });
}
