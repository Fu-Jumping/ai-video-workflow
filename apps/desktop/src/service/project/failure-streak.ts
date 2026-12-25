import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalMediaObjectId } from "cranefilm/lib/media-records";
import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";

const FAILURE_STREAK_FILE = "failure-streak.json";
export const FAILURE_LOCK_THRESHOLD = 2;

/**
 * D-469：鉴权失败 (401)、限流 (429/503/generation-rate-limited)、本地存盘失败不计入同镜连败计数。
 */
const STRIPPED_ERROR_CODES = new Set([
  "401",
  "429",
  "503",
  "unauthorized",
  "rate-limit",
  "rate_limit",
  "generation-rate-limited",
  "service-unavailable",
  "too-many-requests",
  "local-save-failed",
  "save-failed",
  "network-timeout",
]);

export type FailureModality = "image" | "video" | "general";
export type FailureResetTrigger = "upstream-doc-saved" | "candidate-adopted" | "user-changed-direction";

export interface FailureEventEntry {
  at: string;
  errorCode: string;
  summary: string;
  taskId?: string;
}

export interface FailureStreakTargetRecord {
  key: string;
  shotId: string;
  modality: FailureModality;
  count: number;
  locked: boolean;
  lastErrorCode: string | null;
  lastErrorSummary: string | null;
  recentFailures: FailureEventEntry[];
  updatedAt: string;
  lastResetAt: string | null;
  lastResetTrigger: FailureResetTrigger | null;
}

interface FailureStreakManifest {
  schemaVersion: 1;
  updatedAt: string;
  targets: Record<string, FailureStreakTargetRecord>;
}

const failureEventSchema = z.object({
  at: z.string().min(1),
  errorCode: z.string().min(1),
  summary: z.string(),
  taskId: z.string().optional(),
});

const targetSchema = z.object({
  key: z.string().min(1),
  shotId: z.string().min(1),
  modality: z.enum(["image", "video", "general"]),
  count: z.number().int().min(0),
  locked: z.boolean(),
  lastErrorCode: z.string().nullable(),
  lastErrorSummary: z.string().nullable(),
  recentFailures: z.array(failureEventSchema),
  updatedAt: z.string().min(1),
  lastResetAt: z.string().nullable(),
  lastResetTrigger: z.enum(["upstream-doc-saved", "candidate-adopted", "user-changed-direction"]).nullable(),
});

const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  targets: z.record(z.string(), targetSchema),
});

function manifestPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, FAILURE_STREAK_FILE);
}

export function normalizeFailureShotId(shotId: string): string {
  const trimmed = shotId.trim();
  if (!trimmed) return "";
  return canonicalMediaObjectId(trimmed);
}

export function streakTargetKey(shotId: string, modality: FailureModality = "general"): string {
  return `${normalizeFailureShotId(shotId)}::${modality}`;
}

export function shouldStripFailureCode(errorCode: string, httpStatus?: number): boolean {
  if (httpStatus === 401 || httpStatus === 429 || httpStatus === 503) return true;
  const normalized = errorCode.trim().toLowerCase();
  if (STRIPPED_ERROR_CODES.has(normalized)) return true;
  if (
    normalized.includes("401")
    || normalized.includes("429")
    || normalized.includes("503")
    || normalized.includes("rate-limit")
    || normalized.includes("rate_limit")
    || normalized.includes("local-save-failed")
  ) {
    return true;
  }
  return false;
}

async function readManifest(projectRoot: string): Promise<FailureStreakManifest> {
  try {
    const raw = await readFile(manifestPath(projectRoot), "utf8");
    const parsed = manifestSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // 初次或文件损坏时从空计数恢复
  }
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    targets: {},
  };
}

const streakProjectLocks = new Map<string, Promise<unknown>>();

function streakLockKey(projectRoot: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(projectRoot);
  } catch {
    resolved = path.resolve(projectRoot);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 独立于 withProjectWriteLock 的进程内每项目异步互斥锁，避免与任务管理器等调用方形成锁顺序死锁。 */
function withFailureStreakLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  const key = streakLockKey(projectRoot);
  const previous = streakProjectLocks.get(key) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  streakProjectLocks.set(key, tail);
  void tail.then(() => {
    if (streakProjectLocks.get(key) === tail) {
      streakProjectLocks.delete(key);
    }
  });
  return next;
}

async function writeManifest(projectRoot: string, manifest: FailureStreakManifest): Promise<void> {
  const filePath = manifestPath(projectRoot);
  await atomicWriteFile(filePath, JSON.stringify(manifest, null, 2), {
    encoding: "utf8",
    allowedRoot: projectRoot,
  });
}

/**
 * 严格只读查询：绝不允许任何清零或重置参数。
 */
