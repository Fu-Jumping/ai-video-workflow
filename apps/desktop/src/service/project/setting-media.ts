/**
 * Step 2 设定素材链：基底按人物 ID 共用，状态图按状态 ID、角度图按角度 ID 独立。
 * 只接替身任务：不发起平台调用、不下载文件、不消耗额度；选用由用户显式确认。
 */
import { access, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { findModelByKey, validateModelSettings } from "cranefilm/lib/libtv/model-catalog";
import { promptPlaceholders } from "../references/asset-cache.js";
import {
  canonicalMediaObjectId,
  describeMediaFile,
  formatMediaCandidate,
  formatMediaVersion,
  generationBatchesDirectory,
  mediaIdentityKey,
  mediaLibraryDirectory,
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaBatchRecord,
  readMediaRecord,
  reserveMediaBatch,
  resolveSafeProjectRelativePath,
  writeMediaRecord,
  type MediaBatchRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { settingMediaIdentity } from "cranefilm/lib/setting-media";
import { resolveSettingEntityDir } from "cranefilm/lib/setting-models";

import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const MAX_SETTING_IMAGE_BYTES = 25 * 1024 * 1024;

export type SettingMediaKind = "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style";

const SETTING_KINDS: readonly SettingMediaKind[] = ["foundation", "state", "angle", "scene-foundation", "prop", "style"];

export interface SettingMediaRequest {
  kind: SettingMediaKind;
  stableId: string;
  /** 状态/角度图必须给出父对象稳定 ID，用来定位基底记录。 */
  baseStableId?: string;
}

export interface SettingMediaSelection {
  version: number;
  candidate: number;
  fileName: string;
  absolutePath?: string;
  relativePath: string;
  sha256?: string;
}

export interface SettingMediaBrief {
  identityKey: string;
  displayName?: string;
  currentSelection?: string;
  /** 正式素材记录的当前选用；文件可读才算可作主图显示，缺图与不可读分别如实呈现。 */
  selected: { version: number; candidate: number; fileName: string; absolutePath: string; relativePath: string; sha256?: string; readable: boolean } | null;
  candidates: Array<{
    version: number;
    candidate: number;
    fileName: string;
    selected: boolean;
    platformStatus: string;
    downloadStatus: string;
    reviewStatus: string;
  }>;
}

export interface SettingMediaChainView {
  ok: true;
  kind: SettingMediaKind;
  stableId: string;
  identityKey: string;
  baseIdentityKey: string | null;
  base: SettingMediaSelection | null;
  own: SettingMediaBrief | null;
  history: Array<{ version: number; model: string; taskId: string; expectedCount: number; references: Array<{ order: number; fileName: string; purpose?: string }> }>;
  blocker: string | null;
}

export interface SettingGenerationPlanInput extends SettingMediaRequest {
  model: string;
  prompt: string;
  params: Record<string, unknown>;
  /** 除基底图（如有）外，本次额外挂载的垫图数量；用于同步校验模型参考上限与 {{Image N}} 槽位范围。 */
  extraReferenceCount?: number;
}

export interface SettingGenerationPlan {
  ok: true;
  kind: SettingMediaKind;
  stableId: string;
  identityKey: string;
  baseIdentityKey: string | null;
  model: string;
  prompt: string;
  params: Record<string, unknown>;
  references: Array<{ order: number; fileName: string; purpose?: string }>;
  expectedCount: number;
}

export type SettingMediaFailure =
  | { ok: false; code: "invalid-setting-id" | "unknown-model" | "invalid-model-settings" | "missing-base" | "invalid-prompt" | "base-file-missing" | "setting-media-failed"; message: string };

function identityOf(kind: SettingMediaKind, stableId: string): MediaIdentity | null {
  return settingMediaIdentity(kind, stableId);
}

function isSafeMediaFileName(fileName: unknown): fileName is string {
  if (typeof fileName !== "string") return false;
  const trimmed = fileName.trim();
  if (trimmed.length === 0 || trimmed !== fileName) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed.includes("\0")) {
    return false;
  }
  return true;
}

async function resolveSettingCandidatePath(
  projectRoot: string,
  identity: MediaIdentity,
  candidate: MediaCandidateRecord,
): Promise<{ absolutePath: string; relativePath: string; sha256?: string; readable: boolean }> {
  // 严格校验 candidate.fileName：含 `/`, `\`, `..` 或 `\0` 一律拒绝，绝不参与路径拼接或回退返回。
  if (!isSafeMediaFileName(candidate.fileName)) {
    return {
      absolutePath: "",
      relativePath: "",
      readable: false,
    };
  }

  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const candidatesToCheck: Array<{ rel: string; abs: string }> = [];
  const seenRel = new Set<string>();
  const pushRelCandidate = (rawRel: string | undefined): void => {
    if (typeof rawRel !== "string") return;
    const trimmed = rawRel.trim();
    if (!trimmed || trimmed.includes("\0")) return;
    // 严禁在校验前剥离前导 `/` 或 `\`，交由 resolveSafeProjectRelativePath 严格拦截 POSIX 绝对路径与 UNC 路径。
    if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return;
    const safeAbs = resolveSafeProjectRelativePath(projectRoot, trimmed);
    if (safeAbs === null) return;
    const normalized = trimmed.replaceAll("\\", "/");
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seenRel.has(key)) return;
    seenRel.add(key);
    candidatesToCheck.push({ rel: normalized, abs: safeAbs });
  };
  const pushDirAndFileCandidate = (rawDir: string | undefined): void => {
    if (typeof rawDir !== "string") return;
    const trimmedDir = rawDir.trim();
    if (!trimmedDir || trimmedDir.includes("\0") || trimmedDir.startsWith("/") || trimmedDir.startsWith("\\")) return;
    const cleanDir = trimmedDir.replaceAll("\\", "/").replace(/\/+$/u, "");
    if (!cleanDir) return;
    pushRelCandidate(`${cleanDir}/${candidate.fileName}`);
  };

  // 优先检查 candidate.relativePath、candidate.mediaDir、identity.mediaDir，
  // 再依次回退到 mediaOutputDirectory / 实体目录（D64）/ assets/library/<objectId>。
  if (typeof candidate.relativePath === "string" && candidate.relativePath.trim().length > 0) {
    const trimmedRel = candidate.relativePath.trim();
    if (
      trimmedRel.includes("\0") ||
      trimmedRel.startsWith("/") ||
      trimmedRel.startsWith("\\") ||
      resolveSafeProjectRelativePath(projectRoot, trimmedRel) === null
    ) {
      return {
        absolutePath: "",
        relativePath: "",
        readable: false,
      };
    }
    pushRelCandidate(trimmedRel);
  }
  pushDirAndFileCandidate(candidate.mediaDir);
  pushDirAndFileCandidate(identity.mediaDir);
  pushDirAndFileCandidate(mediaOutputDirectory(identity));
  const resolvedEntity = await resolveSettingEntityDir(projectRoot, identity.objectId).catch(() => null);
  if (resolvedEntity !== null) {
    pushDirAndFileCandidate(resolvedEntity.relDir);
  }
  pushDirAndFileCandidate(mediaLibraryDirectory(canonicalMediaObjectId(identity.objectId)));

  for (const item of candidatesToCheck) {
    try {
      const linkInfo = await lstat(item.abs);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        continue;
      }
      const resolvedReal = await realpath(item.abs);
      const relFromRoot = path.relative(realRoot, resolvedReal);
      if (
        relFromRoot === "" ||
        relFromRoot === "." ||
        relFromRoot === ".." ||
        relFromRoot.startsWith(`..${path.sep}`) ||
        relFromRoot.startsWith("../") ||
        path.isAbsolute(relFromRoot)
      ) {
        continue;
      }
      const described = await describeMediaFile(resolvedReal).catch(() => undefined);
      if (described !== undefined && described.bytes > 0) {
        return {
          absolutePath: resolvedReal,
          relativePath: relFromRoot.replaceAll("\\", "/"),
          sha256: described.sha256,
          readable: true,
        };
      }
    } catch {
      continue;
    }
  }
  // 全部候选均未通过 realpath 沙箱验真时，绝不回退返回未验真的 absPath 或 path.join(projectRoot, fallbackRel)。
  return {
    absolutePath: "",
    relativePath: candidatesToCheck[0]?.rel ?? "",
    readable: false,
  };
}

