// 真实 LibTV 画面生成平台适配实现：
// - 复用 CLI model-catalog / model-pricing；
// - 全部 HTTP 出站请求经 providerFetch 安全门禁（禁止 3xx 重定向、禁止元数据/内网探测、响应上限保护、错误与密钥脱敏）；
// - 凭据仅按需从主进程 safeStorage 读取，不落明文、不进日志/响应。
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  buildNormalizedParams,
  findModelByKey,
  getActivePropKeys,
  getDefaultVideoMode,
  getImageModeType,
  resolveLegacyVideoModelKey,
  type CatalogModel,
  type ImageCatalogModel,
  type VideoCatalogModel,
} from "cranefilm/lib/libtv/model-catalog";
import type {
  LibTvGenerationProgress,
  LibTvGenerationResult,
  LibTvUploadResult,
} from "cranefilm/lib/libtv/types";
import { acquireTemporaryRedactedSecret, redactSecrets } from "../log/secret-redactor.js";
import { assertSafeProjectMediaReference, SafeMediaRefError } from "../references/safe-media-ref.js";
import {
  buildLibTvRequestHeaders,
  validateLibTvEndpointUrl,
} from "../settings/libtv-connection.js";
import type { AssertResolvedHostSafeOptions } from "../settings/provider-address.js";
import {
  createProviderFetch,
  MAX_PROVIDER_RESPONSE_BYTES,
  ProviderFetchError,
  readResponseTextBounded,
  sanitizeProviderError,
} from "../settings/provider-fetch.js";
import type {
  GenerationPlatformConfig,
  LibTvStoredCredentials,
} from "../settings/types.js";
import { TaskCancelledError } from "./health-check.js";
import {
  GenerationPlatformHttpError,
  normalizeLibTvModeType,
  type GenerationJobSnapshot,
  type GenerationJobStatus,
  type GenerationPlatform,
  type GenerationPlatformArtifact,
  type GenerationPlatformMetrics,
  type GenerationReferenceInput,
  type GenerationSubmitInput,
} from "./platform-types.js";

export const LIBTV_PLATFORM_ID = "libtv";
export const DEFAULT_LIBTV_MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
export const DEFAULT_LIBTV_MAX_REFERENCE_BYTES = 25 * 1024 * 1024;

export const LIBTV_GENERATION_API_PATHS = {
  thirdAssetCheck: "/api/third_asset/check",
  thirdAssetCreate: "/api/third_asset/create",
  generationCreate: "/api/task/generation/create",
  generationProgress: "/api/task/generation/progress",
} as const;

export interface LibTvPlatformOptions {
  getConfig: () => GenerationPlatformConfig;
  getCredentials: () => {
    credentials: LibTvStoredCredentials | null;
    error: { code: string; message: string } | null;
  };
  fetchImpl?: typeof fetch;
  lookupImpl?: AssertResolvedHostSafeOptions["lookupImpl"];
  requestTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxDownloadBytes?: number;
  maxReferenceBytes?: number;
  pollTransientRetries?: number;
  now?: () => number;
}

interface LibTvTrackedJob {
  snapshot: GenerationJobSnapshot;
  input: GenerationSubmitInput;
  cdnUrls?: string[];
}

interface LibTvApiEnvelope<T> {
  code?: unknown;
  msg?: unknown;
  data?: T;
}

function isBalanceInsufficientText(text: string | undefined): boolean {
  if (!text) return false;
  return /余额不足|点数不足|积分不足|额度不足|欠费|insufficient\s*(credits|balance|quota|funds)|payment\s*required/iu.test(
    text,
  );
}

function parseRetryAfterMs(response: Response, fallbackMs = 1500): number {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return fallbackMs;
  if (/^\d+(?:\.\d+)?$/u.test(raw)) {
    const seconds = Number.parseFloat(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(60_000, Math.max(10, Math.round(seconds * 1000)));
    }
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    return Math.min(60_000, Math.max(10, timestamp - Date.now()));
  }
  return fallbackMs;
}

function safeNetworkMessage(error: unknown): string {
  return redactSecrets(sanitizeProviderError(error));
}

function networkCauseCode(error: unknown): string | undefined {
  const obj = error as { cause?: { code?: unknown }; code?: unknown } | null;
  const code = obj?.cause?.code ?? obj?.code;
  return typeof code === "string" ? code : undefined;
}