export async function readFailureStreak(
  projectRoot: string,
  filter?: { shotId?: string; modality?: FailureModality },
): Promise<{
  threshold: number;
  targets: FailureStreakTargetRecord[];
  anyLocked: boolean;
}> {
  const manifest = await readManifest(projectRoot);
  // 兼容合并修复前遗留的同镜同模态双旧键（如 镜头-001::image 与 shot-001::image），纯只读视图不写盘。
  const coalesced = new Map<string, FailureStreakTargetRecord>();
  for (const entry of Object.values(manifest.targets)) {
    const canonShot = normalizeFailureShotId(entry.shotId) || entry.shotId.trim();
    const canonKey = streakTargetKey(canonShot, entry.modality);
    const existing = coalesced.get(canonKey);
    if (!existing) {
      coalesced.set(canonKey, {
        ...entry,
        key: canonKey,
        shotId: canonShot,
        locked: entry.count >= FAILURE_LOCK_THRESHOLD,
        recentFailures: [...entry.recentFailures],
      });
    } else {
      const mergedCount = existing.count + entry.count;
      const mergedFailures = [...existing.recentFailures, ...entry.recentFailures]
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-5);
      const newer = entry.updatedAt.localeCompare(existing.updatedAt) > 0;
      coalesced.set(canonKey, {
        key: canonKey,
        shotId: canonShot,
        modality: entry.modality,
        count: mergedCount,
        locked: mergedCount >= FAILURE_LOCK_THRESHOLD,
        lastErrorCode: newer ? entry.lastErrorCode : (existing.lastErrorCode ?? entry.lastErrorCode),
        lastErrorSummary: newer ? entry.lastErrorSummary : (existing.lastErrorSummary ?? entry.lastErrorSummary),
        recentFailures: mergedFailures,
        updatedAt: newer ? entry.updatedAt : existing.updatedAt,
        lastResetAt: newer ? (entry.lastResetAt ?? existing.lastResetAt) : (existing.lastResetAt ?? entry.lastResetAt),
        lastResetTrigger: newer
          ? (entry.lastResetTrigger ?? existing.lastResetTrigger)
          : (existing.lastResetTrigger ?? entry.lastResetTrigger),
      });
    }
  }
  const targetShotId = filter?.shotId ? normalizeFailureShotId(filter.shotId) : undefined;
  const filtered = [...coalesced.values()].filter((entry) => {
    if (targetShotId !== undefined && normalizeFailureShotId(entry.shotId) !== targetShotId) return false;
    if (filter?.modality && entry.modality !== filter.modality) return false;
    return true;
  });
  return {
    threshold: FAILURE_LOCK_THRESHOLD,
    targets: filtered,
    anyLocked: filtered.some((entry) => entry.locked),
  };
}

export async function recordGenerationFailure(input: {
  projectRoot: string;
  shotId: string;
  modality: FailureModality;
  errorCode: string;
  summary: string;
  httpStatus?: number;
  taskId?: string;
}): Promise<{
  counted: boolean;
  record: FailureStreakTargetRecord | null;
}> {
  if (shouldStripFailureCode(input.errorCode, input.httpStatus)) {
    const existing = (await readFailureStreak(input.projectRoot, { shotId: input.shotId, modality: input.modality })).targets[0] ?? null;
    return { counted: false, record: existing };
  }
  return withFailureStreakLock(input.projectRoot, async () => {
  const manifest = await readManifest(input.projectRoot);
  const canonShotId = normalizeFailureShotId(input.shotId) || input.shotId.trim();
  const key = streakTargetKey(canonShotId, input.modality);
  const now = new Date().toISOString();
  let prev = manifest.targets[key];
  for (const [legacyKey, entry] of Object.entries(manifest.targets)) {
    if (legacyKey === key) continue;
    if (entry.modality !== input.modality) continue;
    if (normalizeFailureShotId(entry.shotId) !== canonShotId) continue;
    const mergedFailures = [...(prev?.recentFailures ?? []), ...entry.recentFailures]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-4);
    prev = {
      ...entry,
      ...(prev ?? {}),
      key,
      shotId: canonShotId,
      count: (prev?.count ?? 0) + entry.count,
      locked: ((prev?.count ?? 0) + entry.count) >= FAILURE_LOCK_THRESHOLD,
      recentFailures: mergedFailures,
    };
    delete manifest.targets[legacyKey];
  }
  const nextCount = (prev?.count ?? 0) + 1;
  const event: FailureEventEntry = {
    at: now,
    errorCode: input.errorCode,
    summary: input.summary.slice(0, 200),
    ...(input.taskId ? { taskId: input.taskId } : {}),
  };
  const nextRecord: FailureStreakTargetRecord = {
    key,
    shotId: canonShotId,
    modality: input.modality,
    count: nextCount,
    locked: nextCount >= FAILURE_LOCK_THRESHOLD,
    lastErrorCode: input.errorCode,
    lastErrorSummary: event.summary,
    recentFailures: [...(prev?.recentFailures ?? []).slice(-4), event],
    updatedAt: now,
    lastResetAt: prev?.lastResetAt ?? null,
    lastResetTrigger: prev?.lastResetTrigger ?? null,
  };
  manifest.targets[key] = nextRecord;
  manifest.updatedAt = now;
  await writeManifest(input.projectRoot, manifest);
  return { counted: true, record: nextRecord };
  });
}