/**
 * D1-04: 统一解析设定素材记录的主选候选（兼容单选与多视角包模式）：
 * 1. `fileName === record.currentSelection` 精确匹配且未拒用（`reviewStatus !== "rejected"`）；
 * 2. 首个已启用 `active_variants`（`enabled === true` 且非 `rejected`）对应的未拒用候选；
 * 3. `candidates.find((c) => c.selected && c.reviewStatus !== "rejected")`。
 */
export function resolvePrimarySettingCandidate(record: MediaRecord | undefined): MediaCandidateRecord | undefined {
  if (record === undefined) return undefined;
  const currentSel = record.currentSelection?.trim();
  if (currentSel) {
    const exact = record.candidates.find(
      (candidate) => candidate.fileName === currentSel && candidate.reviewStatus !== "rejected",
    );
    if (exact !== undefined) return exact;
  }
  if (Array.isArray(record.active_variants)) {
    for (const variant of record.active_variants) {
      if (variant.enabled !== true || variant.status === "rejected") continue;
      const matched = record.candidates.find(
        (candidate) => candidate.fileName === variant.fileName && candidate.reviewStatus !== "rejected",
      );
      if (matched !== undefined) return matched;
    }
  }
  return record.candidates.find((candidate) => candidate.selected && candidate.reviewStatus !== "rejected");
}