function isSubmissionUncertainError(error: unknown): boolean {
  if (error instanceof ProviderFetchError) {
    return error.code === "timeout";
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  const cause = networkCauseCode(error);
  return cause === "ETIMEDOUT"
    || cause === "UND_ERR_CONNECT_TIMEOUT"
    || cause === "UND_ERR_HEADERS_TIMEOUT"
    || cause === "ECONNRESET"
    || cause === "EPIPE";
}

function extractUrlsFromTaskResult(taskResult: unknown): string[] {
  let parsed = taskResult;
  if (typeof taskResult === "string" && taskResult.trim().length > 0) {
    try {
      parsed = JSON.parse(taskResult) as unknown;
    } catch {
      return [];
    }
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const obj = parsed as Record<string, unknown>;
  const candidates: string[] = [];
  for (const key of ["videos", "images", "urls"]) {
    const arr = obj[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === "string" && item.trim().length > 0) {
        candidates.push(item.trim());
      } else if (typeof item === "object" && item !== null) {
        const record = item as { url?: unknown; cdnUrl?: unknown; previewPath?: unknown };
        const picked = record.url ?? record.cdnUrl ?? record.previewPath;
        if (typeof picked === "string" && picked.trim().length > 0) {
          candidates.push(picked.trim());
        }
      }
    }
  }
  for (const key of ["cdnUrl", "url", "videoUrl", "imageUrl"]) {
    const direct = obj[key];
    if (typeof direct === "string" && direct.trim().length > 0) {
      candidates.push(direct.trim());
    }
  }
  return [...new Set(candidates)];
}

function extractActualCredits(progress: LibTvGenerationProgress): number | undefined {
  const raw = progress.actualCredits ?? progress.costCredits ?? progress.credits;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  return undefined;
}

function detectMimeByExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  return "image/png";
}

function inferDownloadExtension(bytes: Buffer, contentType: string | null, cdnUrl: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return ".png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ".jpg";
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  if (bytes.length >= 6) {
    const gifHead = bytes.subarray(0, 6).toString("ascii");
    if (gifHead === "GIF87a" || gifHead === "GIF89a") {
      return ".gif";
    }
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    return ".mp4";
  }
  const mime = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "video/mp4") return ".mp4";
  if (mime === "image/png") return ".png";
  if (mime === "image/jpeg" || mime === "image/jpg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  try {
    const ext = path.extname(new URL(cdnUrl).pathname).toLowerCase();
    if (ext === ".mp4" || ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif") {
      return ext === ".jpeg" ? ".jpg" : ext;
    }
  } catch {
    // 忽略不可解析扩展名的地址。
  }
  return ".png";
}

function looksLikeNonMediaTextPayload(bytes: Buffer, contentType: string | null): boolean {
  const mime = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") {
    return true;
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 64)).toString("utf8").trimStart();
  return head.startsWith("{") || head.startsWith("<!DOCTYPE") || head.startsWith("<html");
}

function tryParseEnvelope<T>(raw: string): LibTvApiEnvelope<T> | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as LibTvApiEnvelope<T>) : null;
  } catch {
    return null;
  }
}

function normalizeCatalogEnumValue(
  catalogModel: CatalogModel | undefined,
  modeType: string,
  propKeys: readonly string[],
  rawValue: string | undefined,
): string | undefined {
  if (rawValue === undefined) return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed || !catalogModel?.properties) return trimmed || rawValue;
  const { allKeys } = getActivePropKeys(catalogModel, modeType);
  const orderedKeys = [
    ...propKeys.filter((key) => allKeys.includes(key)),
    ...propKeys.filter((key) => !allKeys.includes(key)),
  ];
  const lower = trimmed.toLowerCase();
  for (const key of orderedKeys) {
    const prop = catalogModel.properties[key];
    if (!prop?.enum || prop.enum.length === 0) continue;
    const exact = prop.enum.find((opt) => String(opt.value) === trimmed);
    if (exact) return String(exact.value);
    const caseInsensitive = prop.enum.find((opt) => String(opt.value).toLowerCase() === lower);
    if (caseInsensitive) return String(caseInsensitive.value);
  }
  return trimmed;
}

export interface LibTvGenerationPlatform extends GenerationPlatform {
  downloadAll(platformTaskId: string, signal?: AbortSignal): Promise<GenerationPlatformArtifact[]>;
}