export async function recordGenerationSuccess(input: {
  projectRoot: string;
  shotId: string;
  modality: FailureModality;
}): Promise<FailureStreakTargetRecord | null> {
  return withFailureStreakLock(input.projectRoot, async () => {
  const manifest = await readManifest(input.projectRoot);
  const canonShotId = normalizeFailureShotId(input.shotId) || input.shotId.trim();
  const key = streakTargetKey(canonShotId, input.modality);
  const now = new Date().toISOString();
  let matchedAny = false;
  let mergedRecent: FailureEventEntry[] = [];
  let lastResetAt: string | null = null;
  let lastResetTrigger: FailureResetTrigger | null = null;
  let lastErrorCode: string | null = null;
  let lastErrorSummary: string | null = null;
  for (const [entryKey, item] of Object.entries(manifest.targets)) {
    if (item.modality !== input.modality) continue;
    if (normalizeFailureShotId(item.shotId) !== canonShotId) continue;
    matchedAny = true;
    mergedRecent = [...mergedRecent, ...item.recentFailures];
    lastResetAt = item.lastResetAt ?? lastResetAt;
    lastResetTrigger = item.lastResetTrigger ?? lastResetTrigger;
    lastErrorCode = item.lastErrorCode ?? lastErrorCode;
    lastErrorSummary = item.lastErrorSummary ?? lastErrorSummary;
    if (entryKey !== key) delete manifest.targets[entryKey];
  }
  if (!matchedAny) return null;
  const updated: FailureStreakTargetRecord = {
    key,
    shotId: canonShotId,
    modality: input.modality,
    count: 0,
    locked: false,
    lastErrorCode,
    lastErrorSummary,
    recentFailures: mergedRecent.sort((a, b) => a.at.localeCompare(b.at)).slice(-5),
    updatedAt: now,
    lastResetAt,
    lastResetTrigger,
  };
  manifest.targets[key] = updated;
  manifest.updatedAt = now;
  await writeManifest(input.projectRoot, manifest);
  return updated;
  });
}

/**
 * D-469 解锁唯一入口：仅在真实保存上游修改、采纳定版或前端点击「已换思路」后调用。
 */
export async function unlockFailureStreak(input: {
  projectRoot: string;
  shotId: string;
  modality?: FailureModality;
  trigger: FailureResetTrigger;
}): Promise<FailureStreakTargetRecord[]> {
  return withFailureStreakLock(input.projectRoot, async () => {
  const manifest = await readManifest(input.projectRoot);
  const now = new Date().toISOString();
  const canonShotId = normalizeFailureShotId(input.shotId);
  const grouped = new Map<string, FailureStreakTargetRecord>();
  let touched = false;
  for (const [key, item] of Object.entries(manifest.targets)) {
    if (normalizeFailureShotId(item.shotId) !== canonShotId) continue;
    if (input.modality !== undefined && item.modality !== input.modality) continue;
    touched = true;
    const effectiveShot = canonShotId || item.shotId;
    const canonicalKey = streakTargetKey(effectiveShot, item.modality);
    const prev = grouped.get(canonicalKey);
    const mergedFailures = [...(prev?.recentFailures ?? []), ...item.recentFailures]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-5);
    grouped.set(canonicalKey, {
      ...(prev ?? item),
      key: canonicalKey,
      shotId: effectiveShot,
      count: 0,
      locked: false,
      lastErrorCode: item.lastErrorCode ?? prev?.lastErrorCode ?? null,
      lastErrorSummary: item.lastErrorSummary ?? prev?.lastErrorSummary ?? null,
      recentFailures: mergedFailures,
      updatedAt: now,
      lastResetAt: now,
      lastResetTrigger: input.trigger,
    });
    if (canonicalKey !== key) delete manifest.targets[key];
  }
  const unlocked = [...grouped.values()];
  for (const rec of unlocked) {
    manifest.targets[rec.key] = rec;
  }
  if (touched) {
    manifest.updatedAt = now;
    await writeManifest(input.projectRoot, manifest);
  }
  return unlocked;
  });
}