async function briefOf(projectRoot: string, record: MediaRecord | undefined): Promise<SettingMediaBrief | null> {
  if (record === undefined) return null;
  const selectedCandidate = resolvePrimarySettingCandidate(record);
  let selected: SettingMediaBrief["selected"] = null;
  if (selectedCandidate !== undefined) {
    const resolved = await resolveSettingCandidatePath(projectRoot, record.identity, selectedCandidate);
    selected = {
      version: selectedCandidate.version,
      candidate: selectedCandidate.candidate,
      fileName: selectedCandidate.fileName,
      absolutePath: resolved.readable ? resolved.absolutePath : "",
      relativePath: resolved.relativePath,
      ...(resolved.readable && resolved.sha256 !== undefined ? { sha256: resolved.sha256 } : {}),
      readable: resolved.readable,
    };
  }
  return {
    identityKey: mediaIdentityKey(record.identity),
    displayName: record.displayName,
    currentSelection: record.currentSelection,
    selected,
    candidates: record.candidates.map((candidate) => ({
      version: candidate.version,
      candidate: candidate.candidate,
      fileName: candidate.fileName,
      selected: candidate.selected,
      platformStatus: candidate.platformStatus,
      downloadStatus: candidate.downloadStatus,
      reviewStatus: candidate.reviewStatus,
      ...(candidate.relativePath === undefined ? {} : { relativePath: candidate.relativePath }),
    }))
  };
}

async function canonicalSettingRoot(projectRoot: string): Promise<string> {
  return realpath(projectRoot).catch(() => path.resolve(projectRoot));
}

async function selectedCandidateOf(projectRoot: string, identity: MediaIdentity): Promise<SettingMediaSelection | null> {
  const canonicalRoot = await canonicalSettingRoot(projectRoot);
  const record = await readMediaRecord(canonicalRoot, identity);
  const candidate = resolvePrimarySettingCandidate(record);
  if (record === undefined || candidate === undefined) return null;
  const resolved = await resolveSettingCandidatePath(projectRoot, record.identity, candidate);
  return {
    version: candidate.version,
    candidate: candidate.candidate,
    fileName: candidate.fileName,
    ...(resolved.readable && resolved.absolutePath.length > 0 ? { absolutePath: resolved.absolutePath } : {}),
    relativePath: resolved.relativePath,
    ...(resolved.readable && resolved.sha256 !== undefined ? { sha256: resolved.sha256 } : {}),
  };
}

