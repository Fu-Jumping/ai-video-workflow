// 即梦（Dreamina Canvas CLI）生成平台适配实现（实现 GenerationPlatform 契约）：
// - 自动复用/创建项目绑定画布，并持久化至 <projectRoot>/.cranefilm/dreamina-bindings.json；
// - 本地参考图按安全路径校验 + SHA256 去重上传（resource upload + node create --import-kind local_upload），
//   并将提示词中的 {{Image N}} / @名称 转为官方占位符 {{node:<nodeId>}}；
// - 强制先保存草稿并 node quote 报价（0 扣费），仅在创作者确认 approvedCreditCeiling 后才执行 node confirm + node run；
// - creditToken 仅驻留调用内存并登记临时脱敏租约，绝不落盘、绝不写日志；
// - operation status 轮询完成后经 resource download 下载至安全临时文件读入 Buffer 并清理，交由 TaskManager 原子归档入暗房选片台。
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { acquireTemporaryRedactedSecret, redactSecrets } from "../log/secret-redactor.js";
import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import {
  assertSafeProjectMediaReference,
  assertSafeProjectMediaReferenceSync,
  SafeMediaRefError,
} from "../references/safe-media-ref.js";
import { TaskCancelledError } from "../tasks/health-check.js";
import {
  GenerationPlatformHttpError,
  type GenerationJobSnapshot,
  type GenerationJobStatus,
  type GenerationLookupContext,
  type GenerationPlatform,
  type GenerationPlatformArtifact,
  type GenerationPlatformMetrics,
  type GenerationQuoteResult,
  type GenerationReferenceInput,
  type GenerationSubmitInput,
} from "../tasks/platform-types.js";
import {
  ALLOWED_DREAMINA_WEB_HOSTS,
  bindDreaminaCanvas,
  CorruptDreaminaBindingsError,
  dreaminaBindingsPath,
  getCachedDreaminaReference,
  readDreaminaBindings,
  readDreaminaBindingsReadOnly,
  upsertDreaminaReference,
  type DreaminaCanvasBinding,
} from "./dreamina-bindings.js";
import {
  createDreaminaCliRunner,
  type DreaminaCliExecutionResult,
  type DreaminaCliRunner,
  type DreaminaGenerationMode,
} from "./dreamina-cli-runner.js";

export const DREAMINA_PLATFORM_ID = "dreamina";
export const DREAMINA_DEFAULT_IMAGE_MODEL = "seedream_5.5";
export const DREAMINA_DEFAULT_VIDEO_MODEL = "seedance_2.5";
export const DREAMINA_QUOTE_TTL_MS = 15 * 60 * 1000;