export function createLibTvGenerationPlatform(options: LibTvPlatformOptions): LibTvGenerationPlatform {
  const now = options.now ?? (() => Date.now());
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 120_000;
  const maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_LIBTV_MAX_DOWNLOAD_BYTES;
  const maxReferenceBytes = options.maxReferenceBytes ?? DEFAULT_LIBTV_MAX_REFERENCE_BYTES;
  const pollTransientRetries = options.pollTransientRetries ?? 2;

  const jobs = new Map<string, LibTvTrackedJob>();
  const byIdempotencyKey = new Map<string, LibTvTrackedJob>();
  const byCdnUrl = new Map<string, LibTvTrackedJob>();
  const uploadedAssetCache = new Map<string, string>();

  let submitCalls = 0;
  let lookupCalls = 0;
  let pollCalls = 0;
  let downloadCalls = 0;
  let duplicateIdempotencyCount = 0;

  function acquireCredentialsRedaction(creds: LibTvStoredCredentials | null | undefined): () => void {
    const redactionLeases: Array<() => void> = [];
    if (creds) {
      const registerTemporary = (value: string | undefined): void => {
        if (value) redactionLeases.push(acquireTemporaryRedactedSecret(value));
      };
      registerTemporary(creds.usertoken);
      registerTemporary(creds.useruuid);
      registerTemporary(creds.webid);
      registerTemporary(creds.accessKey);
      registerTemporary(creds.secretKey);
    }
    return (): void => {
      while (redactionLeases.length > 0) {
        redactionLeases.pop()?.();
      }
    };
  }

  function resolveContext(): {
    config: GenerationPlatformConfig;
    canvasUrl: URL;
    credentials: LibTvStoredCredentials;
    headers: Record<string, string>;
    releaseRedaction: () => void;
  } {
    const config = options.getConfig();
    const credResult = options.getCredentials();
    if (credResult.error !== null) {
      throw new GenerationPlatformHttpError({
        code: "generation-auth-expired",
        message: credResult.error.message,
        httpStatus: 401,
      });
    }
    if (credResult.credentials === null) {
      throw new GenerationPlatformHttpError({
        code: "generation-auth-expired",
        message: "尚未配置 LibTV 凭据，请在设置页「画面生成平台」填写凭据后再执行。",
        httpStatus: 401,
      });
    }
    const creds = credResult.credentials;
    const releaseRedaction = acquireCredentialsRedaction(creds);

    const validated = validateLibTvEndpointUrl(config.canvasBaseUrl, {
      allowInsecureLocalHttp: config.allowInsecureLocalHttp,
    });
    if (!validated.ok) {
      releaseRedaction();
      throw new GenerationPlatformHttpError({
        code: "generation-platform-config-invalid",
        message: `LibTV 画布接口地址未通过安全校验：${validated.message}`,
        httpStatus: 400,
      });
    }
    return {
      config,
      canvasUrl: validated.url,
      credentials: creds,
      headers: buildLibTvRequestHeaders(creds),
      releaseRedaction,
    };
  }

  function mapBusinessOrHttpFailure(params: {
    status: number;
    platformCode?: number;
    message?: string;
    retryAfterMs?: number;
    phase: "submit" | "poll" | "upload";
  }): GenerationPlatformHttpError {
    const cleaned = params.message?.trim() ? redactSecrets(params.message.trim()) : undefined;
    if (params.status === 401 || params.status === 403 || params.platformCode === 401 || params.platformCode === 403) {
      return new GenerationPlatformHttpError({
        code: "generation-auth-expired",
        message: cleaned || "LibTV 登录凭据已过期或无权限（HTTP 401/403），请重新保存凭据。",
        httpStatus: 401,
        ...(params.platformCode !== undefined ? { platformCode: params.platformCode } : {}),
      });
    }
    if (params.status === 429 || params.platformCode === 1303 || params.platformCode === 429) {
      return new GenerationPlatformHttpError({
        code: "generation-rate-limited",
        message: cleaned || "LibTV 请求触发限流，已按退避窗口等待重试。",
        httpStatus: 429,
        ...(params.platformCode !== undefined ? { platformCode: params.platformCode } : {}),
        retryAfterMs: params.retryAfterMs ?? 1500,
      });
    }
    if (params.status === 503) {
      return new GenerationPlatformHttpError({
        code: "generation-rate-limited",
        message: cleaned || "LibTV 服务暂时繁忙（HTTP 503），请稍后重试。",
        httpStatus: 503,
        retryAfterMs: params.retryAfterMs ?? 1500,
      });
    }
    if (params.status === 504 && params.phase === "submit") {
      return new GenerationPlatformHttpError({
        code: "generation-submission-uncertain",
        message: cleaned || "LibTV 发单响应超时（HTTP 504），平台侧可能已受理，请点击「重查远端」按原幂等键核实。",
        httpStatus: 504,
        uncertainSubmission: true,
      });
    }
    if (params.status === 402 || params.platformCode === 402 || params.platformCode === 1402 || isBalanceInsufficientText(cleaned)) {
      return new GenerationPlatformHttpError({
        code: "generation-payment-failed",
        message: cleaned || "LibTV 账户额度不足或扣费被拒绝。",
        httpStatus: 402,
        ...(params.platformCode !== undefined ? { platformCode: params.platformCode } : {}),
      });
    }
    return new GenerationPlatformHttpError({
      code: params.phase === "upload" ? "generation-upload-failed" : "generation-platform-error",
      message: cleaned || `LibTV 请求失败（HTTP ${params.status || 500}）。`,
      httpStatus: params.status || 500,
      ...(params.platformCode !== undefined ? { platformCode: params.platformCode } : {}),
    });
  }

  async function postCanvasJson<T>(
    ctx: ReturnType<typeof resolveContext>,
    apiPath: string,
    body: Record<string, unknown>,
    phase: "submit" | "poll" | "upload",
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(apiPath, ctx.canvasUrl).toString();
    if (!options.fetchImpl || options.lookupImpl !== undefined) {
      const hostCheck = validateLibTvEndpointUrl(ctx.canvasUrl.toString(), {
        allowInsecureLocalHttp: ctx.config.allowInsecureLocalHttp,
      });
      if (!hostCheck.ok) {
        throw new GenerationPlatformHttpError({
          code: "generation-platform-config-invalid",
          message: `LibTV 画布接口地址未通过安全校验：${hostCheck.message}`,
          httpStatus: 400,
        });
      }
    }
    if (signal?.aborted) {
      throw new TaskCancelledError();
    }
    const providerFetch = createProviderFetch({
      baseUrl: ctx.canvasUrl.origin,
      timeoutMs: requestTimeoutMs,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
      allowInsecureLocalHttp: ctx.config.allowInsecureLocalHttp,
      maxResponseBytes: MAX_PROVIDER_RESPONSE_BYTES,
    });
    let response: Response;
    let rawText: string;
    try {
      response = await providerFetch(url, {
        method: "POST",
        headers: ctx.headers,
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
      rawText = await readResponseTextBounded(response, MAX_PROVIDER_RESPONSE_BYTES);
    } catch (error: unknown) {
      if (signal?.aborted) {
        if (phase === "submit") {
          throw new GenerationPlatformHttpError({
            code: "generation-submission-uncertain",
            message: "发单请求已发出，取消时未能确认平台是否已受理，请点击「重查远端」按原幂等键核实。",
            httpStatus: 499,
            uncertainSubmission: true,
          });
        }
        throw new TaskCancelledError();
      }
      if (error instanceof ProviderFetchError && error.code === "redirect-refused") {
        throw new GenerationPlatformHttpError({
          code: "provider-redirect-refused",
          message: redactSecrets(error.message),
          httpStatus: error.status ?? 302,
        });
      }
      if (error instanceof ProviderFetchError && error.code === "response-too-large") {
        if (phase === "submit") {
          throw new GenerationPlatformHttpError({
            code: "generation-submission-uncertain",
            message: `提交请求已发出，但 LibTV 响应体超过安全上限：${redactSecrets(error.message)}`,
            httpStatus: 502,
            uncertainSubmission: true,
          });
        }
        throw new GenerationPlatformHttpError({
          code: "generation-invalid-response",
          message: redactSecrets(error.message),
          httpStatus: 502,
        });
      }
      if (error instanceof ProviderFetchError && error.code !== "timeout") {
        throw new GenerationPlatformHttpError({
          code: "generation-platform-config-invalid",
          message: redactSecrets(error.message),
          httpStatus: 400,
        });
      }
      if (phase === "submit" && isSubmissionUncertainError(error)) {
        throw new GenerationPlatformHttpError({
          code: "generation-submission-uncertain",
          message: `提交请求在等待 LibTV 响应时超时或连接中断：${safeNetworkMessage(error)}`,
          httpStatus: 504,
          uncertainSubmission: true,
        });
      }
      throw new GenerationPlatformHttpError({
        code: "generation-network-error",
        message: `LibTV 网络请求失败：${safeNetworkMessage(error)}`,
        httpStatus: 0,
      });
    }

    const envelope = tryParseEnvelope<T>(rawText);
    const platformCode = typeof envelope?.code === "number" ? envelope.code : undefined;
    const msg = typeof envelope?.msg === "string" ? envelope.msg : undefined;

    if (!response.ok) {
      throw mapBusinessOrHttpFailure({
        status: response.status,
        platformCode,
        message: msg,
        retryAfterMs: response.status === 429 || response.status === 503 ? parseRetryAfterMs(response) : undefined,
        phase,
      });
    }

    if (envelope === null || typeof envelope.code !== "number") {
      throw new GenerationPlatformHttpError({
        code: "generation-invalid-response",
        message: "LibTV 接口返回结构无效，无法解析响应数据。",
        httpStatus: 502,
      });
    }

    if (envelope.code !== 0) {
      throw mapBusinessOrHttpFailure({
        status: response.status,
        platformCode: envelope.code,
        message: msg,
        retryAfterMs: envelope.code === 1303 || envelope.code === 429 ? parseRetryAfterMs(response) : undefined,
        phase,
      });
    }

    return envelope.data as T;
  }

  async function verifyAndUploadReferences(
    ctx: ReturnType<typeof resolveContext>,
    references: GenerationReferenceInput[],
    projectRoot: string | undefined,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (references.length === 0) return [];
    if (!projectRoot) {
      throw new GenerationPlatformHttpError({
        code: "generation-reference-missing",
        message: "提交参考图时缺少项目目录路径，无法校验本地参考文件。",
        httpStatus: 400,
      });
    }
    const sorted = [...references].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const uploadedUrls: string[] = [];

    for (const ref of sorted) {
      if (signal?.aborted) throw new TaskCancelledError();
      let safeRef: { absPath: string; relPath: string; size: number };
      try {
        safeRef = await assertSafeProjectMediaReference(projectRoot, ref.path, {
          maxBytes: maxReferenceBytes,
        });
      } catch (error: unknown) {
        if (error instanceof SafeMediaRefError) {
          throw new GenerationPlatformHttpError({
            code: "generation-reference-invalid",
            message: error.message,
            httpStatus: error.httpStatus,
          });
        }
        throw error;
      }
      const bytes = await readFile(safeRef.absPath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (ref.sha256 && ref.sha256 !== sha256) {
        throw new GenerationPlatformHttpError({
          code: "generation-authorization-stale",
          message: `参考图内容已变化，与授权指纹不一致：${ref.path}`,
          httpStatus: 409,
        });
      }

      const cacheKey = `${ctx.canvasUrl.origin}:${sha256}`;
      const cachedUrl = uploadedAssetCache.get(cacheKey);
      if (cachedUrl) {
        uploadedUrls.push(cachedUrl);
        continue;
      }

      const fileName = path.basename(safeRef.absPath);
      const checkResp = await postCanvasJson<{ exists?: boolean; url?: string; cdnUrl?: string; assetUrl?: string }>(
        ctx,
        LIBTV_GENERATION_API_PATHS.thirdAssetCheck,
        {
          sha256,
          fileName,
          size: bytes.byteLength,
          ...(ctx.config.canvasId ? { projectUuid: ctx.config.canvasId } : {}),
        },
        "upload",
        signal,
      ).catch(() => null);

      const existingRemote = checkResp?.exists ? (checkResp.url ?? checkResp.cdnUrl ?? checkResp.assetUrl) : undefined;
      if (existingRemote) {
        uploadedAssetCache.set(cacheKey, existingRemote);
        uploadedUrls.push(existingRemote);
        continue;
      }

      const created = await postCanvasJson<LibTvUploadResult & { cdnUrl?: string; assetUrl?: string }>(
        ctx,
        LIBTV_GENERATION_API_PATHS.thirdAssetCreate,
        {
          fileName,
          mimeType: detectMimeByExtension(fileName),
          sha256,
          size: bytes.byteLength,
          contentBase64: bytes.toString("base64"),
          ...(ctx.config.canvasId ? { projectUuid: ctx.config.canvasId } : {}),
        },
        "upload",
        signal,
      );
      const createdUrl = created.url ?? created.cdnUrl ?? created.assetUrl ?? created.resourceMeta?.items?.[0]?.url;
      if (!createdUrl) {
        throw new GenerationPlatformHttpError({
          code: "generation-upload-failed",
          message: `参考图上传成功但平台未返回远端地址：${ref.path}`,
          httpStatus: 502,
        });
      }
      uploadedAssetCache.set(cacheKey, createdUrl);
      uploadedUrls.push(createdUrl);
    }

    return uploadedUrls;
  }

  function translateProgressSnapshot(
    progress: LibTvGenerationProgress | undefined,
    fallbackTaskId: string,
    baseSubmittedAt?: string,
    inputRef?: GenerationSubmitInput,
  ): GenerationJobSnapshot {
    const prev = jobs.get(fallbackTaskId);
    const submittedAt = baseSubmittedAt ?? prev?.snapshot.submittedAt ?? new Date(now()).toISOString();
    const idempotencyKey = inputRef?.idempotencyKey ?? prev?.snapshot.idempotencyKey;

    if (!progress) {
      return {
        platformTaskId: fallbackTaskId,
        platform: LIBTV_PLATFORM_ID,
        status: "unknown",
        submittedAt,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        message: "平台暂未返回任务进度，请使用「重查远端」再次确认。",
      };
    }

    const platformTaskId = progress.taskId?.trim() || fallbackTaskId;
    const rawCredits = extractActualCredits(progress);
    const actualCredits = rawCredits ?? prev?.snapshot.actualCredits;
    let status: GenerationJobStatus;
    let cdnUrl: string | undefined;
    let cdnUrls: string[] | undefined = prev?.cdnUrls;
    let message: string | undefined;

    if (progress.status === 2) {
      const urls = extractUrlsFromTaskResult(progress.taskResult);
      if (urls.length > 0) {
        cdnUrls = urls;
      }
      cdnUrl = urls[0] ?? prev?.snapshot.cdnUrl;
      if (cdnUrl) {
        status = "completed";
      } else {
        status = "unknown";
        message = "平台返回任务完成，但结果中缺少可下载直链，请使用「重查远端」确认。";
      }
    } else if (progress.status === 3) {
      const reason = redactSecrets(
        (typeof progress.errorMessage === "string" && progress.errorMessage.trim())
          ? progress.errorMessage.trim()
          : (typeof progress.taskResult === "string" && progress.taskResult.trim())
            ? progress.taskResult.trim().slice(0, 200)
            : "平台生成失败",
      );
      status = isBalanceInsufficientText(reason) ? "payment-failed" : "failed";
      message = reason;
    } else if (progress.status === 0 || (progress.status === 1 && (progress.progressPercent ?? 0) === 0)) {
      status = "queued";
    } else if (progress.status === 1) {
      status = "generating";
    } else {
      status = "unknown";
      message = `平台返回未知任务状态码（${String(progress.status)}），请稍后「重查远端」确认。`;
    }

    const snapshot: GenerationJobSnapshot = {
      platformTaskId,
      platform: LIBTV_PLATFORM_ID,
      status,
      ...(prev?.snapshot.scenario ? { scenario: prev.snapshot.scenario } : {}),
      submittedAt,
      ...(cdnUrl ? { cdnUrl } : {}),
      ...(actualCredits !== undefined ? { actualCredits } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(message ? { message } : {}),
    };

    if (prev) {
      prev.snapshot = snapshot;
      if (cdnUrls && cdnUrls.length > 0) prev.cdnUrls = cdnUrls;
    } else if (inputRef) {
      const tracked: LibTvTrackedJob = {
        snapshot,
        input: inputRef,
        ...(cdnUrls && cdnUrls.length > 0 ? { cdnUrls } : {}),
      };
      jobs.set(platformTaskId, tracked);
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, tracked);
    } else if (cdnUrls && cdnUrls.length > 0) {
      const tracked: LibTvTrackedJob = {
        snapshot,
        input: {
          category: "keyframe",
          objectId: platformTaskId,
          purpose: "poll",
          prompt: "",
        },
        cdnUrls,
      };
      jobs.set(platformTaskId, tracked);
    }
    if (cdnUrl && jobs.has(platformTaskId)) {
      byCdnUrl.set(cdnUrl, jobs.get(platformTaskId)!);
    }
    return { ...snapshot };
  }

  async function downloadVerifiedArtifact(
    cdnUrl: string,
    fileNameStem: string,
    signal?: AbortSignal,
  ): Promise<GenerationPlatformArtifact> {
    downloadCalls += 1;
    if (signal?.aborted) {
      throw new TaskCancelledError();
    }
    let optionalCreds: LibTvStoredCredentials | null = null;
    try {
      optionalCreds = options.getCredentials().credentials;
    } catch {
      optionalCreds = null;
    }
    const releaseRedaction = acquireCredentialsRedaction(optionalCreds);
    try {
      const cfg = options.getConfig();
      const validated = validateLibTvEndpointUrl(cdnUrl, {
        allowInsecureLocalHttp: cfg.allowInsecureLocalHttp,
        requireNoQueryOrHash: false,
      });
      if (!validated.ok) {
        throw new Error(`生成产物直链未通过安全校验：${validated.message}`);
      }

      const mediaFetch = createProviderFetch({
        baseUrl: validated.url.origin,
        timeoutMs: downloadTimeoutMs,
        maxResponseBytes: maxDownloadBytes,
        fetchImpl: options.fetchImpl,
        lookupImpl: options.lookupImpl,
        allowInsecureLocalHttp: cfg.allowInsecureLocalHttp,
      });
      let response: Response;
      try {
        response = await mediaFetch(validated.url.toString(), {
          method: "GET",
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw new TaskCancelledError();
        }
        throw new Error(safeNetworkMessage(error));
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`下载产物返回 HTTP ${response.status}`);
      }

      let arrayBuf: ArrayBuffer;
      try {
        arrayBuf = await response.arrayBuffer();
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw new TaskCancelledError();
        }
        throw new Error(safeNetworkMessage(error));
      }
      const content = Buffer.from(arrayBuf);
      if (content.byteLength === 0) {
        throw new Error("平台返回了空的生成文件（0 字节）。");
      }
      if (content.byteLength > maxDownloadBytes) {
        throw new Error(`生成文件超过 ${Math.round(maxDownloadBytes / (1024 * 1024))} MB 安全上限。`);
      }
      const contentType = response.headers.get("content-type");
      if (looksLikeNonMediaTextPayload(content, contentType)) {
        throw new Error("平台直链返回的不是有效的图片或视频媒体文件。");
      }
      const extension = inferDownloadExtension(content, contentType, cdnUrl);
      return {
        fileNameStem,
        extension,
        content,
        ...(contentType ? { contentType } : {}),
      };
    } finally {
      releaseRedaction();
    }
  }

  return {
    platformId: LIBTV_PLATFORM_ID,
    async submit(input, signal) {
      submitCalls += 1;
      if (signal?.aborted) {
        throw new TaskCancelledError();
      }
      if (input.idempotencyKey && byIdempotencyKey.has(input.idempotencyKey)) {
        duplicateIdempotencyCount += 1;
        return { ...byIdempotencyKey.get(input.idempotencyKey)!.snapshot };
      }

      const ctx = resolveContext();
      try {
      const imageUrls = await verifyAndUploadReferences(ctx, input.references ?? [], input.projectRoot, signal);

      const defaultKey = input.category === "video" ? "star-video2.5" : "lib-image-2.6-s";
      const modelKey = input.category === "video"
        ? resolveLegacyVideoModelKey(input.model ?? defaultKey)
        : (input.model ?? defaultKey);
      const catalogModel = findModelByKey(modelKey);
      const rawMode = normalizeLibTvModeType(input.modeType);
      const modeType = rawMode
        ?? (catalogModel?.modality === "image"
          ? getImageModeType(catalogModel as ImageCatalogModel, imageUrls.length)
          : catalogModel?.modality === "video"
            ? getDefaultVideoMode(
                catalogModel as VideoCatalogModel,
                imageUrls.length >= 2 ? "frames2video" : imageUrls.length === 1 ? "image2video" : null,
              )
            : input.category === "video"
              ? (imageUrls.length > 0 ? "image2video" : "text2video")
              : (imageUrls.length > 0 ? "image2image" : "text2image"));

      const rawDuration = input.duration !== undefined ? Number.parseFloat(input.duration) : undefined;
      const durationSeconds = rawDuration !== undefined && Number.isFinite(rawDuration) && rawDuration > 0
        ? Math.ceil(rawDuration)
        : undefined;
      const aspectRatioVal = normalizeCatalogEnumValue(
        catalogModel,
        modeType,
        ["ratio", "ratio_t2v", "aspectRatio", "ratio_auto"],
        input.aspect,
      );
      const resolutionVal = normalizeCatalogEnumValue(
        catalogModel,
        modeType,
        ["resolution", "resolution_txt"],
        input.resolution,
      );
      const qualityVal = normalizeCatalogEnumValue(
        catalogModel,
        modeType,
        ["quality", "quality_4k", "quality_high"],
        input.quality,
      );
      const rawDurTrimmed = input.duration?.trim().toLowerCase();
      const isAutoDur = rawDurTrimmed === "auto" || rawDurTrimmed === "0" || rawDurTrimmed === "0s";
      const sanitizedExtra: Record<string, unknown> = {};
      if (input.extraParams && typeof input.extraParams === "object" && !Array.isArray(input.extraParams)) {
        for (const [key, value] of Object.entries(input.extraParams)) {
          if (
            key.startsWith("__")
            || key === "constructor"
            || key === "prototype"
            || key === "__proto__"
            || value === undefined
          ) {
            continue;
          }
          sanitizedExtra[key] = value;
        }
      }
      const rawSettings: Record<string, unknown> = {
        ...sanitizedExtra,
        count: input.count ?? 1,
        ...(aspectRatioVal !== undefined
          ? {
              ratio: aspectRatioVal,
              ratio_t2v: aspectRatioVal,
              aspectRatio: aspectRatioVal,
              ...(aspectRatioVal === "adaptive" || aspectRatioVal === "auto" ? { ratio_auto: "adaptive" } : {}),
            }
          : {}),
        ...(resolutionVal !== undefined
          ? {
              resolution: resolutionVal,
              resolution_txt: resolutionVal,
            }
          : {}),
        ...(qualityVal !== undefined
          ? {
              quality: qualityVal,
              quality_4k: qualityVal,
              quality_high: qualityVal,
            }
          : {}),
        ...(isAutoDur
          ? { duration_auto: 0 }
          : durationSeconds !== undefined
            ? {
                duration: durationSeconds,
                duration_10: durationSeconds,
              }
            : {}),
      };
      const normalizedSettings = buildNormalizedParams(catalogModel, modeType, rawSettings, null, {
        hasVideoRef: false,
      });

      const providerVendor = catalogModel?.vendor?.toLowerCase()
        ?? modelKey.split("-")[0]?.toLowerCase()
        ?? "libtv";
      const canvasId = input.canvasId ?? ctx.config.canvasId ?? undefined;
      const requestBody: Record<string, unknown> = {
        params: {
          prompt: input.prompt,
          model: modelKey,
          count: normalizedSettings.count ?? input.count ?? 1,
          modeType,
          ...normalizedSettings,
          textList: [],
          imageList: imageUrls,
          videoList: [],
          audioList: [],
        },
        metadata: {
          object_id: input.objectId,
          purpose: input.purpose,
          node_id: `${input.objectId}_${input.purpose}`,
          ...(canvasId ? { project_id: canvasId } : {}),
        },
        provider: providerVendor,
        model: modelKey,
        taskType: input.category === "video" ? "video" : "image",
        requestId: input.idempotencyKey ?? randomUUID(),
      };

      const result = await postCanvasJson<LibTvGenerationResult & { actualCredits?: number }>(
        ctx,
        LIBTV_GENERATION_API_PATHS.generationCreate,
        requestBody,
        "submit",
        signal,
      );
      const platformTaskId = typeof result?.taskId === "string" && result.taskId.trim().length > 0
        ? result.taskId.trim()
        : "";
      if (!platformTaskId) {
        throw new GenerationPlatformHttpError({
          code: "generation-submission-uncertain",
          message: "LibTV 下单未返回任务编号，请使用「重查远端」按原幂等键确认结果。",
          httpStatus: 502,
          uncertainSubmission: true,
        });
      }

      const submittedAt = new Date(now()).toISOString();
      // 严禁在 submit() 时把 estimatedCredits 写入 actualCredits；actualCredits 只能由轮询或服务端明确实际扣费返回填充
      const snapshot: GenerationJobSnapshot = {
        platformTaskId,
        platform: LIBTV_PLATFORM_ID,
        status: "queued",
        ...(input.scenario ? { scenario: input.scenario } : {}),
        submittedAt,
        ...(result.actualCredits !== undefined ? { actualCredits: result.actualCredits } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      };
      const tracked: LibTvTrackedJob = { snapshot, input };
      jobs.set(platformTaskId, tracked);
      if (input.idempotencyKey) {
        byIdempotencyKey.set(input.idempotencyKey, tracked);
      }
      return { ...snapshot };
      } finally {
        ctx.releaseRedaction();
      }
    },

    async poll(platformTaskId, signal) {
      pollCalls += 1;
      const ctx = resolveContext();
      try {
      let lastError: unknown;
      for (let attempt = 0; attempt <= pollTransientRetries; attempt += 1) {
        try {
          const data = await postCanvasJson<{ progresses?: LibTvGenerationProgress[] }>(
            ctx,
            LIBTV_GENERATION_API_PATHS.generationProgress,
            { taskIds: [platformTaskId] },
            "poll",
            signal,
          );
          const exactProgress = data?.progresses?.find((item) => item.taskId === platformTaskId);
          const firstProgress = data?.progresses?.[0];
          const progress =
            exactProgress
            ?? (firstProgress && (!firstProgress.taskId || firstProgress.taskId === platformTaskId) ? firstProgress : undefined);
          return translateProgressSnapshot(progress, platformTaskId);
        } catch (error: unknown) {
          lastError = error;
          if (error instanceof TaskCancelledError || signal?.aborted) {
            throw error;
          }
          if (error instanceof GenerationPlatformHttpError && (error.httpStatus === 401 || error.httpStatus === 403)) {
            throw error;
          }
          if (
            error instanceof GenerationPlatformHttpError
            && (error.httpStatus === 429
              || error.httpStatus === 503
              || error.httpStatus >= 500
              || error.httpStatus === 0
              || error.platformCode === 1303)
            && attempt < pollTransientRetries
          ) {
            const waitMs = Math.min(error.retryAfterMs ?? 500, 3000);
            await new Promise<void>((resolve, reject) => {
              if (signal?.aborted) {
                reject(new TaskCancelledError());
                return;
              }
              const onAbort = () => {
                clearTimeout(timer);
                reject(new TaskCancelledError());
              };
              const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              }, waitMs);
              signal?.addEventListener("abort", onAbort, { once: true });
            });
            continue;
          }
          break;
        }
      }
      throw lastError;
      } finally {
        ctx.releaseRedaction();
      }
    },

    async lookupByIdempotencyKey(idempotencyKey, signal) {
      lookupCalls += 1;
      const tracked = byIdempotencyKey.get(idempotencyKey);
      if (tracked) {
        const snapshot = await this.poll(tracked.snapshot.platformTaskId, signal);
        return { found: true, snapshot };
      }
      const ctx = resolveContext();
      try {
        const data = await postCanvasJson<{ progresses?: LibTvGenerationProgress[] }>(
          ctx,
          LIBTV_GENERATION_API_PATHS.generationProgress,
          { taskIds: [], requestId: idempotencyKey },
          "poll",
          signal,
        );
        const progress = data?.progresses?.[0];
        if (progress?.taskId) {
          const snapshot = translateProgressSnapshot(progress, progress.taskId);
          return { found: true, snapshot: { ...snapshot, idempotencyKey } };
        }
        return { found: false };
      } finally {
        ctx.releaseRedaction();
      }
    },

    async downloadAll(platformTaskId, signal) {
      const tracked = jobs.get(platformTaskId);
      const snapshot = tracked?.snapshot ?? (await this.poll(platformTaskId, signal));
      const latestTracked = jobs.get(platformTaskId);
      const urls =
        latestTracked?.cdnUrls && latestTracked.cdnUrls.length > 0
          ? latestTracked.cdnUrls
          : snapshot.cdnUrl
            ? [snapshot.cdnUrl]
            : [];
      if (snapshot.status !== "completed" || urls.length === 0) {
        throw new Error(`平台任务尚未出图完成，无法下载：${platformTaskId}（当前状态 ${snapshot.status}）`);
      }
      const stem = latestTracked ? `${latestTracked.input.objectId}_${latestTracked.input.purpose}` : platformTaskId;
      const artifacts: GenerationPlatformArtifact[] = [];
      for (const url of urls) {
        artifacts.push(await downloadVerifiedArtifact(url, stem, signal));
      }
      return artifacts;
    },

    async download(platformTaskId, signal) {
      const all = await this.downloadAll(platformTaskId, signal);
      return all[0]!;
    },

    async downloadFromUrl(cdnUrl, signal) {
      const tracked = byCdnUrl.get(cdnUrl);
      const stem = tracked ? `${tracked.input.objectId}_${tracked.input.purpose}` : `libtv_${randomUUID().slice(0, 8)}`;
      return downloadVerifiedArtifact(cdnUrl, stem, signal);
    },

    listJobs() {
      return [...jobs.values()].map((item) => ({ ...item.snapshot }));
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