async function historyOf(projectRoot: string, identity: MediaIdentity): Promise<SettingMediaChainView["history"]> {
  const dir = path.join(projectRoot, generationBatchesDirectory);
  try { await access(dir); } catch { return []; }
  const prefix = identity.objectId + "_" + identity.purpose + "_";
  const history: SettingMediaChainView["history"] = [];
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".md") || !file.startsWith(prefix)) continue;
    const parsed = parseMediaBatchRecord(await readFile(path.join(dir, file), "utf8"));
    if (parsed === undefined) continue;
    history.push({
      version: parsed.version,
      model: parsed.model ?? "未知",
      taskId: parsed.taskId ?? "未知",
      expectedCount: parsed.expectedCount ?? 0,
      references: parsed.references.slice().sort((a, b) => a.order - b.order).map((reference) => ({ order: reference.order, fileName: reference.fileName, ...(reference.purpose ? { purpose: reference.purpose } : {}) }))
    });
  }
  return history.sort((a, b) => b.version - a.version);
}

/** 读取设定素材链；缺基底时明确拦截，不按名称回退。 */
export async function readSettingMediaChain(
  projectRoot: string,
  request: SettingMediaRequest,
): Promise<SettingMediaChainView | SettingMediaFailure> {
  const identity = identityOf(request.kind, request.stableId);
  if (identity === null) return { ok: false, code: "invalid-setting-id", message: `${request.kind} 需要合法的稳定 ID，收到 ${request.stableId}` };
  const identityKey = mediaIdentityKey(identity);
  let baseIdentityKey: string | null = null;
  let base: SettingMediaSelection | null = null;
  let blocker: string | null = null;
  // 场景角度图按 ang- 独立身份，不套用人物 chr- 基底；只有人物状态图需要基底。
  if (request.kind === "state") {
    const baseIdentity = identityOf("foundation", request.baseStableId ?? "");
    if (baseIdentity === null) return { ok: false, code: "invalid-setting-id", message: `${request.kind} 必须给出父对象的稳定 ID，收到 ${request.baseStableId ?? ""}` };
    baseIdentityKey = mediaIdentityKey(baseIdentity);
    const selected = await selectedCandidateOf(projectRoot, baseIdentity);
    if (selected === null) {
      blocker = `缺少基底选用版本（${baseIdentityKey}）；先为父对象生成基底图并显式选用。`;
    } else {
      base = {
        version: selected.version,
        candidate: selected.candidate,
        fileName: selected.fileName,
        ...(selected.absolutePath !== undefined ? { absolutePath: selected.absolutePath } : {}),
        relativePath: selected.relativePath,
        ...(selected.sha256 !== undefined ? { sha256: selected.sha256 } : {}),
      };
    }
  }
  const canonicalRoot = await canonicalSettingRoot(projectRoot);
  const own = await readMediaRecord(canonicalRoot, identity);
  return {
    ok: true,
    kind: request.kind,
    stableId: request.stableId,
    identityKey,
    baseIdentityKey,
    base,
    own: await briefOf(projectRoot, own),
    history: await historyOf(projectRoot, identity),
    blocker
  };
}

/** 复核提示词：校验全部 {{Image N}} 占位符在 1..refCount 范围内，禁止硬编码图名标签。 */
function checkPrompt(prompt: string, refCount = 1, requireImage1 = true): string | null {
  if (requireImage1 && !prompt.includes("{{Image 1}}")) return "提示词必须包含 {{Image 1}}，让它指向顺序第一的参考图。";
  const placeholders = promptPlaceholders(prompt);
  const outOfRange = placeholders.filter((slot) => slot.index < 1 || slot.index > refCount);
  if (outOfRange.length > 0) {
    return `提示词引用了未挂载的参考槽位：${outOfRange.map((slot) => `{{${slot.kind} ${slot.index}}}`).join("、")}（当前共 ${refCount} 张）。`;
  }
  if (/(人物基底图|人物状态参考图|场景基底图|场景角度参考图)\s*[：:]/u.test(prompt)) return "提示词不能包含「人物基底图：」一类的图片标签。";
  return null;
}