const DEFAULT_MAX_REFERENCE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_TRACKED_QUOTES = 2000;
const MAX_CONSUMED_DRAFTS = 10_000;
const DREAMINA_LOGIN_URL_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export function sanitizeDreaminaLoginUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || DREAMINA_LOGIN_URL_CONTROL_CHAR_PATTERN.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || !parsed.hostname) {
    return undefined;
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
  if (bareHost.length === 0 || isIP(bareHost) !== 0) {
    return undefined;
  }
  const labels = bareHost.split(".");
  if (labels.some((label) => label.length === 0 || label.startsWith("xn--"))) {
    return undefined;
  }
  const allowedHost =
    ALLOWED_DREAMINA_WEB_HOSTS.has(bareHost) ||
    bareHost.endsWith(".jianying.com") ||
    bareHost.endsWith(".capcut.com");
  if (!allowedHost) {
    return undefined;
  }
  return parsed.href;
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DREAMINA_RESOURCE_URI_PREFIX = "dreamina-resource://";
const DEFINITELY_ABSENT_OPERATION_REASONS = new Set([
  "not_found",
  "not-found",
  "operation_not_found",
  "operation-not-found",
  "submit_not_found",
  "submit-not-found",
  "task_not_found",
  "task-not-found",
  "job_not_found",
  "job-not-found",
  "absent",
]);

function isRemoteOperationDefinitelyAbsent(statusRes: DreaminaCliExecutionResult): boolean {
  // 1. 任何本地进程/网络/超时/半途故障一律不可判为远端不存在，严禁诱发二次下单重复扣费。
  if (
    statusRes.exitKind === "spawn-error"
    || statusRes.exitKind === "incomplete"
    || statusRes.exitKind === "auth-required"
    || statusRes.timedOut === true
  ) {
    return false;
  }
  // 2. 必须收到远端结构化 JSON 错误信封（envelope.ok === false）。
  if (statusRes.envelope === null || statusRes.envelope.ok !== false) {
    return false;
  }
  // 3. 5xx 网关或上游故障（如 502 upstream host not found）一律不可判为远端不存在。
  const numericCode =
    typeof statusRes.errorCode === "number"
      ? statusRes.errorCode
      : typeof statusRes.envelope.error?.code === "number"
        ? statusRes.envelope.error.code
        : undefined;
  if (numericCode !== undefined && numericCode >= 500) {
    return false;
  }
  // 4. 仅当远端业务结构化错误明确返回 404（且无冲突非操作原因）或结构化 reason 精确属于提交/操作不存在枚举时才返 absent；
  // 绝不对自由文本 errorMessage 做宽泛 not_found / no_such / 不存在 匹配。
  const rawReason = (
    (typeof statusRes.errorReason === "string" ? statusRes.errorReason : "")
    || (typeof statusRes.envelope.error?.reason === "string" ? statusRes.envelope.error.reason : "")
  ).trim().toLowerCase();
  if (numericCode === 404) {
    return rawReason.length === 0 || DEFINITELY_ABSENT_OPERATION_REASONS.has(rawReason);
  }
  return rawReason.length > 0 && DEFINITELY_ABSENT_OPERATION_REASONS.has(rawReason);
}

export interface DreaminaAuthStatus {
  cliAvailable: boolean;
  cliVersion: string | null;
  authenticated: boolean;
  authRequired: boolean;
  accountId?: string | null;
  accountLabel?: string | null;
  membership?: string | null;
  credits?: number | null;
  code?: string;
  message: string;
}

export interface DreaminaLoginChallengeResult {
  ok: boolean;
  status: "reused" | "logged_in" | "authorization_required" | "failed";
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  expiresInSeconds?: number;
  code?: string;
  message: string;
}

export interface DreaminaAuthWaitResult {
  ok: boolean;
  status: "logged_in" | "timeout" | "expired" | "failed";
  accountLabel?: string | null;
  code?: string;
  message: string;
}

export interface DreaminaCanvasSummary {
  canvasId: string;
  title: string;
  webUrl: string | null;
  updatedAt?: string;
}

export interface DreaminaModelSummary {
  key: string;
  name: string;
  modality: "image" | "video";
  modes: string[];
  maxRefs: number;
  ratios: string[];
  resolutions: string[];
  durations: number[];
}

export interface DreaminaQuoteResult extends GenerationQuoteResult {
  draftNodeId: string;
  canvasId: string;
  canvasWebUrl: string | null;
  mode: DreaminaGenerationMode;
  model: string;
}

export interface DreaminaIssuedQuoteRecord {
  quoteId: string;
  providerId: "dreamina";
  projectRoot: string;
  canvasId: string;
  canvasWebUrl: string | null;
  draftNodeId: string;
  payloadSha256: string;
  referenceSha256s: string[];
  estimatedCredits: number;
  minimumCreditCeiling: number;
  creditUnit: string;
  requiresConfirmation: boolean;
  mode: DreaminaGenerationMode;
  model: string;
  expiresAt: number;
  consumed: boolean;
  state: "quoted" | "dispatched" | "submitted";
}

export interface DreaminaQuoteConsumeInput {
  quoteId?: string;
  projectRoot: string;
  canvasId?: string;
  draftNodeId?: string;
  category: GenerationSubmitInput["category"];
  objectId: string;
  purpose: string;
  prompt: string;
  modeType?: string;
  model?: string;
  aspect?: string;
  resolution?: string;
  duration?: string;
  count?: number;
  references?: readonly GenerationReferenceInput[];
  targetOutputDir?: string;
  approvedCreditCeiling?: number;
  extraParams?: Record<string, unknown>;
}

export type DreaminaQuoteConsumeResult =
  | { ok: true; record: DreaminaIssuedQuoteRecord }
  | { ok: false; httpStatus: number; code: string; message: string };

export interface DreaminaPlatformOptions {
  runner?: DreaminaCliRunner;
  getCliPath?: () => string | null | undefined;
  getProfile?: () => string | null | undefined;
  env?: NodeJS.ProcessEnv;
  maxReferenceBytes?: number;
  maxDownloadBytes?: number;
  quoteTtlMs?: number;
  now?: () => number;
}

export interface DreaminaGenerationPlatform extends GenerationPlatform {
  readonly platformId: "dreamina";
  readonly runner: DreaminaCliRunner;
  getAuthStatus(signal?: AbortSignal): Promise<DreaminaAuthStatus>;
  startLogin(signal?: AbortSignal): Promise<DreaminaLoginChallengeResult>;
  waitLogin(input: {
    deviceCode: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }): Promise<DreaminaAuthWaitResult>;
  getProjectCanvas(projectRoot: string): Promise<DreaminaCanvasBinding | null>;
  listCanvases(signal?: AbortSignal): Promise<{ ok: boolean; items: DreaminaCanvasSummary[]; code?: string; message?: string }>;
  bindProjectCanvas(
    projectRoot: string,
    canvas: { canvasId: string; title: string; webUrl?: string | null },
  ): Promise<DreaminaCanvasBinding>;
  createAndBindProjectCanvas(
    projectRoot: string,
    title?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; canvas: DreaminaCanvasBinding } | { ok: false; code: string; message: string }>;
  listModels(
    type: "image" | "video",
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; items: DreaminaModelSummary[]; code?: string; message?: string }>;
  quoteGeneration(input: GenerationSubmitInput, signal?: AbortSignal): Promise<DreaminaQuoteResult>;
  /** 同步核验服务端签发的即梦报价单并原子消费，防止参数篡改与并发/重放二次扣费。 */
  consumeQuoteForDispatch(input: DreaminaQuoteConsumeInput): DreaminaQuoteConsumeResult;
  /** 仅当派发在入队前因确定性前置校验失败且尚未触达远端 submit 时释放锁定的报价凭证。 */
  releaseUnqueuedQuote?(quoteId: string): void;
  /** 纯只读查看未过期报价单绑定的画布编号（不触发过期清理，保证后续过期错误码仍为 409 dreamina-quote-expired）。 */
  peekIssuedQuoteCanvasId?(quoteId: string): string | null;
  getIssuedQuote(quoteId: string): DreaminaIssuedQuoteRecord | null;
  lookupByIdempotencyKey(
    idempotencyKey: string,
    signal?: AbortSignal,
    context?: GenerationLookupContext,
  ): Promise<{ found: boolean; snapshot?: GenerationJobSnapshot }>;
  downloadAll(platformTaskId: string, signal?: AbortSignal): Promise<GenerationPlatformArtifact[]>;
}

const DREAMINA_STAGED_UPLOADS_FILE_NAME = "dreamina-staged-uploads.json";

interface DreaminaStagedUploadEntry {
  canvasId: string;
  sha256: string;
  resourceId: string;
  mediaType: "image" | "video";
  relativePath: string;
  uploadedAt: string;
}

interface DreaminaStagedUploadsStore {
  schemaVersion: 1;
  entries: Record<string, DreaminaStagedUploadEntry>;
}

interface DreaminaUploadedRef {
  index: number;
  relativePath: string;
  sha256: string;
  resourceId: string;
  nodeId: string;
  refToken: string;
  label?: string;
  fromCache: boolean;
}

interface DreaminaTrackedJob {
  platformTaskId: string;
  canvasId: string;
  canvasWebUrl: string | null;
  nodeId: string;
  submitId: string;
  resourceId?: string;
  resourceIds?: string[];
  input: GenerationSubmitInput;
  snapshot: GenerationJobSnapshot;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(record: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickNumber(record: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && /^\d+(?:\.\d+)?$/u.test(val.trim())) {
      const parsed = Number.parseFloat(val.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/** 构造稳定跨重启的平台任务标识（`<canvasId>:<submitId>`）。 */
export function formatDreaminaPlatformTaskId(canvasId: string, submitId: string): string {
  return `${canvasId}:${submitId}`;
}

export function parseDreaminaPlatformTaskId(
  platformTaskId: string,
): { canvasId: string; submitId: string } | null {
  const idx = platformTaskId.indexOf(":");
  if (idx <= 0 || idx >= platformTaskId.length - 1) return null;
  const canvasId = platformTaskId.slice(0, idx).trim();
  const submitId = platformTaskId.slice(idx + 1).trim();
  if (!canvasId || !submitId || submitId.includes(":")) return null;
  return { canvasId, submitId };
}

/** 非敏感可持久化的即梦资源引用 URI（不含任何签名或 token，仅用于 0-submit 补下载）。 */
export function formatDreaminaResourceUri(canvasId: string, resourceId: string): string {
  return `${DREAMINA_RESOURCE_URI_PREFIX}${encodeURIComponent(canvasId)}/${encodeURIComponent(resourceId)}`;
}

export function parseDreaminaResourceUri(uri: string): { canvasId: string; resourceId: string } | null {
  if (!uri.startsWith(DREAMINA_RESOURCE_URI_PREFIX)) return null;
  const rest = uri.slice(DREAMINA_RESOURCE_URI_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  try {
    const canvasId = decodeURIComponent(rest.slice(0, slash)).trim();
    const resourceId = decodeURIComponent(rest.slice(slash + 1)).trim();
    if (!canvasId || !resourceId) return null;
    return { canvasId, resourceId };
  } catch {
    return null;
  }
}

/** 从幂等键确定性派生合法小写 RFC-4122 v4 UUID（无幂等键时生成随机 UUID）。 */
export function deriveDreaminaSubmitId(idempotencyKey?: string): string {
  if (!idempotencyKey || idempotencyKey.trim().length === 0) {
    return randomUUID();
  }
  const digest = createHash("sha256").update(`avw-dreamina-submit:${idempotencyKey.trim()}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 映射 AVW / LibTV / 即梦原生模式到即梦 CLI 公开 --mode 枚举。 */
export function resolveDreaminaMode(input: {
  category: GenerationSubmitInput["category"];
  modeType?: string;
  refCount: number;
}): DreaminaGenerationMode {
  const raw = input.modeType?.trim().toLowerCase() ?? "";
  if (input.category !== "video") {
    if (raw === "i2i" || raw === "image2image" || raw === "multi_image" || raw === "image_edit") {
      return input.refCount > 0 ? "i2i" : "t2i";
    }
    if (raw === "t2i" || raw === "text2image") {
      return "t2i";
    }
    return input.refCount > 0 ? "i2i" : "t2i";
  }
  if (raw === "t2v" || raw === "text2video") {
    return "t2v";
  }
  if (raw === "first_last_frame" || raw === "frames2video" || raw === "first_last" || raw === "image2video") {
    return input.refCount > 0 ? "first_last_frame" : "t2v";
  }
  if (raw === "m2v" || raw === "multi_modal" || raw === "multimodal" || raw === "omni_reference" || raw === "reference2video") {
    return input.refCount > 0 ? "m2v" : "t2v";
  }
  if (input.refCount === 0) return "t2v";
  return input.refCount <= 2 ? "first_last_frame" : "m2v";
}

/** 解析即梦规范模型 ID（兼容 LibTV 默认模型键自动映射为即梦默认模型，同时透传所有即梦原生 canonical model）。 */
export function resolveDreaminaModel(
  category: GenerationSubmitInput["category"],
  requestedModel?: string,
  extraParams?: Record<string, unknown>,
): string {
  const explicitOverride =
    typeof extraParams?.dreaminaModel === "string" && extraParams.dreaminaModel.trim().length > 0
      ? extraParams.dreaminaModel.trim()
      : undefined;
  if (explicitOverride) return explicitOverride;

  const trimmed = requestedModel?.trim() ?? "";
  if (trimmed.length === 0) {
    return category === "video" ? DREAMINA_DEFAULT_VIDEO_MODEL : DREAMINA_DEFAULT_IMAGE_MODEL;
  }
  // 将 AVW 65 模型目录中常见 LibTV 默认键友好映射至即梦默认主力模型，避免被即梦服务端拒收。
  if (category === "video" && /^(?:star-video|lib-video|kling-|vidu-|hailuo-|wan-|veo-|sora-)/iu.test(trimmed)) {
    return DREAMINA_DEFAULT_VIDEO_MODEL;
  }
  if (category !== "video" && /^(?:lib-image|mj-|flux-|gpt-image-|nano-banana|recraft-)/iu.test(trimmed)) {
    return DREAMINA_DEFAULT_IMAGE_MODEL;
  }
  return trimmed;
}

function parseDurationSeconds(raw: string | undefined, extraParams?: Record<string, unknown>): number | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number.parseFloat(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  const extra = extraParams?.duration;
  if (typeof extra === "number" && Number.isFinite(extra) && extra > 0) {
    return Math.round(extra);
  }
  if (typeof extra === "string" && /^\d+(?:\.\d+)?$/u.test(extra.trim())) {
    const parsed = Number.parseFloat(extra.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return undefined;
}

function extractAliasCandidates(ref: DreaminaUploadedRef): string[] {
  const aliases = new Set<string>();
  if (ref.label && ref.label.trim().length > 0) {
    aliases.add(ref.label.trim().replace(/^@/u, ""));
  }
  const baseName = path.basename(ref.relativePath);
  const stem = baseName.replace(/\.[^.]+$/u, "").trim();
  if (stem.length > 0) {
    aliases.add(stem);
    const underscoreIdx = stem.indexOf("_");
    if (underscoreIdx > 0 && underscoreIdx < stem.length - 1) {
      const tail = stem.slice(underscoreIdx + 1).trim();
      if (tail.length >= 2) aliases.add(tail);
    }
  }
  return [...aliases].filter((name) => name.length > 0);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * 将 AVW 正文中的参考引用重写为即梦官方公开占位符 `{{node:<nodeId>}}`：
 * 1. 先剥离 AVW 扩展实体链接 `[@显示名](ref:实体编号)` → `@显示名`；
 * 2. 将 `{{Image N}}` / `{{Mixed N}}`（1 起算）替换为对应已上传节点的 `{{node:<nodeId>}}`；
 * 3. 将与已上传参考图标签或文件名匹配的 `@名称` 替换为 `{{node:<nodeId>}}`（长名优先，避免前缀误截）。
 */
export function rewritePromptReferencesForDreamina(
  prompt: string,
  uploadedRefs: readonly Pick<DreaminaUploadedRef, "index" | "relativePath" | "nodeId" | "resourceId" | "label">[],
): string {
  // 剥离 [@显示名](ref:实体编号) 外壳
  let rewritten = prompt.replace(/\[@([^\]]+)\]\(ref:[^)]+\)/gu, "@$1");
  if (uploadedRefs.length === 0) return rewritten;

  const placeholderFor = (ref: Pick<DreaminaUploadedRef, "nodeId" | "resourceId">): string =>
    ref.nodeId ? `{{node:${ref.nodeId}}}` : `{{res:${ref.resourceId}}}`;

  // 替换 {{Image N}} / {{Mixed N}}
  rewritten = rewritten.replace(/\{\{\s*(?:Image|Mixed)\s+(\d+)\s*\}\}/giu, (match, numText: string) => {
    const idx = Number.parseInt(numText, 10);
    const hit = uploadedRefs[idx - 1];
    return hit ? placeholderFor(hit) : match;
  });

  // 按别名长度倒序替换 @名称；单次联合正则替换，不再用 [\u4e00-\u9fa5] 负向前瞻误伤中文连写（如 `@阿岚三视图站在雨夜长街`）
  const aliasMap = new Map<string, string>();
  const aliasPairs: Array<{ alias: string; replacement: string }> = [];
  for (const ref of uploadedRefs) {
    const replacement = placeholderFor(ref);
    for (const alias of extractAliasCandidates(ref as DreaminaUploadedRef)) {
      if (!aliasMap.has(alias)) {
        aliasMap.set(alias, replacement);
        aliasPairs.push({ alias, replacement });
      }
    }
  }
  aliasPairs.sort((a, b) => b.alias.length - a.alias.length);
  if (aliasPairs.length === 0) return rewritten;

  const branchPatterns = aliasPairs.map(({ alias }) => {
    const escaped = escapeRegExp(alias);
    // 仅当别名以 ASCII 字母/数字/下划线结尾时防止前缀误命中（如 @cat 不匹配 @category），允许直接后接中文字符
    return /[A-Za-z0-9_]$/u.test(alias) ? `@${escaped}(?![A-Za-z0-9_])` : `@${escaped}`;
  });
  const combinedPattern = new RegExp(`(${branchPatterns.join("|")})`, "gu");
  return rewritten.replace(combinedPattern, (matched) => aliasMap.get(matched.slice(1)) ?? matched);
}

function inferExtensionFromBuffer(bytes: Buffer, fallbackExt: string): { extension: string; contentType: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { extension: ".png", contentType: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: ".jpg", contentType: "image/jpeg" };
  }
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { extension: ".webp", contentType: "image/webp" };
  }
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") {
      return { extension: ".gif", contentType: "image/gif" };
    }
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    return { extension: ".mp4", contentType: "video/mp4" };
  }
  if (fallbackExt === ".mp4") {
    return { extension: ".mp4", contentType: "video/mp4" };
  }
  return { extension: ".png", contentType: "image/png" };
}

function mapCliFailureToHttpError(
  result: DreaminaCliExecutionResult,
  stageLabel: string,
  options: { treatIncompleteAsUncertain?: boolean } = {},
): GenerationPlatformHttpError {
  const detail = result.diagnostics.map((d) => d.detail).filter(Boolean).join("；");
  const baseMessage = redactSecrets(
    result.errorMessage || detail || `即梦 ${stageLabel} 执行失败（exit=${result.exitCode ?? "null"}）。`,
  );
  if (result.exitKind === "auth-required") {
    return new GenerationPlatformHttpError({
      code: "generation-auth-expired",
      message: `即梦登录态已失效或尚未登录（exit 11），请先完成即梦授权登录：${baseMessage}`,
      httpStatus: 401,
    });
  }
  if (result.exitKind === "credit-confirmation-required") {
    const reason = (result.creditConfirmation?.reason ?? "").trim().toLowerCase();
    const ceiling = result.creditConfirmation?.minimumCreditCeiling;
    const creditUnit = result.creditConfirmation?.creditUnit ?? "积分";
    const ceilingLabel =
      typeof ceiling === "number" && Number.isFinite(ceiling) ? `（最新最低上限 ${ceiling} ${creditUnit}）` : "";
    const code =
      reason === "ceiling_too_low" || reason === "ceiling-too-low"
        ? "dreamina-credit-ceiling-exceeded"
        : "dreamina-credit-approval-required";
    const err = new GenerationPlatformHttpError({
      code,
      message: `即梦服务端要求积分确认或最新报价超出已批准上限（exit 10）${ceilingLabel}：${baseMessage}`,
      httpStatus: 402,
    });
    if (typeof ceiling === "number" && Number.isFinite(ceiling)) {
      Object.assign(err, { minimumCreditCeiling: ceiling, creditUnit });
    }
    return err;
  }
  if (result.exitKind === "policy-denied") {
    // 注意：使用 422 而非 403，避免被 generation.ts 误判为登录态失效（paused-for-auth）。
    return new GenerationPlatformHttpError({
      code: "dreamina-policy-denied",
      message: `即梦内容或权限策略拒绝（exit 13）：${baseMessage}`,
      httpStatus: 422,
    });
  }
  if (result.exitKind === "incomplete" || result.timedOut) {
    return new GenerationPlatformHttpError({
      code: "generation-submission-uncertain",
      message: `即梦操作尚未确认结果（exit 20），请核查原提交状态，切勿直接重下新单：${baseMessage}`,
      httpStatus: 504,
      uncertainSubmission: options.treatIncompleteAsUncertain === true,
    });
  }
  if (result.exitKind === "invalid-input") {
    return new GenerationPlatformHttpError({
      code: "dreamina-invalid-input",
      message: `即梦参数校验未通过（exit 2）：${baseMessage}`,
      httpStatus: 400,
    });
  }
  const submissionPhase = asRecord(result.envelope?.error?.localStorage)?.submissionPhase;
  const uncertain =
    options.treatIncompleteAsUncertain === true && submissionPhase !== "before_submit" && result.exitCode === 1;
  return new GenerationPlatformHttpError({
    code: typeof result.errorCode === "string" ? result.errorCode : "dreamina-cli-failed",
    message: baseMessage,
    httpStatus: uncertain ? 504 : 500,
    ...(uncertain ? { uncertainSubmission: true } : {}),
  });
}

function parseCanvasFromData(data: Record<string, unknown> | null): DreaminaCanvasSummary | null {
  if (!data) return null;
  const candidate =
    asRecord(data.project)
    ?? asRecord(data.canvas)
    ?? asRecord(asRecord(data.currentCanvas)?.canvas)
    ?? asRecord(data.currentCanvas)
    ?? data;
  const canvasId = pickString(candidate, ["projectId", "canvasId", "id"]);
  if (!canvasId) return null;
  const title = pickString(candidate, ["title", "name"]) ?? "即梦项目画布";
  const webUrl = pickString(candidate, ["webUrl", "url"]) ?? null;
  const updatedAt = pickString(candidate, ["updatedAt", "updated_at"]);
  return { canvasId, title, webUrl, ...(updatedAt === undefined ? {} : { updatedAt }) };
}

function parseQuoteFromData(
  result: DreaminaCliExecutionResult,
  fallback: { draftNodeId: string; canvasId: string; canvasWebUrl: string | null; mode: DreaminaGenerationMode; model: string },
): DreaminaQuoteResult {
  const data = asRecord(result.data);
  const items = Array.isArray(data?.items) ? data.items : [];
  const firstItem = asRecord(items[0]);
  const estimatedCredits =
    pickNumber(data, ["totalCredits", "estimatedCredits", "credits", "quoteCredits", "cost"])
    ?? pickNumber(firstItem, ["credits", "estimatedCredits", "cost"])
    ?? pickNumber(asRecord(result.creditConfirmation), ["estimatedCredits", "minimumCreditCeiling"])
    ?? 0;
  const minimumCreditCeiling =
    pickNumber(data, ["minimumCreditCeiling", "recommendedCreditCeiling", "creditCeiling", "ceiling"])
    ?? pickNumber(asRecord(result.creditConfirmation), ["minimumCreditCeiling"])
    ?? estimatedCredits;
  const creditUnit =
    pickString(data, ["creditUnit", "unit"])
    ?? pickString(asRecord(result.creditConfirmation), ["creditUnit"])
    ?? "积分";
  const requiresConfirmation =
    typeof data?.requiresConfirmation === "boolean"
      ? data.requiresConfirmation
      : typeof data?.confirmationRequired === "boolean"
        ? data.confirmationRequired
        : true;
  const warnings: string[] = [];
  for (const diag of result.diagnostics) {
    if (diag.detail) warnings.push(redactSecrets(diag.detail));
  }
  if (Array.isArray(data?.warnings)) {
    for (const w of data.warnings) {
      if (typeof w === "string" && w.trim().length > 0) warnings.push(redactSecrets(w.trim()));
    }
  }
  return {
    ok: true,
    estimatedCredits,
    minimumCreditCeiling,
    creditUnit,
    requiresConfirmation,
    draftNodeId: fallback.draftNodeId,
    canvasId: fallback.canvasId,
    canvasWebUrl: fallback.canvasWebUrl,
    mode: fallback.mode,
    model: fallback.model,
    warnings,
  };
}

function defaultModelSummaries(type: "image" | "video"): DreaminaModelSummary[] {
  if (type === "image") {
    return [
      {
        key: "seedream_5.5",
        name: "Seedream 5.5",
        modality: "image",
        modes: ["t2i", "i2i"],
        maxRefs: 6,
        ratios: ["16:9", "9:16", "1:1", "3:4", "4:3", "21:9"],
        resolutions: ["2K", "4K"],
        durations: [],
      },
      {
        key: "seedream_5.0_lite",
        name: "Seedream 5.0 Lite",
        modality: "image",
        modes: ["t2i", "i2i"],
        maxRefs: 4,
        ratios: ["16:9", "9:16", "1:1", "3:4", "4:3"],
        resolutions: ["2K"],
        durations: [],
      },
    ];
  }
  return [
    {
      key: "seedance_2.5",
      name: "Seedance 2.5",
      modality: "video",
      modes: ["t2v", "first_last_frame", "m2v"],
      maxRefs: 9,
      ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
      resolutions: ["720P", "1080P"],
      durations: [4, 5, 6, 8, 10, 12, 15],
    },
    {
      key: "seedance_1.0_fast",
      name: "Seedance 1.0 Fast",
      modality: "video",
      modes: ["t2v", "first_last_frame"],
      maxRefs: 2,
      ratios: ["16:9", "9:16", "1:1"],
      resolutions: ["720P"],
      durations: [5, 10],
    },
  ];
}

export interface QuotePayloadSha256Input {
  providerId: string;
  kind: "image" | "video";
  category: string;
  targetId: string;
  purpose: string;
  mode: string;
  model: string;
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  durationSeconds?: number | null;
  count?: number;
  references?: ReadonlyArray<{ path: string; sha256?: string }>;
  targetOutputDir?: string;
  includeReferenceSha256?: boolean;
  extraParams?: Record<string, unknown>;
}

const QUOTE_HASH_EXCLUDED_EXTRA_KEYS = new Set([
  "quoteId",
  "draftNodeId",
  "canvasId",
  "canvasWebUrl",
  "approvedCreditCeiling",
  "creditAuthorized",
  "requiresConfirmation",
  "targetOutputDir",
  "estimatedCredits",
  "submitId",
  "idempotencyKey",
  "__proto__",
  "constructor",
  "prototype",
]);

function canonicalizeQuoteExtraValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === undefined) return undefined;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = canonicalizeQuoteExtraValue(item, depth + 1);
      return normalized === undefined ? null : normalized;
    });
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      if (key.startsWith("__") || key === "constructor" || key === "prototype") continue;
      const normalized = canonicalizeQuoteExtraValue((value as Record<string, unknown>)[key], depth + 1);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  return undefined;
}

function canonicalizeQuoteExtraParams(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(params).sort();
  for (const key of keys) {
    if (key.startsWith("__") || QUOTE_HASH_EXCLUDED_EXTRA_KEYS.has(key)) continue;
    const normalized = canonicalizeQuoteExtraValue(params[key], 0);
    if (normalized !== undefined) out[key] = normalized;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 规范化并计算报价单与派发请求的一致性载荷摘要（覆盖全部核心计费与目标参数）。 */
export function computeDreaminaQuotePayloadSha256(input: QuotePayloadSha256Input): string {
  const normalizedDuration =
    typeof input.durationSeconds === "number" && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
      ? Math.round(input.durationSeconds)
      : null;
  const normalizedCount =
    typeof input.count === "number" && Number.isFinite(input.count) && input.count > 0
      ? Math.floor(input.count)
      : 1;
  const normalizedRefs = (input.references ?? []).map((ref) => {
    const normalizedPath = ref.path.trim().replaceAll("\\", "/");
    if (input.includeReferenceSha256) {
      return {
        path: normalizedPath,
        sha256: (ref.sha256 ?? "").trim().toLowerCase(),
      };
    }
    return { path: normalizedPath };
  });
  const normalizedExtra = canonicalizeQuoteExtraParams(input.extraParams);
  const canonical = {
    providerId: input.providerId.trim().toLowerCase(),
    kind: input.kind,
    category: input.category.trim(),
    targetId: input.targetId.trim(),
    purpose: input.purpose.trim(),
    mode: input.mode.trim().toLowerCase(),
    model: input.model.trim(),
    prompt: input.prompt.trim(),
    aspectRatio: input.aspectRatio?.trim() ?? "",
    resolution: input.resolution?.trim() ?? "",
    durationSeconds: normalizedDuration,
    count: normalizedCount,
    references: normalizedRefs,
    targetOutputDir: input.targetOutputDir?.trim().replaceAll("\\", "/").replace(/\/+$/u, "") ?? "",
    ...(normalizedExtra !== undefined ? { extraParams: normalizedExtra } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function normalizeProjectRootForQuote(projectRoot: string): string {
  const resolved = path.resolve(projectRoot.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function draftConsumeKeyOf(canvasId: string, draftNodeId: string): string {
  return `${canvasId.trim()}::${draftNodeId.trim()}`;
}

export function createDreaminaGenerationPlatform(
  options: DreaminaPlatformOptions = {},
): DreaminaGenerationPlatform {
  const runner =
    options.runner
    ?? createDreaminaCliRunner({
      getCliPath: options.getCliPath,
      getProfile: options.getProfile,
      env: options.env,
    });
  const maxReferenceBytes = options.maxReferenceBytes ?? DEFAULT_MAX_REFERENCE_BYTES;
  const maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const quoteTtlMs =
    typeof options.quoteTtlMs === "number" && Number.isFinite(options.quoteTtlMs) && options.quoteTtlMs > 0
      ? Math.floor(options.quoteTtlMs)
      : DREAMINA_QUOTE_TTL_MS;
  const now = options.now ?? (() => Date.now());

  const jobs = new Map<string, DreaminaTrackedJob>();
  const byIdempotencyKey = new Map<string, DreaminaTrackedJob>();
  const quotesById = new Map<string, DreaminaIssuedQuoteRecord>();
  const consumedDraftKeys = new Map<string, number>();
  const resolvedResourcesByTaskId = new Map<string, { canvasId: string; resourceIds: string[] }>();
  const inFlightRefUploads = new Map<
    string,
    {
      promise: Promise<{ resourceId: string; nodeId: string }>;
      activeWaiters: number;
      controller: AbortController;
    }
  >();
  const inFlightSubmits = new Map<
    string,
    {
      promise: Promise<GenerationJobSnapshot>;
      activeWaiters: number;
      controller: AbortController;
      dispatched: boolean;
    }
  >();

  let submitCalls = 0;
  let lookupCalls = 0;
  let pollCalls = 0;
  let downloadCalls = 0;
  let duplicateIdempotencyCount = 0;

  function pruneExpiredQuotes(): void {
    const currentMs = now();
    for (const [id, record] of quotesById) {
      if (currentMs > record.expiresAt) {
        quotesById.delete(id);
      }
    }
    if (quotesById.size > MAX_TRACKED_QUOTES) {
      const overflow = quotesById.size - MAX_TRACKED_QUOTES;
      let removed = 0;
      for (const id of quotesById.keys()) {
        quotesById.delete(id);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
    if (consumedDraftKeys.size > MAX_CONSUMED_DRAFTS) {
      const retentionMs = Math.max(quoteTtlMs * 4, 60 * 60 * 1000);
      for (const [key, consumedAt] of consumedDraftKeys) {
        if (currentMs - consumedAt > retentionMs) {
          consumedDraftKeys.delete(key);
        }
      }
    }
  }

  function computeInputPayloadSha256(input: {
    category: GenerationSubmitInput["category"];
    objectId: string;
    purpose: string;
    prompt: string;
    modeType?: string;
    model?: string;
    aspect?: string;
    resolution?: string;
    duration?: string;
    count?: number;
    references?: readonly GenerationReferenceInput[];
    targetOutputDir?: string;
    extraParams?: Record<string, unknown>;
  }): string {
    const refs = input.references ?? [];
    const mediaType: "image" | "video" = input.category === "video" ? "video" : "image";
    const mode = resolveDreaminaMode({
      category: input.category,
      modeType: input.modeType,
      refCount: refs.length,
    });
    const model = resolveDreaminaModel(input.category, input.model, input.extraParams);
    const durationSeconds = mediaType === "video" ? (parseDurationSeconds(input.duration, input.extraParams) ?? null) : null;
    const aspectRatio =
      input.aspect?.trim()
      || (typeof input.extraParams?.ratio === "string" ? input.extraParams.ratio.trim() : "");
    const resolution =
      input.resolution?.trim()
      || (typeof input.extraParams?.resolution === "string" ? input.extraParams.resolution.trim() : "");
    const targetOutputDir =
      input.targetOutputDir?.trim()
      || (typeof input.extraParams?.targetOutputDir === "string" ? input.extraParams.targetOutputDir.trim() : "");
    const resolvedCount =
      typeof input.count === "number" && Number.isFinite(input.count) && input.count >= 1
        ? Math.floor(input.count)
        : typeof input.extraParams?.count === "number"
            && Number.isFinite(input.extraParams.count)
            && input.extraParams.count >= 1
          ? Math.floor(input.extraParams.count)
          : 1;
    return computeDreaminaQuotePayloadSha256({
      providerId: DREAMINA_PLATFORM_ID,
      kind: mediaType,
      category: input.category,
      targetId: input.objectId,
      purpose: input.purpose,
      mode,
      model,
      prompt: input.prompt,
      aspectRatio,
      resolution,
      durationSeconds,
      count: resolvedCount,
      references: refs,
      targetOutputDir,
      includeReferenceSha256: false,
    });
  }

  function computeSafeReferenceSha256Sync(projectRoot: string, refPath: string): string | null {
    try {
      const safe = assertSafeProjectMediaReferenceSync(projectRoot, refPath, {
        maxBytes: maxReferenceBytes,
      });
      const bytes = readFileSync(safe.absPath);
      if (bytes.length === 0 || bytes.length > maxReferenceBytes) return null;
      return createHash("sha256").update(bytes).digest("hex");
    } catch {
      return null;
    }
  }

  function validateQuoteAgainstInput(
    input: DreaminaQuoteConsumeInput,
    targetStage: "dispatched" | "submitted",
  ): DreaminaQuoteConsumeResult {
    const quoteId = typeof input.quoteId === "string" ? input.quoteId.trim() : "";
    const reqDraftNodeId = typeof input.draftNodeId === "string" ? input.draftNodeId.trim() : "";
    const reqCanvasId = typeof input.canvasId === "string" ? input.canvasId.trim() : "";
    if (!quoteId) {
      pruneExpiredQuotes();
      if (reqCanvasId && reqDraftNodeId && consumedDraftKeys.has(draftConsumeKeyOf(reqCanvasId, reqDraftNodeId))) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该草稿节点已被消费执行，禁止重复派发扣费；请重新获取报价。",
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "即梦派发缺少服务端签发的有效报价凭证（quoteId），请先重新获取报价后再确认派发。",
      };
    }

    const record = quotesById.get(quoteId);
    const currentMs = now();
    if (!record) {
      pruneExpiredQuotes();
      if (reqCanvasId && reqDraftNodeId && consumedDraftKeys.has(draftConsumeKeyOf(reqCanvasId, reqDraftNodeId))) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该报价单或草稿节点已被消费，禁止重复提交扣费；请重新报价。",
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "即梦报价凭证（quoteId）不存在或已失效，请重新获取报价。",
      };
    }

    if (currentMs > record.expiresAt) {
      quotesById.delete(quoteId);
      pruneExpiredQuotes();
      return {
        ok: false,
        httpStatus: 409,
        code: "dreamina-quote-expired",
        message: "即梦报价凭证已超过有效期，请重新获取最新报价后再派发。",
      };
    }
    pruneExpiredQuotes();

    const draftKey = draftConsumeKeyOf(record.canvasId, record.draftNodeId);
    if (targetStage === "dispatched") {
      if (record.consumed || record.state !== "quoted" || consumedDraftKeys.has(draftKey)) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该即梦报价凭证或草稿节点已被消费，禁止并发或重放二次扣费；请重新报价。",
        };
      }
    } else {
      if (record.state === "submitted") {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该即梦报价凭证或草稿节点已提交运行，禁止重放二次扣费；请重新报价。",
        };
      }
      if (record.state === "quoted" && consumedDraftKeys.has(draftKey)) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该草稿节点已被其他请求消费，禁止重复提交扣费；请重新报价。",
        };
      }
    }

    const normalizedRoot = input.projectRoot.trim() ? normalizeProjectRootForQuote(input.projectRoot) : "";
    if (!normalizedRoot || normalizedRoot !== record.projectRoot) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "即梦报价凭证与当前创作项目目录不匹配，已拦截派发。",
      };
    }

    if (reqDraftNodeId.length > 0 && reqDraftNodeId !== record.draftNodeId) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "草稿节点（draftNodeId）与服务端报价单不一致，已拦截派发。",
      };
    }

    if (reqCanvasId.length > 0 && reqCanvasId !== record.canvasId) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "目标画布（canvasId）与服务端报价单不一致，已拦截派发。",
      };
    }

    const currentPayloadSha = computeInputPayloadSha256(input);
    if (currentPayloadSha !== record.payloadSha256) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "派发参数与服务端报价单不一致（提示词、模型、模式、规格、时长或参考图已被修改），请重新获取报价。",
      };
    }

    if (record.mode !== "t2v" && record.mode !== "t2i") {
      const refs = input.references ?? [];
      if (refs.length !== record.referenceSha256s.length) {
        return {
          ok: false,
          httpStatus: 400,
          code: "dreamina-quote-invalid",
          message: "参考图数量与服务端报价单不一致，请重新获取报价。",
        };
      }
      for (let i = 0; i < refs.length; i += 1) {
        const recordedSha = record.referenceSha256s[i];
        const providedSha = refs[i]?.sha256?.trim().toLowerCase();
        if (providedSha && recordedSha && providedSha !== recordedSha) {
          return {
            ok: false,
            httpStatus: 400,
            code: "dreamina-quote-invalid",
            message: "参考图文件内容指纹与报价时不一致，请重新获取报价。",
          };
        }
        if (recordedSha) {
          const diskSha = computeSafeReferenceSha256Sync(input.projectRoot, refs[i]!.path);
          if (diskSha === null || diskSha !== recordedSha) {
            return {
              ok: false,
              httpStatus: 400,
              code: "dreamina-quote-invalid",
              message: "参考图磁盘文件在报价后已变动或缺失，请重新获取报价。",
            };
          }
        }
      }
    }

    const rawCeiling = input.approvedCreditCeiling;
    if (typeof rawCeiling !== "number" || !Number.isFinite(rawCeiling) || rawCeiling < 0) {
      return {
        ok: false,
        httpStatus: 402,
        code: "dreamina-credit-approval-required",
        message: "即梦生成必须提供合法的非负积分上限（approvedCreditCeiling）。",
      };
    }
    const approvedCeiling = Math.floor(rawCeiling);
    const requiredFloor = Math.max(record.minimumCreditCeiling, record.estimatedCredits);
    if ((record.requiresConfirmation || requiredFloor > 0) && approvedCeiling < requiredFloor) {
      return {
        ok: false,
        httpStatus: 402,
        code: "dreamina-credit-ceiling-exceeded",
        message: `已批准积分上限（${approvedCeiling}）低于服务端报价单最低要求（${requiredFloor} ${record.creditUnit}），请重新确认报价。`,
      };
    }
    if (record.requiresConfirmation && approvedCeiling <= 0) {
      return {
        ok: false,
        httpStatus: 402,
        code: "dreamina-credit-approval-required",
        message: "即梦服务端要求对此节点进行积分确认，已批准上限为 0 时不允许跳过确认直接运行。",
      };
    }

    // 同步原子消费：在任何异步 await 之前立即锁死，彻底杜绝并发双击或重放二次扣费。
    record.consumed = true;
    record.state = targetStage;
    consumedDraftKeys.set(draftKey, currentMs);
    return { ok: true, record };
  }

  function buildSnapshotFromOperationStatus(
    data: Record<string, unknown> | null,
    platformTaskId: string,
    canvasId: string,
    base: {
      tracked?: DreaminaTrackedJob;
      idempotencyKey?: string;
      nodeId?: string;
    } = {},
  ): { snapshot: GenerationJobSnapshot; resourceIds: string[] } {
    const rawState = (pickString(data, ["state", "status", "generationState"]) ?? "").toLowerCase();
    const rawResources = Array.isArray(data?.resources) ? data.resources : [];
    const resources = rawResources.map((r) => asRecord(r)).filter((r): r is Record<string, unknown> => r !== null);

    const succeededResources = resources.filter((r) => {
      const rs = (pickString(r, ["state", "status"]) ?? "").toLowerCase();
      return rs === "succeeded" || rs === "completed" || rs === "ready" || rs === "success";
    });
    const failedResource = resources.find((r) => {
      const rs = (pickString(r, ["state", "status"]) ?? "").toLowerCase();
      return rs === "failed" || rs === "rejected" || rs === "error";
    });

    const collectedResourceIds: string[] = [];
    for (const r of succeededResources) {
      const rid = pickString(r, ["resourceId", "id"]);
      if (rid && !collectedResourceIds.includes(rid)) {
        collectedResourceIds.push(rid);
      }
    }
    if (
      collectedResourceIds.length === 0
      && (rawState === "succeeded" || rawState === "completed" || rawState === "done" || rawState === "success")
    ) {
      for (const r of resources) {
        const rid = pickString(r, ["resourceId", "id"]);
        if (rid && !collectedResourceIds.includes(rid)) {
          collectedResourceIds.push(rid);
        }
      }
      const topId = pickString(data, ["resourceId"]);
      if (topId && !collectedResourceIds.includes(topId)) {
        collectedResourceIds.push(topId);
      }
    }
    const resourceId = collectedResourceIds[0];

    const topLevelActualCredits = pickNumber(data, ["actualCredits", "creditsAmount", "credits"]);
    const perResourceCredits = succeededResources
      .map((r) => pickNumber(r, ["actualCredits", "creditsAmount", "credits"]))
      .filter((n): n is number => n !== undefined);
    const actualCredits =
      topLevelActualCredits
      ?? (perResourceCredits.length > 0 ? perResourceCredits.reduce((acc, v) => acc + v, 0) : undefined);

    let status: GenerationJobStatus = "generating";
    let message: string | undefined;

    if (rawState === "pending" || rawState === "queued") {
      status = "queued";
    } else if (rawState === "running" || rawState === "processing" || rawState === "in_progress" || rawState === "accepted") {
      status = "generating";
    } else if (rawState === "succeeded" || rawState === "completed" || rawState === "done" || rawState === "success") {
      if (resourceId) {
        status = "completed";
      } else if (failedResource) {
        status = "failed";
        message = pickString(failedResource, ["message", "errorMessage", "errorCode"]) ?? "即梦产物生成失败。";
      } else {
        // 依据 completion-and-validation.md：资源集合为空不得视为已完成。
        status = "unknown";
        message = "即梦返回终态但未提供可用 resourceId，请稍后重查或前往即梦画布核对。";
      }
    } else if (rawState === "failed" || rawState === "rejected" || rawState === "cancelled" || rawState === "error") {
      const errText =
        pickString(failedResource ?? null, ["message", "errorMessage"])
        ?? pickString(data, ["message", "errorMessage"])
        ?? "";
      status = /credit|balance|quota|payment|积分|余额/iu.test(errText) ? "payment-failed" : "failed";
      message = errText || "即梦生成任务失败。";
    } else if (rawState === "awaiting_confirmation") {
      status = "payment-failed";
      message = "该即梦节点尚未完成积分确认，任务未提交执行。";
    } else if (rawState === "unknown" || rawState === "absent") {
      status = "unknown";
      message = "即梦远端提交状态未知或记录已过期，请前往画布核对后再决定是否重试。";
    }

    const cdnUrl = status === "completed" && resourceId
      ? formatDreaminaResourceUri(canvasId, resourceId)
      : base.tracked?.snapshot.cdnUrl;

    const resolvedIdempotencyKey = base.idempotencyKey ?? base.tracked?.snapshot.idempotencyKey;
    const resolvedNodeId = base.nodeId ?? base.tracked?.snapshot.nodeId;
    const submittedAt =
      base.tracked?.snapshot.submittedAt
      ?? pickString(data, ["submittedAt", "createdAt"])
      ?? new Date(now()).toISOString();

    return {
      resourceIds: collectedResourceIds,
      snapshot: {
        ...(base.tracked?.snapshot ?? {
          platformTaskId,
          platform: DREAMINA_PLATFORM_ID,
          submittedAt,
          canvasId,
        }),
        status,
        ...(resolvedIdempotencyKey ? { idempotencyKey: resolvedIdempotencyKey } : {}),
        ...(resolvedNodeId ? { nodeId: resolvedNodeId } : {}),
        ...(resourceId ? { resourceId } : {}),
        ...(cdnUrl ? { cdnUrl } : {}),
        ...(actualCredits !== undefined ? { actualCredits } : {}),
        ...(message !== undefined ? { message: redactSecrets(message) } : {}),
      },
    };
  }

  function mapSafeMediaErrorToDreaminaHttpError(error: SafeMediaRefError): GenerationPlatformHttpError {
    switch (error.code) {
      case "media-ref-path-invalid":
      case "media-ref-hidden-segment":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-path-invalid",
          message: error.message,
          httpStatus: 400,
        });
      case "media-ref-missing":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-missing",
          message: error.message,
          httpStatus: 400,
        });
      case "media-ref-escape":
      case "media-ref-symlink-blocked":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-escape",
          message: error.message,
          httpStatus: 403,
        });
      case "media-ref-not-file":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-not-file",
          message: error.message,
          httpStatus: 400,
        });
      case "media-ref-size-invalid":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-size-invalid",
          message: error.message,
          httpStatus: 400,
        });
      case "media-ref-extension-invalid":
      case "media-ref-magic-invalid":
        return new GenerationPlatformHttpError({
          code: "dreamina-reference-format-invalid",
          message: error.message,
          httpStatus: 400,
        });
    }
  }

  async function resolveSafeReferenceFile(
    projectRoot: string,
    reference: GenerationReferenceInput,
  ): Promise<{ realPath: string; relativePath: string; bytes: Buffer; sha256: string; mediaType: "image" | "video" }> {
    let safeRef: { absPath: string; relPath: string; size: number };
    try {
      safeRef = await assertSafeProjectMediaReference(projectRoot, reference.path, {
        maxBytes: maxReferenceBytes,
      });
    } catch (error: unknown) {
      if (error instanceof SafeMediaRefError) {
        throw mapSafeMediaErrorToDreaminaHttpError(error);
      }
      throw error;
    }
    const bytes = await readFile(safeRef.absPath);
    if (bytes.length === 0 || bytes.length > maxReferenceBytes) {
      throw new GenerationPlatformHttpError({
        code: "dreamina-reference-size-invalid",
        message: `参考图文件为空或超出大小上限（${Math.round(maxReferenceBytes / (1024 * 1024))} MiB）：${safeRef.relPath}`,
        httpStatus: 400,
      });
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (reference.sha256 && reference.sha256.trim().toLowerCase() !== sha256) {
      throw new GenerationPlatformHttpError({
        code: "dreamina-reference-hash-mismatch",
        message: `参考图文件内容指纹与预期不一致，请刷新后重新报价：${safeRef.relPath}`,
        httpStatus: 400,
      });
    }
    const ext = path.extname(safeRef.absPath).toLowerCase();
    const mediaType: "image" | "video" = ext === ".mp4" || ext === ".mov" || ext === ".webm" ? "video" : "image";
    return { realPath: safeRef.absPath, relativePath: safeRef.relPath, bytes, sha256, mediaType };
  }

  async function ensureProjectCanvas(
    projectRoot: string,
    opts: { preferredCanvasId?: string; preferredTitle?: string; signal?: AbortSignal } = {},
  ): Promise<DreaminaCanvasBinding> {
    const bindingsResult = await readDreaminaBindingsReadOnly(projectRoot);
    if (!bindingsResult.ok && bindingsResult.corrupt) {
      const err = new CorruptDreaminaBindingsError(dreaminaBindingsPath(projectRoot), "", bindingsResult.error);
      err.message = `即梦绑定文件已损坏（只读检查未自动写入备份）：${bindingsResult.error}`;
      throw err;
    }
    const existing = bindingsResult.bindings ?? { schemaVersion: 1 as const, canvas: null, references: {} };
    if (opts.preferredCanvasId && opts.preferredCanvasId.trim().length > 0) {
      const targetId = opts.preferredCanvasId.trim();
      if (existing.canvas && existing.canvas.canvasId === targetId) {
        return existing.canvas;
      }
      if (existing.canvas && existing.canvas.canvasId !== targetId) {
        throw new GenerationPlatformHttpError({
          code: "dreamina-canvas-mismatch",
          message: "请求的画布与当前项目已绑定的即梦画布不一致，报价阶段禁止自动切换绑定并清空参考图缓存；请先显式绑定目标画布。",
          httpStatus: 409,
        });
      }
      const ts = new Date(now()).toISOString();
      return {
        canvasId: targetId,
        title: opts.preferredTitle?.trim() || path.basename(projectRoot) || "AVW 项目画布",
        webUrl: null,
        boundAt: ts,
        updatedAt: ts,
      };
    }
    if (existing.canvas?.canvasId) {
      return existing.canvas;
    }
    const title = opts.preferredTitle?.trim() || path.basename(path.resolve(projectRoot)) || "AVW 项目画布";
    const created = await runner.canvasCreate({ title, signal: opts.signal });
    if (!created.ok) {
      throw mapCliFailureToHttpError(created, "创建画布");
    }
    const summary = parseCanvasFromData(created.data);
    if (!summary) {
      throw new GenerationPlatformHttpError({
        code: "dreamina-canvas-create-invalid",
        message: "即梦创建画布未返回有效 canvasId（projectId）。",
        httpStatus: 500,
      });
    }
    const saved = await bindDreaminaCanvas(projectRoot, {
      canvasId: summary.canvasId,
      title: summary.title || title,
      webUrl: summary.webUrl,
    });
    return saved.canvas!;
  }

  function stagedUploadKey(canvasId: string, sha256: string): string {
    return `${canvasId.trim()}:${sha256.trim().toLowerCase()}`;
  }

  async function backupCorruptStagedUploads(projectRoot: string, filePath: string, rawText: string): Promise<string> {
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

  async function readStagedUploadsStore(projectRoot: string): Promise<DreaminaStagedUploadsStore> {
    const resolvedRoot = path.resolve(projectRoot);
    const filePath = resolveAvwSafePath(resolvedRoot, DREAMINA_STAGED_UPLOADS_FILE_NAME);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { schemaVersion: 1, entries: {} };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error: unknown) {
      const backupPath = await backupCorruptStagedUploads(resolvedRoot, filePath, raw);
      throw new Error(`即梦暂存上传索引已损坏，已备份至 ${path.basename(backupPath)}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (
      typeof parsed !== "object"
      || parsed === null
      || Array.isArray(parsed)
      || (parsed as Record<string, unknown>).schemaVersion !== 1
    ) {
      const backupPath = await backupCorruptStagedUploads(resolvedRoot, filePath, raw);
      throw new Error(`即梦暂存上传索引结构不合法，已备份至 ${path.basename(backupPath)}。`);
    }
    const rec = parsed as Record<string, unknown>;
    const rawEntries = asRecord(rec.entries);
    if (!rawEntries || Array.isArray(rec.entries)) {
      const backupPath = await backupCorruptStagedUploads(resolvedRoot, filePath, raw);
      throw new Error(`即梦暂存上传索引缺失 entries 对象，已备份至 ${path.basename(backupPath)}。`);
    }
    const entries: Record<string, DreaminaStagedUploadEntry> = {};
    for (const [key, val] of Object.entries(rawEntries)) {
      const entryRec = asRecord(val);
      if (!entryRec) continue;
      const canvasId = pickString(entryRec, ["canvasId"]);
      const sha256 = pickString(entryRec, ["sha256"]);
      const resourceId = pickString(entryRec, ["resourceId"]);
      const mediaType = entryRec.mediaType === "video" ? "video" : "image";
      const relativePath = pickString(entryRec, ["relativePath"]) ?? "";
      const uploadedAt = pickString(entryRec, ["uploadedAt"]) ?? "";
      if (canvasId && sha256 && resourceId) {
        entries[key] = { canvasId, sha256, resourceId, mediaType, relativePath, uploadedAt };
      }
    }
    return { schemaVersion: 1, entries };
  }

  async function upsertStagedUpload(projectRoot: string, entry: DreaminaStagedUploadEntry): Promise<void> {
    const resolvedRoot = path.resolve(projectRoot);
    const filePath = resolveAvwSafePath(resolvedRoot, DREAMINA_STAGED_UPLOADS_FILE_NAME);
    await withProjectWriteLock(resolvedRoot, async () => {
      const store = await readStagedUploadsStore(resolvedRoot);
      store.entries[stagedUploadKey(entry.canvasId, entry.sha256)] = entry;
      await atomicWriteFile(filePath, `${JSON.stringify(store, null, 2)}\n`, { allowedRoot: resolvedRoot });
    });
  }

  async function removeStagedUpload(projectRoot: string, canvasId: string, sha256: string): Promise<void> {
    const resolvedRoot = path.resolve(projectRoot);
    const filePath = resolveAvwSafePath(resolvedRoot, DREAMINA_STAGED_UPLOADS_FILE_NAME);
    await withProjectWriteLock(resolvedRoot, async () => {
      const store = await readStagedUploadsStore(resolvedRoot);
      const key = stagedUploadKey(canvasId, sha256);
      if (!(key in store.entries)) return;
      delete store.entries[key];
      await atomicWriteFile(filePath, `${JSON.stringify(store, null, 2)}\n`, { allowedRoot: resolvedRoot });
    });
  }

  async function ensureUploadedReferenceOnCanvas(
    projectRoot: string,
    canvasId: string,
    safeFile: {
      relativePath: string;
      realPath: string;
      sha256: string;
      mediaType: "image" | "video";
    },
    title: string,
    signal?: AbortSignal,
  ): Promise<{ resourceId: string; nodeId: string; fromCache: boolean }> {
    if (signal?.aborted) {
      throw new TaskCancelledError();
    }
    const cached = await getCachedDreaminaReference(projectRoot, canvasId, safeFile.sha256);
    if (cached) {
      return { resourceId: cached.resourceId, nodeId: cached.nodeId, fromCache: true };
    }
    if (signal?.aborted) {
      throw new TaskCancelledError();
    }

    const flightKey = `${normalizeProjectRootForQuote(projectRoot)}::${canvasId}::${safeFile.sha256}`;
    let flight = inFlightRefUploads.get(flightKey);
    if (flight?.controller.signal.aborted) {
      inFlightRefUploads.delete(flightKey);
      flight = undefined;
    }
    const joinedExisting = flight !== undefined;

    if (!flight) {
      const controller = new AbortController();
      const execute = async (): Promise<{ resourceId: string; nodeId: string }> => {
        const rechecked = await getCachedDreaminaReference(projectRoot, canvasId, safeFile.sha256);
        if (rechecked) {
          return { resourceId: rechecked.resourceId, nodeId: rechecked.nodeId };
        }

        const stagedStore = await readStagedUploadsStore(projectRoot);
        const staged = stagedStore.entries[stagedUploadKey(canvasId, safeFile.sha256)];
        let resourceId: string | undefined = staged?.resourceId;

        if (!resourceId) {
          const uploadRes = await runner.resourceUpload({
            filePath: safeFile.realPath,
            projectId: canvasId,
            importKind: "local_upload",
            signal: controller.signal,
          });
          if (!uploadRes.ok) {
            throw mapCliFailureToHttpError(uploadRes, "上传参考素材");
          }
          const uploadData = asRecord(uploadRes.data);
          resourceId =
            pickString(uploadData, ["resourceId"])
            ?? pickString(asRecord(uploadData?.resource), ["resourceId"]);
          if (!resourceId) {
            throw new GenerationPlatformHttpError({
              code: "dreamina-upload-invalid",
              message: "即梦上传参考素材未返回有效 resourceId。",
              httpStatus: 500,
            });
          }
          // 暂存已成功上传的 resourceId：若后续 nodeCreateImport 失败，重试时直接复用 resourceId 而不再重复上传。
          await upsertStagedUpload(projectRoot, {
            canvasId,
            sha256: safeFile.sha256,
            resourceId,
            mediaType: safeFile.mediaType,
            relativePath: safeFile.relativePath,
            uploadedAt: new Date(now()).toISOString(),
          });
        }

        const importNodeRes = await runner.nodeCreateImport({
          mediaType: safeFile.mediaType,
          projectId: canvasId,
          resourceId,
          importKind: "local_upload",
          title,
          signal: controller.signal,
        });
        if (!importNodeRes.ok) {
          throw mapCliFailureToHttpError(importNodeRes, "导入参考图节点");
        }
        const importData = asRecord(importNodeRes.data);
        const nodeId =
          pickString(asRecord(importData?.node), ["nodeId", "id"])
          ?? pickString(importData, ["nodeId", "id"])
          ?? "";

        if (nodeId) {
          await upsertDreaminaReference(projectRoot, {
            sha256: safeFile.sha256,
            canvasId,
            resourceId,
            nodeId,
            mediaType: safeFile.mediaType,
            relativePath: safeFile.relativePath,
          });
          await removeStagedUpload(projectRoot, canvasId, safeFile.sha256).catch(() => undefined);
        }

        return { resourceId, nodeId };
      };

      const promise = execute().finally(() => {
        if (inFlightRefUploads.get(flightKey) === flight) {
          inFlightRefUploads.delete(flightKey);
        }
      });
      promise.catch(() => undefined);
      flight = { promise, activeWaiters: 0, controller };
      inFlightRefUploads.set(flightKey, flight);
    }

    flight.activeWaiters += 1;
    let decremented = false;
    const releaseWaiter = (aborted: boolean) => {
      if (decremented) return;
      decremented = true;
      flight!.activeWaiters = Math.max(0, flight!.activeWaiters - 1);
      if (aborted && flight!.activeWaiters === 0) {
        if (inFlightRefUploads.get(flightKey) === flight) {
          inFlightRefUploads.delete(flightKey);
        }
        flight!.controller.abort();
      }
    };

    try {
      if (!signal) {
        const res = await flight.promise;
        return { ...res, fromCache: joinedExisting };
      }
      if (signal.aborted) {
        releaseWaiter(true);
        throw new TaskCancelledError();
      }
      const res = await new Promise<{ resourceId: string; nodeId: string }>((resolve, reject) => {
        const onAbort = () => {
          releaseWaiter(true);
          reject(new TaskCancelledError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        flight!.promise.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
      return { ...res, fromCache: joinedExisting };
    } finally {
      releaseWaiter(false);
    }
  }

  async function prepareReferencesForCanvas(
    projectRoot: string,
    canvasId: string,
    references: readonly GenerationReferenceInput[],
    signal?: AbortSignal,
  ): Promise<DreaminaUploadedRef[]> {
    const uploaded: DreaminaUploadedRef[] = [];
    for (let i = 0; i < references.length; i += 1) {
      if (signal?.aborted) throw new TaskCancelledError();
      const ref = references[i]!;
      const safeFile = await resolveSafeReferenceFile(projectRoot, ref);
      const ensured = await ensureUploadedReferenceOnCanvas(
        projectRoot,
        canvasId,
        safeFile,
        ref.label?.trim() || path.basename(safeFile.relativePath),
        signal,
      );

      uploaded.push({
        index: i + 1,
        relativePath: safeFile.relativePath,
        sha256: safeFile.sha256,
        resourceId: ensured.resourceId,
        nodeId: ensured.nodeId,
        refToken: ensured.nodeId ? `node:${ensured.nodeId}` : `res:${ensured.resourceId}`,
        ...(ref.label === undefined ? {} : { label: ref.label }),
        fromCache: ensured.fromCache,
      });
    }
    return uploaded;
  }

  async function downloadResourceToBuffer(
    canvasId: string,
    resourceId: string,
    fallbackExt: ".png" | ".mp4",
    fileNameStem: string,
    signal?: AbortSignal,
  ): Promise<GenerationPlatformArtifact> {
    downloadCalls += 1;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "avw-dreamina-dl-"));
    const tempFile = path.join(tempDir, `artifact${fallbackExt}`);
    try {
      const res = await runner.resourceDownload({
        resourceId,
        projectId: canvasId,
        outputPath: tempFile,
        signal,
      });
      if (!res.ok) {
        throw mapCliFailureToHttpError(res, "下载产物");
      }
      const resolvedTempDir = await realpath(tempDir);
      const data = asRecord(res.data);
      const reportedPath = pickString(data, ["outputPath", "path"]);
      const candidatePath = reportedPath
        ? (path.isAbsolute(reportedPath) ? reportedPath : path.resolve(tempDir, reportedPath))
        : tempFile;
      const candidateLstat = await lstat(candidatePath);
      if (candidateLstat.isSymbolicLink() || !candidateLstat.isFile()) {
        throw new Error("即梦下载的产物路径不是安全的普通文件（拒绝符号链接或非常规文件）。");
      }
      const resolvedCandidate = await realpath(candidatePath);
      const normCompare = (value: string): string =>
        process.platform === "win32" ? value.toLowerCase() : value;
      const rel = path.relative(normCompare(resolvedTempDir), normCompare(resolvedCandidate));
      if (
        rel.length === 0
        || rel === "."
        || rel === ".."
        || rel.startsWith(`..${path.sep}`)
        || path.isAbsolute(rel)
      ) {
        throw new Error("即梦下载的产物路径越出安全临时目录，已拒绝读取。");
      }
      const readTarget = resolvedCandidate;
      const targetStat = await stat(readTarget);
      if (targetStat.size === 0) {
        throw new Error("即梦下载的产物文件为空（0 字节）。");
      }
      if (targetStat.size > maxDownloadBytes) {
        throw new Error(`即梦下载的产物超出最大体积限制（${Math.round(maxDownloadBytes / (1024 * 1024))} MiB）。`);
      }
      const bytes = await readFile(readTarget);
      if (bytes.length === 0) {
        throw new Error("即梦下载的产物文件为空（0 字节）。");
      }
      if (bytes.length > maxDownloadBytes) {
        throw new Error(`即梦下载的产物超出最大体积限制（${Math.round(maxDownloadBytes / (1024 * 1024))} MiB）。`);
      }
      const detected = inferExtensionFromBuffer(bytes, fallbackExt);
      return {
        fileNameStem,
        extension: detected.extension,
        content: bytes,
        contentType: detected.contentType,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function quoteGeneration(
    input: GenerationSubmitInput,
    signal?: AbortSignal,
  ): Promise<DreaminaQuoteResult> {
    const projectRoot = input.projectRoot?.trim();
    if (!projectRoot) {
      return {
        ok: false,
        estimatedCredits: 0,
        minimumCreditCeiling: 0,
        creditUnit: "积分",
        requiresConfirmation: true,
        draftNodeId: "",
        canvasId: "",
        canvasWebUrl: null,
        mode: resolveDreaminaMode({
          category: input.category,
          modeType: input.modeType,
          refCount: input.references?.length ?? 0,
        }),
        model: resolveDreaminaModel(input.category, input.model, input.extraParams),
        warnings: [],
        code: "dreamina-project-required",
        message: "请先打开一个创作项目后再进行即梦报价。",
      };
    }

    const refs = input.references ?? [];
    const mode = resolveDreaminaMode({
      category: input.category,
      modeType: input.modeType,
      refCount: refs.length,
    });
    const model = resolveDreaminaModel(input.category, input.model, input.extraParams);
    const mediaType: "image" | "video" = input.category === "video" ? "video" : "image";

    try {
      const canvas = await ensureProjectCanvas(projectRoot, {
        preferredCanvasId:
          input.canvasId
          ?? (typeof input.extraParams?.canvasId === "string" ? input.extraParams.canvasId : undefined),
        signal,
      });

      const uploadedRefs =
        mode === "t2v" || mode === "t2i" || refs.length === 0
          ? []
          : await prepareReferencesForCanvas(projectRoot, canvas.canvasId, refs, signal);

      const finalPrompt = rewritePromptReferencesForDreamina(input.prompt, uploadedRefs);
      const duration = mediaType === "video" ? parseDurationSeconds(input.duration, input.extraParams) : undefined;
      const ratio = input.aspect?.trim() || (typeof input.extraParams?.ratio === "string" ? input.extraParams.ratio.trim() : undefined);
      const resolution =
        input.resolution?.trim()
        || (typeof input.extraParams?.resolution === "string" ? input.extraParams.resolution.trim() : undefined);

      const draftRes = await runner.nodeCreateDraft({
        mediaType,
        projectId: canvas.canvasId,
        mode,
        model,
        ...(ratio ? { ratio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(duration !== undefined ? { duration } : {}),
        count: input.count ?? 1,
        prompt: finalPrompt,
        title: input.title?.trim() || `${input.objectId}·${input.purpose}`,
        refs: uploadedRefs.map((r) => r.refToken),
        signal,
      });
      if (!draftRes.ok) {
        const err = mapCliFailureToHttpError(draftRes, "保存生成草稿");
        return {
          ok: false,
          estimatedCredits: 0,
          minimumCreditCeiling: 0,
          creditUnit: "积分",
          requiresConfirmation: true,
          draftNodeId: "",
          canvasId: canvas.canvasId,
          canvasWebUrl: canvas.webUrl,
          mode,
          model,
          warnings: draftRes.diagnostics.map((d) => d.detail),
          code: err.code,
          message: err.message,
        };
      }

      const draftData = asRecord(draftRes.data);
      const draftNodeId =
        pickString(asRecord(draftData?.node), ["nodeId", "id"])
        ?? pickString(draftData, ["nodeId", "id"]);
      if (!draftNodeId) {
        return {
          ok: false,
          estimatedCredits: 0,
          minimumCreditCeiling: 0,
          creditUnit: "积分",
          requiresConfirmation: true,
          draftNodeId: "",
          canvasId: canvas.canvasId,
          canvasWebUrl: canvas.webUrl,
          mode,
          model,
          warnings: [],
          code: "dreamina-draft-missing-id",
          message: "即梦保存草稿成功但未返回 nodeId，无法继续报价。",
        };
      }

      const quoteRes = await runner.nodeQuote({
        projectId: canvas.canvasId,
        nodeId: draftNodeId,
        signal,
      });
      if (!quoteRes.ok) {
        const err = mapCliFailureToHttpError(quoteRes, "查询报价");
        return {
          ok: false,
          estimatedCredits: 0,
          minimumCreditCeiling: 0,
          creditUnit: "积分",
          requiresConfirmation: true,
          draftNodeId,
          canvasId: canvas.canvasId,
          canvasWebUrl: canvas.webUrl,
          mode,
          model,
          warnings: quoteRes.diagnostics.map((d) => d.detail),
          code: err.code,
          message: err.message,
        };
      }

      const parsedQuote = parseQuoteFromData(quoteRes, {
        draftNodeId,
        canvasId: canvas.canvasId,
        canvasWebUrl: canvas.webUrl,
        mode,
        model,
      });

      pruneExpiredQuotes();
      const quoteId = `dq_${randomUUID()}`;
      const expiresAt = now() + quoteTtlMs;
      const payloadSha256 = computeInputPayloadSha256(input);
      quotesById.set(quoteId, {
        quoteId,
        providerId: DREAMINA_PLATFORM_ID,
        projectRoot: normalizeProjectRootForQuote(projectRoot),
        canvasId: canvas.canvasId,
        canvasWebUrl: canvas.webUrl,
        draftNodeId,
        payloadSha256,
        referenceSha256s: uploadedRefs.map((ref) => ref.sha256),
        estimatedCredits: parsedQuote.estimatedCredits,
        minimumCreditCeiling: parsedQuote.minimumCreditCeiling,
        creditUnit: parsedQuote.creditUnit,
        requiresConfirmation: parsedQuote.requiresConfirmation,
        mode,
        model,
        expiresAt,
        consumed: false,
        state: "quoted",
      });

      return {
        ...parsedQuote,
        quoteId,
        quoteExpiresAt: new Date(expiresAt).toISOString(),
      };
    } catch (error: unknown) {
      if (error instanceof TaskCancelledError || error instanceof CorruptDreaminaBindingsError) throw error;
      const err = error instanceof GenerationPlatformHttpError ? error : null;
      return {
        ok: false,
        estimatedCredits: 0,
        minimumCreditCeiling: 0,
        creditUnit: "积分",
        requiresConfirmation: true,
        draftNodeId: "",
        canvasId: "",
        canvasWebUrl: null,
        mode,
        model,
        warnings: [],
        code: err?.code ?? "dreamina-quote-failed",
        message: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  return {
    platformId: DREAMINA_PLATFORM_ID,
    runner,

    async getAuthStatus(signal) {
      const versionRes = await runner.version(signal);
      if (versionRes.exitKind === "spawn-error") {
        return {
          cliAvailable: false,
          cliVersion: null,
          authenticated: false,
          authRequired: false,
          code: typeof versionRes.errorCode === "string" ? versionRes.errorCode : "dreamina-cli-not-installed",
          message: versionRes.errorMessage ?? "未检测到即梦命令行工具（dreamina-canvas）。",
        };
      }
      const versionData = asRecord(versionRes.data);
      const cliVersion = pickString(versionData, ["version", "cliVersion", "semver"]) ?? null;

      const accountRes = await runner.authAccount(signal);
      if (accountRes.exitKind === "auth-required") {
        return {
          cliAvailable: true,
          cliVersion,
          authenticated: false,
          authRequired: true,
          code: "dreamina-auth-required",
          message: "即梦 CLI 已安装，但尚未登录账号；请点击登录在浏览器完成授权。",
        };
      }
      if (!accountRes.ok) {
        return {
          cliAvailable: true,
          cliVersion,
          authenticated: false,
          authRequired: false,
          code: typeof accountRes.errorCode === "string" ? accountRes.errorCode : "dreamina-auth-check-failed",
          message: accountRes.errorMessage ?? "查询即梦账号状态失败。",
        };
      }
      const data = asRecord(accountRes.data);
      const account = asRecord(data?.account) ?? data;
      const accountId = pickString(account, ["accountId", "userId", "id"]) ?? null;
      const accountLabel =
        pickString(account, ["displayName", "nickname", "name", "userName", "username"])
        ?? accountId
        ?? "即梦账号";
      const membership = pickString(account, ["membership", "memberLevel", "tier", "plan"]) ?? null;
      const credits = pickNumber(account, ["credits", "balance", "remainingCredits"]) ?? null;

      return {
        cliAvailable: true,
        cliVersion,
        authenticated: true,
        authRequired: false,
        accountId,
        accountLabel,
        membership,
        credits,
        message: `即梦已登录：${accountLabel}`,
      };
    },

    async startLogin(signal) {
      const res = await runner.authLogin({ noBrowser: true, signal });
      if (!res.ok) {
        return {
          ok: false,
          status: "failed",
          code: typeof res.errorCode === "string" ? res.errorCode : "dreamina-login-failed",
          message: res.errorMessage ?? "启动即梦浏览器登录失败。",
        };
      }
      const data = asRecord(res.data);
      const rawStatus = pickString(data, ["status"]) ?? "";
      if (rawStatus === "reused" || rawStatus === "logged_in") {
        return {
          ok: true,
          status: rawStatus,
          message: "即梦账号已登录，可直接使用。",
        };
      }
      const challenge = asRecord(data?.challenge) ?? data;
      const deviceCode = pickString(challenge, ["deviceCode", "device_code"]);
      const userCode = pickString(challenge, ["userCode", "user_code"]);
      const rawVerificationUriComplete = pickString(challenge, ["verificationUriComplete", "verification_uri_complete"]);
      const rawVerificationUri = pickString(challenge, ["verificationUri", "verification_uri"]);
      const verificationUriComplete = sanitizeDreaminaLoginUrl(rawVerificationUriComplete);
      const verificationUri = sanitizeDreaminaLoginUrl(rawVerificationUri);
      const hasRejectedUri =
        (rawVerificationUriComplete !== undefined && verificationUriComplete === undefined) ||
        (rawVerificationUri !== undefined && verificationUri === undefined);
      const expiresInSeconds = pickNumber(challenge, ["expiresIn", "expiresInSeconds", "expires_in"]);
      if (!deviceCode || hasRejectedUri || (!verificationUriComplete && !verificationUri)) {
        return {
          ok: false,
          status: "failed",
          code: "dreamina-login-challenge-invalid",
          message: "即梦授权登录未返回有效的 deviceCode 或授权链接。",
        };
      }
      return {
        ok: true,
        status: "authorization_required",
        deviceCode,
        ...(userCode ? { userCode } : {}),
        ...(verificationUri ? { verificationUri } : {}),
        ...(verificationUriComplete ? { verificationUriComplete } : {}),
        ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
        message: "请在打开的浏览器页面完成即梦登录与确认授权。",
      };
    },

    async waitLogin(input) {
      const res = await runner.authWait(input);
      if (res.ok) {
        const data = asRecord(res.data);
        const account = asRecord(data?.account) ?? data;
        const accountLabel = pickString(account, ["displayName", "nickname", "name", "accountId"]) ?? null;
        return {
          ok: true,
          status: "logged_in",
          accountLabel,
          message: "即梦授权登录成功。",
        };
      }
      if (res.errorCode === 40011 || res.timedOut) {
        return {
          ok: false,
          status: "timeout",
          code: "dreamina-auth-wait-timeout",
          message: "等待授权超时，授权链接仍有效，可继续等待确认。",
        };
      }
      if (res.errorCode === 40014) {
        return {
          ok: false,
          status: "expired",
          code: "dreamina-auth-challenge-expired",
          message: "本次授权链接已过期，请重新发起登录。",
        };
      }
      if (res.errorCode === "dreamina-aborted") {
        return {
          ok: false,
          status: "failed",
          code: "dreamina-aborted",
          message: res.errorMessage ?? "已取消等待即梦授权。",
        };
      }
      return {
        ok: false,
        status: "failed",
        code: typeof res.errorCode === "string" || typeof res.errorCode === "number" ? String(res.errorCode) : "dreamina-auth-wait-failed",
        message: res.errorMessage ?? "等待即梦授权失败。",
      };
    },

    async getProjectCanvas(projectRoot) {
      const result = await readDreaminaBindingsReadOnly(projectRoot);
      if (!result.ok && result.corrupt) {
        const err = new CorruptDreaminaBindingsError(dreaminaBindingsPath(projectRoot), "", result.error);
        err.message = `即梦绑定文件已损坏（只读检查未自动写入备份）：${result.error}`;
        throw err;
      }
      return result.bindings?.canvas ?? null;
    },

    async listCanvases(signal) {
      const res = await runner.canvasList(signal);
      if (!res.ok) {
        return {
          ok: false,
          items: [],
          code: res.exitKind === "auth-required" ? "dreamina-auth-required" : "dreamina-canvas-list-failed",
          message: res.errorMessage ?? "获取即梦画布列表失败。",
        };
      }
      const data = asRecord(res.data);
      const rawItems = Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data?.projects)
          ? data.projects
          : Array.isArray(data?.canvases)
            ? data.canvases
            : [];
      const items: DreaminaCanvasSummary[] = [];
      for (const entry of rawItems) {
        const summary = parseCanvasFromData(asRecord(entry));
        if (summary) items.push(summary);
      }
      return { ok: true, items };
    },

    async bindProjectCanvas(projectRoot, canvas) {
      const saved = await bindDreaminaCanvas(projectRoot, canvas);
      return saved.canvas!;
    },

    async createAndBindProjectCanvas(projectRoot, title, signal) {
      await readDreaminaBindings(projectRoot);
      const canvasTitle = title?.trim() || path.basename(path.resolve(projectRoot)) || "AVW 项目画布";
      const res = await runner.canvasCreate({ title: canvasTitle, signal });
      if (!res.ok) {
        return {
          ok: false,
          code: res.exitKind === "auth-required" ? "dreamina-auth-required" : "dreamina-canvas-create-failed",
          message: res.errorMessage ?? "创建即梦画布失败。",
        };
      }
      const summary = parseCanvasFromData(res.data);
      if (!summary) {
        return {
          ok: false,
          code: "dreamina-canvas-create-invalid",
          message: "即梦创建画布返回数据不完整，缺少 projectId。",
        };
      }
      const saved = await bindDreaminaCanvas(projectRoot, {
        canvasId: summary.canvasId,
        title: summary.title || canvasTitle,
        webUrl: summary.webUrl,
      });
      return { ok: true, canvas: saved.canvas! };
    },

    async listModels(type, signal) {
      const res = await runner.modelList({ type, signal });
      if (!res.ok) {
        return {
          ok: false,
          items: defaultModelSummaries(type),
          code: res.exitKind === "auth-required" ? "dreamina-auth-required" : "dreamina-model-list-failed",
          message: res.errorMessage ?? "获取即梦实时模型列表失败，已提供默认模型参考。",
        };
      }
      const data = asRecord(res.data);
      const rawItems = Array.isArray(data?.items) ? data.items : Array.isArray(data?.models) ? data.models : [];
      const items: DreaminaModelSummary[] = [];
      for (const entry of rawItems) {
        const rec = asRecord(entry);
        if (!rec) continue;
        const key = pickString(rec, ["canonicalModel", "model", "id", "key"]);
        if (!key) continue;
        const name = pickString(rec, ["displayName", "name", "title"]) ?? key;
        const modes = Array.isArray(rec.modes)
          ? rec.modes.filter((m): m is string => typeof m === "string" && m.length > 0)
          : type === "image"
            ? ["t2i", "i2i"]
            : ["t2v", "first_last_frame", "m2v"];
        const maxRefs =
          pickNumber(asRecord(rec.references), ["max"])
          ?? pickNumber(rec, ["maxRefs", "maxReferences"])
          ?? (type === "image" ? 6 : 9);
        const ratios = Array.isArray(rec.ratios)
          ? rec.ratios.filter((r): r is string => typeof r === "string" && r.length > 0)
          : ["16:9", "9:16", "1:1"];
        const resolutions = Array.isArray(rec.resolutions)
          ? rec.resolutions.filter((r): r is string => typeof r === "string" && r.length > 0)
          : type === "image"
            ? ["2K"]
            : ["720P"];
        const durations = Array.isArray(rec.durations)
          ? rec.durations.filter((d): d is number => typeof d === "number" && Number.isFinite(d))
          : [];
        items.push({ key, name, modality: type, modes, maxRefs, ratios, resolutions, durations });
      }
      return { ok: true, items: items.length > 0 ? items : defaultModelSummaries(type) };
    },

    quoteGeneration,

    consumeQuoteForDispatch(input) {
      return validateQuoteAgainstInput(input, "dispatched");
    },

    releaseUnqueuedQuote(quoteId) {
      const record = quotesById.get(quoteId.trim());
      // 仅释放仍停留在 dispatched（尚未进入 submit 远端执行）的报价锁；已 submitted 绝不回退。
      if (!record || record.state !== "dispatched") return;
      record.consumed = false;
      record.state = "quoted";
      const draftKey = draftConsumeKeyOf(record.canvasId, record.draftNodeId);
      consumedDraftKeys.delete(draftKey);
    },

    peekIssuedQuoteCanvasId(quoteId) {
      const record = quotesById.get(quoteId.trim());
      if (!record || now() > record.expiresAt) return null;
      return record.canvasId || null;
    },

    getIssuedQuote(quoteId) {
      pruneExpiredQuotes();
      const record = quotesById.get(quoteId.trim());
      return record ? { ...record } : null;
    },

    async submit(input, signal) {
      if (signal?.aborted) throw new TaskCancelledError();

      if (input.idempotencyKey && byIdempotencyKey.has(input.idempotencyKey)) {
        submitCalls += 1;
        duplicateIdempotencyCount += 1;
        return { ...byIdempotencyKey.get(input.idempotencyKey)!.snapshot };
      }

      const executeSubmit = async (
        submitSignal?: AbortSignal,
        dispatchState: { dispatched: boolean } = { dispatched: false },
      ): Promise<GenerationJobSnapshot> => {
      const extra = input.extraParams ?? {};
      const rawCeiling = extra.approvedCreditCeiling;
      const approvedCreditCeiling =
        typeof rawCeiling === "number" && Number.isFinite(rawCeiling) && rawCeiling >= 0
          ? Math.floor(rawCeiling)
          : undefined;

      // 绝不信任客户端传来的 requiresConfirmation / creditAuthorized 布尔字段跳过积分上限门禁（0 积分也须显式传 0）。
      if (approvedCreditCeiling === undefined) {
        throw new GenerationPlatformHttpError({
          code: "dreamina-credit-approval-required",
          message: "即梦生成必须先报价并经创作者明确确认积分上限（approvedCreditCeiling，0 积分任务须显式传 0）后才可提交，已拦截未确认扣费。",
          httpStatus: 402,
        });
      }

      const projectRoot = input.projectRoot?.trim();
      let canvasId =
        input.canvasId?.trim()
        || (typeof extra.canvasId === "string" ? extra.canvasId.trim() : "")
        || "";
      let canvasWebUrl: string | null =
        typeof extra.canvasWebUrl === "string" && extra.canvasWebUrl.trim().length > 0
          ? extra.canvasWebUrl.trim()
          : null;
      let draftNodeId = typeof extra.draftNodeId === "string" ? extra.draftNodeId.trim() : "";
      const quoteId = typeof extra.quoteId === "string" ? extra.quoteId.trim() : "";

      let verifiedServerQuote: DreaminaQuoteResult | undefined;

      if (draftNodeId.length > 0 || quoteId.length > 0) {
        // 严禁伪造 draftNodeId/canvasId 或篡改参数绕过服务端报价单：同步核验并一次性消费锁定。
        const checked = validateQuoteAgainstInput(
          {
            quoteId,
            projectRoot: projectRoot ?? "",
            canvasId,
            draftNodeId,
            category: input.category,
            objectId: input.objectId,
            purpose: input.purpose,
            prompt: input.prompt,
            modeType: input.modeType,
            model: input.model,
            aspect: input.aspect,
            resolution: input.resolution,
            duration: input.duration,
            count: input.count,
            references: input.references,
            approvedCreditCeiling,
            extraParams: extra,
          },
          "submitted",
        );
        if (!checked.ok) {
          throw new GenerationPlatformHttpError({
            code: checked.code,
            message: checked.message,
            httpStatus: checked.httpStatus,
          });
        }
        draftNodeId = checked.record.draftNodeId;
        canvasId = checked.record.canvasId;
        canvasWebUrl = checked.record.canvasWebUrl ?? canvasWebUrl;
        verifiedServerQuote = {
          ok: true,
          quoteId: checked.record.quoteId,
          quoteExpiresAt: new Date(checked.record.expiresAt).toISOString(),
          estimatedCredits: checked.record.estimatedCredits,
          minimumCreditCeiling: checked.record.minimumCreditCeiling,
          creditUnit: checked.record.creditUnit,
          requiresConfirmation: checked.record.requiresConfirmation,
          draftNodeId: checked.record.draftNodeId,
          canvasId: checked.record.canvasId,
          canvasWebUrl: checked.record.canvasWebUrl,
          mode: checked.record.mode,
          model: checked.record.model,
          warnings: [],
        };
      } else {
        if (!projectRoot) {
          throw new GenerationPlatformHttpError({
            code: "dreamina-project-required",
            message: "即梦生成缺少项目路径或已报价草稿节点，无法执行。",
            httpStatus: 400,
          });
        }
        const quote = await quoteGeneration(input, submitSignal);
        if (!quote.ok) {
          throw new GenerationPlatformHttpError({
            code: quote.code ?? "dreamina-quote-failed",
            message: quote.message ?? "即梦提交前报价失败。",
            httpStatus: quote.code === "generation-auth-expired" ? 401 : 400,
          });
        }
        if (quote.minimumCreditCeiling > approvedCreditCeiling || quote.estimatedCredits > approvedCreditCeiling) {
          throw new GenerationPlatformHttpError({
            code: "dreamina-credit-ceiling-exceeded",
            message: `即梦最新报价所需上限（${Math.max(quote.minimumCreditCeiling, quote.estimatedCredits)} ${quote.creditUnit}）高于已批准上限（${approvedCreditCeiling}），请重新确认报价。`,
            httpStatus: 402,
          });
        }
        if (quote.quoteId) {
          const freshRecord = quotesById.get(quote.quoteId);
          if (freshRecord) {
            freshRecord.consumed = true;
            freshRecord.state = "submitted";
            consumedDraftKeys.set(draftConsumeKeyOf(freshRecord.canvasId, freshRecord.draftNodeId), now());
          }
        }
        draftNodeId = quote.draftNodeId;
        canvasId = quote.canvasId;
        canvasWebUrl = quote.canvasWebUrl;
        verifiedServerQuote = quote;
      }

      const rawSubmitId = typeof extra.submitId === "string" ? extra.submitId.trim() : "";
      const submitId = UUID_PATTERN.test(rawSubmitId) ? rawSubmitId.toLowerCase() : deriveDreaminaSubmitId(input.idempotencyKey);

      let creditToken: string | undefined;
      let releaseTokenLease: (() => void) | null = null;
      try {
        if (approvedCreditCeiling > 0) {
          const confirmRes = await runner.nodeConfirm({
            projectId: canvasId,
            nodeId: draftNodeId,
            creditCeiling: approvedCreditCeiling,
            signal: submitSignal,
          });
          if (!confirmRes.ok) {
            throw mapCliFailureToHttpError(confirmRes, "确认积分上限");
          }
          const confirmData = asRecord(confirmRes.data);
          creditToken = pickString(confirmData, ["creditToken", "confirmationToken", "token"]);
          if (!creditToken) {
            throw new GenerationPlatformHttpError({
              code: "dreamina-credit-token-missing",
              message: "即梦积分确认未返回有效的 creditToken，已强制阻断节点运行，防止未受控扣费。",
              httpStatus: 422,
            });
          }
          releaseTokenLease = acquireTemporaryRedactedSecret(creditToken);
        } else {
          // approvedCreditCeiling === 0：必须由服务端权威核验当前节点确实 0 积分且服务端声明 requiresConfirmation === false，才允许无 token 调 nodeRun。
          let zeroQuote = verifiedServerQuote;
          if (zeroQuote === undefined) {
            const quoteRes = await runner.nodeQuote({
              projectId: canvasId,
              nodeId: draftNodeId,
              signal: submitSignal,
            });
            if (!quoteRes.ok) {
              throw mapCliFailureToHttpError(quoteRes, "核验零积分报价");
            }
            zeroQuote = parseQuoteFromData(quoteRes, {
              draftNodeId,
              canvasId,
              canvasWebUrl,
              mode: resolveDreaminaMode({
                category: input.category,
                modeType: input.modeType,
                refCount: input.references?.length ?? 0,
              }),
              model: resolveDreaminaModel(input.category, input.model, input.extraParams),
            });
          }
          if (zeroQuote.minimumCreditCeiling > 0 || zeroQuote.estimatedCredits > 0) {
            throw new GenerationPlatformHttpError({
              code: "dreamina-credit-ceiling-exceeded",
              message: `即梦当前报价（${zeroQuote.estimatedCredits} ${zeroQuote.creditUnit}，最低上限 ${zeroQuote.minimumCreditCeiling}）高于已批准上限 0，已拦截提交。`,
              httpStatus: 402,
            });
          }
          if (zeroQuote.requiresConfirmation !== false) {
            throw new GenerationPlatformHttpError({
              code: "dreamina-credit-approval-required",
              message: "即梦服务端要求对此节点进行积分确认，已批准上限为 0 时不允许跳过确认直接运行。",
              httpStatus: 402,
            });
          }
        }

        if (submitSignal?.aborted) {
          throw new TaskCancelledError();
        }
        dispatchState.dispatched = true;
        let runRes: DreaminaCliExecutionResult;
        try {
          runRes = await runner.nodeRun({
            projectId: canvasId,
            nodeId: draftNodeId,
            submitId,
            ...(creditToken ? { creditToken } : {}),
            signal: submitSignal,
          });
        } catch (runError: unknown) {
          if (submitSignal?.aborted) {
            throw new GenerationPlatformHttpError({
              code: "generation-submission-uncertain",
              message: "发单请求已发出，取消时未能确认即梦平台是否已受理，请点击「重查远端」核实。",
              httpStatus: 499,
              uncertainSubmission: true,
            });
          }
          throw runError;
        }
        if (submitSignal?.aborted && !runRes.ok) {
          throw new GenerationPlatformHttpError({
            code: "generation-submission-uncertain",
            message: "发单请求已发出，取消时未能确认即梦平台是否已受理，请点击「重查远端」核实。",
            httpStatus: 499,
            uncertainSubmission: true,
          });
        }
        if (!runRes.ok) {
          throw mapCliFailureToHttpError(runRes, "提交节点运行", { treatIncompleteAsUncertain: true });
        }

        const runData = asRecord(runRes.data);
        const submission = asRecord(runData?.submission);
        const firstItem = Array.isArray(runData?.items) ? asRecord(runData.items[0]) : null;
        const confirmedSubmitId =
          pickString(submission, ["submitId", "operationRef"])
          ?? pickString(firstItem, ["submitId", "operationRef"])
          ?? pickString(runData, ["submitId", "operationRef"])
          ?? submitId;

        const platformTaskId = formatDreaminaPlatformTaskId(canvasId, confirmedSubmitId);
        // 严禁在 submit() 中把 quotedCredits 预先写成 actualCredits；actualCredits 只能由 poll() 返回实际扣费时填充
        const snapshot: GenerationJobSnapshot = {
          platformTaskId,
          platform: DREAMINA_PLATFORM_ID,
          status: "queued",
          submittedAt: new Date(now()).toISOString(),
          canvasId,
          canvasWebUrl,
          nodeId: draftNodeId,
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        };
        const tracked: DreaminaTrackedJob = {
          platformTaskId,
          canvasId,
          canvasWebUrl,
          nodeId: draftNodeId,
          submitId: confirmedSubmitId,
          input,
          snapshot,
        };
        jobs.set(platformTaskId, tracked);
        if (input.idempotencyKey) {
          byIdempotencyKey.set(input.idempotencyKey, tracked);
        }
        return { ...snapshot };
      } finally {
        creditToken = undefined;
        releaseTokenLease?.();
      }
      };

      const idemKey = input.idempotencyKey;
      if (!idemKey) {
        submitCalls += 1;
        return await executeSubmit(signal, { dispatched: false });
      }

      let flight = inFlightSubmits.get(idemKey);
      if (flight?.controller.signal.aborted) {
        inFlightSubmits.delete(idemKey);
        flight = undefined;
      }
      submitCalls += 1;
      if (flight) {
        duplicateIdempotencyCount += 1;
      } else {
        const controller = new AbortController();
        const createdFlight: {
          promise: Promise<GenerationJobSnapshot>;
          activeWaiters: number;
          controller: AbortController;
          dispatched: boolean;
        } = {
          promise: null as unknown as Promise<GenerationJobSnapshot>,
          activeWaiters: 0,
          controller,
          dispatched: false,
        };
        const promise = executeSubmit(controller.signal, createdFlight).finally(() => {
          if (inFlightSubmits.get(idemKey) === createdFlight) {
            inFlightSubmits.delete(idemKey);
          }
        });
        promise.catch(() => undefined);
        createdFlight.promise = promise;
        flight = createdFlight;
        inFlightSubmits.set(idemKey, flight);
      }

      flight.activeWaiters += 1;
      let decremented = false;
      const releaseWaiter = (aborted: boolean) => {
        if (decremented) return;
        decremented = true;
        flight!.activeWaiters = Math.max(0, flight!.activeWaiters - 1);
        if (aborted && flight!.activeWaiters === 0) {
          if (inFlightSubmits.get(idemKey) === flight) {
            inFlightSubmits.delete(idemKey);
          }
          flight!.controller.abort();
        }
      };

      const buildAbortError = () =>
        flight!.dispatched
          ? new GenerationPlatformHttpError({
              code: "generation-submission-uncertain",
              message: "发单请求已发出，取消时未能确认即梦平台是否已受理，请点击「重查远端」核实。",
              httpStatus: 499,
              uncertainSubmission: true,
            })
          : new TaskCancelledError();

      try {
        if (!signal) {
          const snapshot = await flight.promise;
          return { ...snapshot };
        }
        if (signal.aborted) {
          releaseWaiter(true);
          throw buildAbortError();
        }
        const snapshot = await new Promise<GenerationJobSnapshot>((resolve, reject) => {
          const onAbort = () => {
            releaseWaiter(true);
            reject(buildAbortError());
          };
          signal.addEventListener("abort", onAbort, { once: true });
          flight!.promise.then(
            (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
        return { ...snapshot };
      } finally {
        releaseWaiter(false);
      }
    },

    async poll(platformTaskId, signal) {
      pollCalls += 1;
      if (signal?.aborted) throw new TaskCancelledError();
      const tracked = jobs.get(platformTaskId);
      const parsed = tracked
        ? { canvasId: tracked.canvasId, submitId: tracked.submitId }
        : parseDreaminaPlatformTaskId(platformTaskId);
      if (!parsed) {
        throw new Error(`无效的即梦平台任务标识：${platformTaskId}`);
      }

      const statusRes = await runner.operationStatus({
        submitId: parsed.submitId,
        projectId: parsed.canvasId,
        signal,
      });
      if (statusRes.exitKind === "auth-required") {
        throw mapCliFailureToHttpError(statusRes, "查询运行进度");
      }
      if (!statusRes.ok) {
        return {
          ...(tracked?.snapshot ?? {
            platformTaskId,
            platform: DREAMINA_PLATFORM_ID,
            submittedAt: new Date(now()).toISOString(),
            canvasId: parsed.canvasId,
          }),
          status: "unknown",
          message: statusRes.errorMessage ?? "即梦运行进度查询结果不确定，请稍后重试。",
        };
      }

      const { snapshot: updated, resourceIds } = buildSnapshotFromOperationStatus(
        asRecord(statusRes.data),
        platformTaskId,
        parsed.canvasId,
        { tracked },
      );
      if (resourceIds.length > 0) {
        resolvedResourcesByTaskId.set(platformTaskId, { canvasId: parsed.canvasId, resourceIds });
      }
      if (tracked) {
        tracked.snapshot = updated;
        if (updated.resourceId) tracked.resourceId = updated.resourceId;
        if (resourceIds.length > 0) tracked.resourceIds = resourceIds;
      }
      return { ...updated };
    },

    async downloadAll(platformTaskId, signal) {
      if (signal?.aborted) throw new TaskCancelledError();
      const tracked = jobs.get(platformTaskId);
      const parsed = tracked
        ? { canvasId: tracked.canvasId, submitId: tracked.submitId }
        : parseDreaminaPlatformTaskId(platformTaskId);
      if (!parsed) {
        throw new Error(`无效的即梦平台任务标识：${platformTaskId}`);
      }
      let resourceIds =
        tracked?.resourceIds
        ?? resolvedResourcesByTaskId.get(platformTaskId)?.resourceIds
        ?? [];
      if (resourceIds.length === 0) {
        const fallbackSingle = tracked?.resourceId ?? tracked?.snapshot.resourceId;
        if (fallbackSingle) {
          resourceIds = [fallbackSingle];
        } else {
          const polled = await this.poll(platformTaskId, signal);
          resourceIds =
            resolvedResourcesByTaskId.get(platformTaskId)?.resourceIds
            ?? (polled.resourceId ? [polled.resourceId] : []);
        }
      }
      if (resourceIds.length === 0) {
        throw new Error(`即梦任务尚未产出可下载的 resourceId：${platformTaskId}`);
      }
      const isVideo = tracked?.input.category === "video";
      const stemBase = tracked
        ? `${tracked.input.objectId}_${tracked.input.purpose}`
        : `dreamina_${parsed.submitId.slice(0, 8)}`;
      const artifacts: GenerationPlatformArtifact[] = [];
      for (const rid of resourceIds) {
        artifacts.push(
          await downloadResourceToBuffer(parsed.canvasId, rid, isVideo ? ".mp4" : ".png", stemBase, signal),
        );
      }
      return artifacts;
    },

    async download(platformTaskId, signal) {
      const all = await this.downloadAll(platformTaskId, signal);
      return all[0]!;
    },

    async downloadFromUrl(cdnUrl, signal) {
      if (signal?.aborted) throw new TaskCancelledError();
      const parsed = parseDreaminaResourceUri(cdnUrl);
      if (!parsed) {
        throw new Error(`无效的即梦资源标识（严禁直接拉取未验证外部链接）：${cdnUrl}`);
      }
      const matchedJob = [...jobs.values()].find(
        (job) => job.canvasId === parsed.canvasId && job.resourceId === parsed.resourceId,
      );
      const isVideo = matchedJob?.input.category === "video";
      const stem = matchedJob
        ? `${matchedJob.input.objectId}_${matchedJob.input.purpose}`
        : `dreamina_${parsed.resourceId.slice(0, 8)}`;
      return downloadResourceToBuffer(parsed.canvasId, parsed.resourceId, isVideo ? ".mp4" : ".png", stem, signal);
    },

    async lookupByIdempotencyKey(idempotencyKey, signal, context) {
      lookupCalls += 1;
      if (signal?.aborted) throw new TaskCancelledError();
      const tracked = byIdempotencyKey.get(idempotencyKey);
      if (tracked) {
        const latest = await this.poll(tracked.platformTaskId, signal);
        return { found: true, snapshot: latest };
      }

      // 跨重启内存未命中：通过确定性 submitId + 持久化 canvasId（或项目绑定画布）向即梦远端真实回查。
      const parsedFromTaskId =
        typeof context?.platformTaskId === "string" && context.platformTaskId.trim().length > 0
          ? parseDreaminaPlatformTaskId(context.platformTaskId.trim())
          : null;
      let canvasId =
        (typeof context?.canvasId === "string" ? context.canvasId.trim() : "")
        || parsedFromTaskId?.canvasId
        || "";
      if (!canvasId && typeof context?.projectRoot === "string" && context.projectRoot.trim().length > 0) {
        const bindings = await readDreaminaBindingsReadOnly(context.projectRoot.trim()).catch(() => null);
        canvasId = bindings?.bindings?.canvas?.canvasId ?? "";
      }
      if (!canvasId) {
        throw new GenerationPlatformHttpError({
          code: "dreamina-canvas-missing",
          message: "缺少已绑定的即梦画布标识（canvasId），无法向远端核查该幂等键状态，已保留原任务待核查状态。",
          httpStatus: 500,
        });
      }

      const submitId = parsedFromTaskId?.submitId || deriveDreaminaSubmitId(idempotencyKey);
      const platformTaskId = formatDreaminaPlatformTaskId(canvasId, submitId);
      const statusRes = await runner.operationStatus({
        submitId,
        projectId: canvasId,
        signal,
      });
      if (statusRes.exitKind === "auth-required") {
        throw mapCliFailureToHttpError(statusRes, "反查远端提交状态");
      }
      if (!statusRes.ok) {
        if (isRemoteOperationDefinitelyAbsent(statusRes)) {
          return { found: false };
        }
        throw mapCliFailureToHttpError(statusRes, "反查远端提交状态");
      }

      const data = asRecord(statusRes.data);
      const rawState = (pickString(data, ["state", "status", "generationState"]) ?? "").toLowerCase();
      if (rawState === "absent" || rawState === "not_found" || rawState === "not-found") {
        return { found: false };
      }

      const { snapshot, resourceIds } = buildSnapshotFromOperationStatus(data, platformTaskId, canvasId, {
        idempotencyKey,
        ...(context?.nodeId ? { nodeId: context.nodeId } : {}),
      });
      if (resourceIds.length > 0) {
        resolvedResourcesByTaskId.set(platformTaskId, { canvasId, resourceIds });
      }
      return { found: true, snapshot };
    },

    listJobs() {
      return [...jobs.values()].map((job) => ({ ...job.snapshot }));
    },

    metrics(): GenerationPlatformMetrics {
      return {
        submitCalls,
        lookupCalls,
        pollCalls,
        downloadCalls,
        duplicateIdempotencyCount,
      };
    },
  };
}