/** 只读生成计划：把选中基底的精确版本放到第一位，并保留可独立编辑的提示词。 */
export async function buildSettingGenerationPlan(
  projectRoot: string,
  input: SettingGenerationPlanInput,
): Promise<SettingGenerationPlan | SettingMediaFailure> {
  const chain = await readSettingMediaChain(projectRoot, input);
  if (chain.ok === false) return chain;
  if (input.kind === "state" && (chain.blocker !== null || chain.base === null || chain.baseIdentityKey === null)) {
    return { ok: false, code: "missing-base", message: chain.blocker ?? "缺少基底选用版本。" };
  }
  const model = findModelByKey(input.model);
  if (model === undefined || model.modality !== "image") return { ok: false, code: "unknown-model", message: `未知图片模型 ${input.model}` };
  const base = chain.base;
  const baseCount = base === null ? 0 : 1;
  const rawExtra = input.extraReferenceCount ?? (typeof input.params.__extraReferenceCount === "number" ? input.params.__extraReferenceCount : 0);
  const extraCount = Number.isFinite(rawExtra) && rawExtra > 0 ? Math.trunc(rawExtra) : 0;
  const refCount = baseCount + extraCount;
  const cleanParams = Object.fromEntries(Object.entries(input.params).filter(([key]) => key !== "__extraReferenceCount"));
  const modeType = refCount > 0 ? "image2image" : "text2image";
  const checked = validateModelSettings(model.key, modeType, cleanParams, { imageCount: refCount });
  if (!checked.valid) return { ok: false, code: "invalid-model-settings", message: checked.reason ?? "模型参数不合法" };
  const references = base === null ? [] : [{
    order: 1,
    fileName: base.fileName,
    purpose: `基底 ${formatMediaVersion(base.version)}${formatMediaCandidate(base.candidate)}`,
  }];
  if (refCount > 0) {
    const promptIssue = checkPrompt(input.prompt, refCount, base !== null);
    if (promptIssue !== null) return { ok: false, code: "invalid-prompt", message: promptIssue };
  }
  if (base !== null) {
    const described = !base.absolutePath ? undefined : await describeMediaFile(base.absolutePath);
    if (described === undefined || described.bytes <= 0) return { ok: false, code: "base-file-missing", message: `基底文件不存在或为空：${base.fileName}` };
  }
  const rawCount = Number(cleanParams.count ?? (model.counts?.[0] ?? 1));
  const expectedCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 1;
  return {
    ok: true,
    kind: input.kind,
    stableId: input.stableId,
    identityKey: chain.identityKey,
    baseIdentityKey: chain.baseIdentityKey,
    model: input.model,
    prompt: input.prompt,
    params: cleanParams,
    references,
    expectedCount
  };
}

export interface SettingGenerationStubResult {
  identityKey: string;
  version: number;
  taskId: string;
  candidates: Array<{ version: number; candidate: number; fileName: string; selected: boolean }>;
}

/**
 * 替身提交：只写批次记录与候选登记，不调用平台、不写图片文件。
 * 候选全部未下载、未选用；必须再由用户显式选用其一。
 */
export async function commitSettingGenerationStub(
  projectRoot: string,
  plan: SettingGenerationPlan,
): Promise<SettingGenerationStubResult | SettingMediaFailure> {
  const identity = settingMediaIdentity(plan.kind, plan.stableId);
  if (identity === null) return { ok: false, code: "invalid-setting-id", message: `${plan.kind} 需要合法的稳定 ID，收到 ${plan.stableId}` };
  return withProjectWriteLock(projectRoot, async () => {
    const now = new Date().toISOString();
    const taskId = `stub-${Date.now().toString(16)}`;
    const batch: Omit<MediaBatchRecord, "version" | "createdAt"> & { createdAt?: string } = {
      identity,
      mode: "generate",
      prompt: plan.prompt,
      references: plan.references.map((reference) => ({ order: reference.order, fileName: reference.fileName, ...(reference.purpose ? { purpose: reference.purpose } : {}) })),
      platform: "替身",
      model: plan.model,
      aspect: String(plan.params.ratio ?? "未知"),
      duration: "未知",
      submittedAt: now,
      taskId,
      expectedCount: plan.expectedCount,
      actualCount: plan.expectedCount,
      candidates: Array.from({ length: plan.expectedCount }, (_, index) => ({
        candidate: index + 1,
        complete: false,
        note: "替身返回，未下载真实文件；需用户显式选用"
      })),
      sources: [{ kind: "设定稳定 ID", path: plan.stableId }],
      createdAt: now
    };
    const canonicalRoot = await canonicalSettingRoot(projectRoot);
    const reserved = await reserveMediaBatch(canonicalRoot, batch);
    const previous = await readMediaRecord(canonicalRoot, identity);
    const added: MediaCandidateRecord[] = Array.from({ length: plan.expectedCount }, (_, index) => ({
      version: reserved.version,
      candidate: index + 1,
      fileName: `${identity.objectId}_${identity.purpose}_${formatMediaVersion(reserved.version)}_${formatMediaCandidate(index + 1)}.png`,
      platformStatus: "completed",
      downloadStatus: "not-downloaded",
      reviewStatus: "unreviewed",
      selected: false,
      taskId,
      note: "替身返回，未下载真实文件"
    }));
    const record: MediaRecord = {
      identity: {
        ...identity,
        ...(previous?.identity.mediaDir !== undefined ? { mediaDir: previous.identity.mediaDir } : {}),
        ...(previous?.identity.shortTitle !== undefined ? { shortTitle: previous.identity.shortTitle } : {}),
      },
      displayName: previous?.displayName ?? identity.objectId,
      source: previous?.source ?? "generated",
      candidates: [...(previous?.candidates ?? []), ...added],
      createdAt: previous?.createdAt ?? now,
      updatedAt: now
    };
    if (previous?.currentSelection !== undefined) record.currentSelection = previous.currentSelection;
    if (previous?.active_variants !== undefined) record.active_variants = previous.active_variants;
    if (previous?.totalCredits !== undefined) record.totalCredits = previous.totalCredits;
    if (previous?.notes !== undefined) record.notes = previous.notes;
    await writeMediaRecord(canonicalRoot, record);
    return {
      identityKey: mediaIdentityKey(identity),
      version: reserved.version,
      taskId,
      candidates: added.map((candidate) => ({ version: candidate.version, candidate: candidate.candidate, fileName: candidate.fileName, selected: false }))
    };
  });
}

/** 严格选定已有设定候选：必须验证磁盘真文件存在且可读，彻底封堵无文件替身直通已选用漏洞。 */
export async function selectSettingStubCandidate(
  projectRoot: string,
  input: { identityKey: string; version: number; candidate: number },
): Promise<SettingMediaBrief | SettingMediaFailure | { ok: false; code: "media-file-missing"; message: string }> {
  const identity = parseStoredIdentity(input.identityKey);
  if (identity === null) return { ok: false, code: "invalid-setting-id", message: `identityKey 不合法：${input.identityKey}` };
  return withProjectWriteLock(projectRoot, async () => {
    const canonicalRoot = await canonicalSettingRoot(projectRoot);
    const record = await readMediaRecord(canonicalRoot, identity);
    if (record === undefined) return { ok: false, code: "setting-media-failed", message: `素材记录不存在：${input.identityKey}` };
    const index = record.candidates.findIndex((item) => item.version === input.version && item.candidate === input.candidate);
    if (index < 0) return { ok: false, code: "setting-media-failed", message: `候选不存在：v${input.version} c${input.candidate}` };
    const target = record.candidates[index]!;
    const resolved = await resolveSettingCandidatePath(projectRoot, record.identity, target);
    if (!resolved.readable || resolved.sha256 === undefined) {
      return {
        ok: false as const,
        code: "media-file-missing" as const,
        message: `候选「${target.fileName}」没有真实图片文件或文件已损坏，不能直接设为已定妆/已通过。`,
      };
    }
    const candidates = record.candidates.map((item, position) => ({
      ...item,
      selected: position === index,
      ...(position === index
        ? {
            reviewStatus: "accepted" as const,
            downloadStatus: "downloaded" as const,
            sha256: resolved.sha256,
            relativePath: resolved.relativePath,
          }
        : {}),
    }));
    const selected = candidates[index]!;
    const updated: MediaRecord = { ...record, candidates, currentSelection: selected.fileName, updatedAt: new Date().toISOString() };
    await writeMediaRecord(canonicalRoot, updated);
    return (await briefOf(projectRoot, updated))!;
  });
}

function detectImageKind(bytes: Buffer): "png" | "jpeg" | "webp" | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

/** 自带图直设为定妆（路径 A）：0 生图额度、免二审、验真图片容器头与哈希后直接写入 accepted+selected。 */
export async function adoptReferenceAsSetting(
  projectRoot: string,
  input: {
    kind: SettingMediaKind;
    stableId: string;
    sourceRelativePath?: string;
    bytesBase64?: string;
    fileName?: string;
    note?: string;
  },
): Promise<
  | { ok: true; brief: SettingMediaBrief; adoptedRelativePath: string; sha256: string; creditsUsed: 0; summaryWarnings?: string[] }
  | SettingMediaFailure
  | { ok: false; code: "media-file-missing" | "invalid-media-format"; message: string }
> {
  const identity = identityOf(input.kind, input.stableId);
  if (identity === null) {
    return { ok: false, code: "invalid-setting-id", message: `${input.kind} 需要合法稳定 ID，收到 ${input.stableId}` };
  }
  let imageBytes: Buffer;
  let extHint = ".png";
  if (typeof input.bytesBase64 === "string" && input.bytesBase64.length > 0) {
    const estimatedBytes = Math.ceil((input.bytesBase64.length * 3) / 4);
    if (estimatedBytes > MAX_SETTING_IMAGE_BYTES + 4) {
      return { ok: false, code: "invalid-media-format", message: "自带定妆图体积超过上限（25 MB），请压缩后再导入。" };
    }
    imageBytes = Buffer.from(input.bytesBase64, "base64");
    if (imageBytes.length > MAX_SETTING_IMAGE_BYTES) {
      return { ok: false, code: "invalid-media-format", message: "自带定妆图体积超过上限（25 MB），请压缩后再导入。" };
    }
    if (input.fileName) {
      const parsedExt = path.extname(input.fileName).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".webp"].includes(parsedExt)) extHint = parsedExt;
    }
  } else if (typeof input.sourceRelativePath === "string" && input.sourceRelativePath.trim().length > 0) {
    const safeAbs = resolveSafeProjectRelativePath(projectRoot, input.sourceRelativePath);
    if (safeAbs === null) {
      return { ok: false, code: "media-file-missing", message: "自带定妆图路径超出当前项目范围。" };
    }
    const linkInfo = await lstat(safeAbs).catch(() => null);
    if (linkInfo === null) {
      return { ok: false, code: "media-file-missing", message: `找不到自带定妆原图：${input.sourceRelativePath}` };
    }
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      return { ok: false, code: "media-file-missing", message: `自带定妆原图不是常规文件或为符号链接：${input.sourceRelativePath}` };
    }
    const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    let resolvedReal: string;
    try {
      resolvedReal = await realpath(safeAbs);
    } catch {
      return { ok: false, code: "media-file-missing", message: `找不到自带定妆原图：${input.sourceRelativePath}` };
    }
    const relFromRoot = path.relative(realRoot, resolvedReal);
    if (relFromRoot === "" || relFromRoot === ".." || relFromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relFromRoot)) {
      return { ok: false, code: "media-file-missing", message: "自带定妆原图链接不能指向项目外或项目根目录本身。" };
    }
    try {
      const info = await stat(resolvedReal);
      if (!info.isFile()) {
        return { ok: false, code: "media-file-missing", message: `自带定妆原图不是常规文件：${input.sourceRelativePath}` };
      }
      if (info.size > MAX_SETTING_IMAGE_BYTES) {
        return { ok: false, code: "invalid-media-format", message: "自带定妆图体积超过上限（25 MB），请压缩后再导入。" };
      }
      imageBytes = await readFile(resolvedReal);
    } catch {
      return { ok: false, code: "media-file-missing", message: `无法读取自带定妆原图：${input.sourceRelativePath}` };
    }
    const parsedExt = path.extname(resolvedReal).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp"].includes(parsedExt)) extHint = parsedExt;
  } else {
    return { ok: false, code: "media-file-missing", message: "请提供项目内自带图片路径或图片字节内容。" };
  }

  const mediaKind = detectImageKind(imageBytes);
  if (mediaKind === null) {
    return { ok: false, code: "invalid-media-format", message: "自带定妆图必须是合法的 PNG、JPEG 或 WEBP 图片。" };
  }
  const normalizedExt = mediaKind === "jpeg" ? (extHint === ".jpeg" ? ".jpeg" : ".jpg") : `.${mediaKind}`;

  return withProjectWriteLock(projectRoot, async () => {
    const canonicalRoot = await canonicalSettingRoot(projectRoot);
    const previous = await readMediaRecord(canonicalRoot, identity);
    const maxVersion = (previous?.candidates ?? []).reduce((max, item) => Math.max(max, item.version), 0);
    const version = maxVersion + 1;
    const candidateNumber = 1;
    const fileName = `${identity.objectId}_${identity.purpose}_${formatMediaVersion(version)}_${formatMediaCandidate(candidateNumber)}${normalizedExt}`;
    const resolvedEntity = await resolveSettingEntityDir(projectRoot, identity.objectId).catch(() => null);
    const targetRelDir = (
      resolvedEntity?.relDir ?? mediaLibraryDirectory(canonicalMediaObjectId(identity.objectId))
    ).replaceAll("\\", "/");
    const targetRelPosix = `${targetRelDir}/${fileName}`.replaceAll("\\", "/");
    const targetAbs = path.join(projectRoot, ...targetRelDir.split("/"), fileName);
    await atomicWriteFile(targetAbs, imageBytes, { mediaKind, allowedRoot: projectRoot });
    const described = await describeMediaFile(targetAbs);
    if (described === undefined || described.bytes <= 0) {
      return { ok: false as const, code: "media-file-missing" as const, message: "定妆图写入后校验失败。" };
    }
    const now = new Date().toISOString();
    const candidates: MediaCandidateRecord[] = [
      ...(previous?.candidates ?? []).map((item) => ({ ...item, selected: false })),
      {
        version,
        candidate: candidateNumber,
        fileName,
        mediaDir: targetRelDir,
        relativePath: targetRelPosix,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true,
        bytes: described.bytes,
        sha256: described.sha256,
        note: input.note?.trim() || "自带参考图设为定妆（0 额度免二审）",
      },
    ];
    const nextRecord: MediaRecord = {
      identity: {
        ...(previous?.identity ?? identity),
        mediaDir: targetRelDir,
      },
      displayName: previous?.displayName ?? identity.objectId,
      source: previous?.source ?? "imported",
      currentSelection: fileName,
      ...(previous?.active_variants !== undefined ? { active_variants: previous.active_variants } : {}),
      ...(previous?.totalCredits !== undefined ? { totalCredits: previous.totalCredits } : {}),
      candidates,
      ...(previous?.notes !== undefined ? { notes: previous.notes } : {}),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    await writeMediaRecord(canonicalRoot, nextRecord);
    const summaryWarnings: string[] = [];
    let touchedRelPaths: string[] = [mediaRecordPath(nextRecord.identity)];
    try {
      const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [mediaRecordPath(nextRecord.identity)],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      touchedRelPaths = filtered.touchedRelPaths;
      for (const failure of filtered.writeFailures) {
        summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
      }
      for (const issue of assembled.issues ?? []) {
        if (issue.code === "content-summary-manual-drift") {
          summaryWarnings.push(issue.message);
        }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      summaryWarnings.push(`自动汇总总单刷新失败：${msg}`);
      console.warn(`[setting-media] assembleContentTree failed for ${projectRoot}: ${msg}`);
    }
    if (touchedRelPaths.length > 0) {
      await syncBaselineAfterDesktopWrite(projectRoot, touchedRelPaths);
    }
    const brief = (await briefOf(projectRoot, nextRecord))!;
    return {
      ok: true as const,
      brief,
      adoptedRelativePath: targetRelPosix,
      sha256: described.sha256,
      creditsUsed: 0 as const,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

function parseStoredIdentity(identityKey: string): MediaIdentity | null {
  for (const kind of SETTING_KINDS) {
    const parts = identityKey.split(":");
    if (parts.length !== 2 || !parts[1]!.endsWith(`/${kind}`)) continue;
    const stableId = parts[1]!.slice(0, -(`/${kind}`.length));
    const identity = identityOf(kind, stableId);
    if (identity !== null && mediaIdentityKey(identity) === identityKey) return identity;
  }
  return null;
}
