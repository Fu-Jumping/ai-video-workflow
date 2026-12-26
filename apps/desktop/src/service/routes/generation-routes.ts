// 暗房选片、参考图库、任务历史与扩展槽位统一 HTTP 路由。
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { importBatchMediaFiles, ingestMediaFiles, normalizeSafeIngestSourceUrl } from "cranefilm/lib/media-ingest";
import {
  resolveGenerationExtension,
  type GenerationExtensionContext,
  type GenerationSlotModality,
} from "../extensions/generation-slot.js";
import { CorruptDreaminaBindingsError } from "../extensions/dreamina-bindings.js";
import { RELEASABLE_PRE_ENQUEUE_ERROR_CODES } from "../extensions/extension-registry.js";
import { redactSecrets } from "../log/secret-redactor.js";
import { testLibTvConnection } from "../settings/libtv-connection.js";
import { checkVideoDuration, VIDEO_MODEL_OPTIONS } from "../project/model-duration.js";
import {
  mediaDefectsUpdateSchema,
  mediaVariantToggleSchema,
  toggleMediaVariant,
  updateCandidateDefects,
} from "../project/media-review.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { filterAssembledTouchedPaths } from "../project/keyframe-source-sync.js";
import { notOpenError } from "../project/session.js";
import { buildGenerationCatalog, buildGenerationPickingQueue } from "../project/generation-catalog.js";
import {
  adoptReferenceAsSetting,
  readSettingMediaChain,
  type SettingMediaKind,
} from "../project/setting-media.js";
import { assignReferenceToTarget } from "../references/assign.js";
import { cropReferenceImage } from "../references/crop.js";
import {
  SafeMediaRefError,
  UNC_OR_DEVICE_PATH_PREFIX_PATTERN,
  verifyNoSymlinkInsideRoot,
} from "../references/safe-media-ref.js";
import {
  checkModelSwitchCompatibility,
  previewFreeformOrder,
} from "../references/freeform-gen.js";
import {
  CorruptReferencesIndexError,
  cleanOrphanReferences,
  importReferenceAsset,
  importReferenceDocuments,
  listReferences,
  promoteAttachmentToLibrary,
  readReferenceImageDataUrl,
  updateReferenceMetadata,
} from "../references/library.js";
import { listSafeTrash, pruneSafeTrash, restoreFileFromSafeTrash } from "../references/trash.js";
import { relinkMissingReferencesFromFolder, relinkSingleReference } from "../references/relink.js";
import type { ReferenceFilterTab } from "../references/types.js";
import {
  createResponseAbortController,
  readEmptyJsonObjectBody,
  readParsedJsonBody,
  TASK_CANCEL_PATTERN,
  TASK_ITEM_PATTERN,
  withLargeUploadSlot,
  writeInvalidInput,
  writeJson,
  writeReadonlyBlocked,
  type RouteContext,
} from "./types.js";

const TASK_ACTION_PATTERN = /^\/api\/tasks\/([^/]+)\/(redownload|recheck-remote|retry-failed|manage)$/u;
/** Base64 图片上传/裁切端点专用请求体上限（44 MB，兼容常规 1080p/2K/4K PNG/JPEG/WEBP）。 */
const MAX_IMAGE_UPLOAD_BODY_BYTES = 44_000_000;
const MAX_BASE64_IMAGE_CHARS = 42_000_000;
const REF_ITEM_DATA_URL_PATTERN = /^\/api\/project\/references\/([^/]+)\/data-url$/u;
const REF_ITEM_ACTION_PATTERN = /^\/api\/project\/references\/([^/]+)\/(crop|meta|relink)$/u;

const SETTING_KINDS = ["foundation", "state", "angle", "scene-foundation", "prop", "style"] as const;
const INTENT_ENUM = ["character", "outfit", "scene_mood", "object_shape", "composition", "color_style"] as const;
const SUBTYPE_ENUM = ["face_only", "full_outfit"] as const;
const STRENGTH_ENUM = ["light", "balanced", "strict"] as const;
const GENERATION_CATEGORY_ENUM = ["character", "scene", "prop", "style", "keyframe", "video"] as const;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

const optionalSecretStringSchema = z
  .string()
  .max(4096, "凭据字段长度超出上限")
  .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "凭据字段包含非法控制字符")
  .optional();

const optionalNullableSafeStringSchema = z
  .union([
    z.null(),
    z
      .string()
      .max(4096, "字段长度超出上限")
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "字段包含非法控制字符"),
  ])
  .optional();

const dreaminaAuthWaitSchema = z
  .object({
    deviceCode: z
      .string()
      .trim()
      .min(1, "deviceCode 不能为空")
      .max(512, "deviceCode 长度超出上限")
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "deviceCode 包含非法控制字符"),
    timeoutSeconds: z.number().int().min(1).max(300).optional(),
  })
  .strict();

const dreaminaAuthCancelSchema = z
  .object({
    deviceCode: z
      .string()
      .trim()
      .min(1, "deviceCode 不能为空")
      .max(512, "deviceCode 长度超出上限")
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "deviceCode 包含非法控制字符")
      .optional(),
  })
  .strict();

const dreaminaCanvasBindSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      title: z
        .string()
        .trim()
        .max(200, "画布标题不能超过 200 个字符")
        .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "画布标题包含非法控制字符")
        .refine((value) => !value.startsWith("-"), "画布标题不能以 '-' 开头")
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("bind"),
      projectId: z
        .string()
        .trim()
        .min(1, "projectId 不能为空")
        .max(200, "projectId 长度超出上限")
        .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "projectId 包含非法控制字符"),
      title: z
        .string()
        .trim()
        .max(200, "画布标题不能超过 200 个字符")
        .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "画布标题包含非法控制字符")
        .refine((value) => !value.startsWith("-"), "画布标题不能以 '-' 开头")
        .optional(),
      webUrl: z
        .union([
          z.null(),
          z
            .string()
            .trim()
            .max(1000, "画布链接长度超出上限")
            .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "画布链接包含非法控制字符"),
        ])
        .optional(),
    })
    .strict(),
]);

const libtvCredentialsSchema = z
  .object({
    platform: z.literal("libtv").optional(),
    usertoken: optionalSecretStringSchema,
    token: optionalSecretStringSchema,
    useruuid: optionalSecretStringSchema,
    webid: optionalSecretStringSchema,
    activeAccountId: z.union([z.number().int().positive(), z.string().trim().regex(/^\d+$/u), z.null()]).optional(),
    accessKey: optionalSecretStringSchema,
    secretKey: optionalSecretStringSchema,
  })
  .strict();

const libtvTestConnectionSchema = z
  .object({
    platform: z.literal("libtv").optional(),
    accountBaseUrl: optionalNullableSafeStringSchema,
    canvasBaseUrl: optionalNullableSafeStringSchema,
    canvasId: optionalNullableSafeStringSchema,
    allowInsecureLocalHttp: z.boolean().optional(),
    usertoken: optionalNullableSafeStringSchema,
    token: optionalNullableSafeStringSchema,
    useruuid: optionalNullableSafeStringSchema,
    webid: optionalNullableSafeStringSchema,
    activeAccountId: z.union([z.number().int().positive(), z.string().trim().regex(/^\d+$/u), z.null()]).optional(),
    accessKey: optionalNullableSafeStringSchema,
    secretKey: optionalNullableSafeStringSchema,
  })
  .strict();

const extensionReferenceSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1, "参考图路径不能为空")
      .max(600, "参考图路径长度超出上限")
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "参考图路径包含非法控制字符"),
    sha256: z.string().trim().max(128).optional(),
    version: z.string().trim().max(64).optional(),
    label: z
      .string()
      .trim()
      .max(200)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "参考图标签包含非法控制字符")
      .optional(),
    intent: z.string().trim().max(64).optional(),
    strength: z.string().trim().max(64).optional(),
    referenceId: z.string().trim().max(128).optional(),
    cropId: z.string().trim().max(128).optional(),
  })
  .strict();

const generationQuoteFields = {
  modality: z.enum(["image", "video"]),
  category: z.enum(GENERATION_CATEGORY_ENUM),
  objectId: z
    .string()
    .trim()
    .min(1, "objectId 不能为空")
    .max(200, "objectId 长度超出上限")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "objectId 包含非法控制字符"),
  purpose: z
    .string()
    .trim()
    .min(1, "purpose 不能为空")
    .max(200, "purpose 长度超出上限")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "purpose 包含非法控制字符"),
  prompt: z
    .string()
    .trim()
    .min(1, "提示词不能为空")
    .max(16_000, "提示词长度超出上限")
    .refine((value) => !value.includes("\0"), "提示词不能包含空字符"),
  title: z
    .string()
    .trim()
    .max(200, "标题不能超过 200 个字符")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "标题包含非法控制字符")
    .optional(),
  modelKey: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "modelKey 包含非法控制字符")
    .optional(),
  modeType: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "modeType 包含非法控制字符")
    .optional(),
  aspect: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "aspect 包含非法控制字符")
    .optional(),
  resolution: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "resolution 包含非法控制字符")
    .optional(),
  duration: z
    .union([
      z
        .string()
        .trim()
        .min(1)
        .max(32)
        .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "duration 包含非法控制字符"),
      z.number().positive().max(600),
    ])
    .optional(),
  count: z.number().int().min(1).max(8).optional(),
  canvasId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "canvasId 包含非法控制字符")
    .optional(),
  targetOutputDir: z.literal("assets/library/drafts").optional(),
  references: z.array(extensionReferenceSchema).max(20).optional(),
};

const generationQuoteSchema = z.object(generationQuoteFields).strict();

const generationDispatchSchema = z
  .object({
    ...generationQuoteFields,
    authorized: z.boolean(),
    authorizedBy: z
      .string()
      .trim()
      .max(120, "授权人长度不能超过 120 个字符")
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "授权人包含非法控制字符"),
    approvedCreditCeiling: z.number().finite().min(0).optional(),
    quoteId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "quoteId 包含非法控制字符")
      .optional(),
    draftNodeId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "draftNodeId 包含非法控制字符")
      .optional(),
    requiresConfirmation: z.boolean().optional(),
    estimatedCredits: z.number().finite().min(0).optional(),
    canvasWebUrl: z
      .union([
        z.null(),
        z
          .string()
          .trim()
          .max(1000)
          .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "canvasWebUrl 包含非法控制字符"),
      ])
      .optional(),
    skipKeyframeGate: z.boolean().optional(),
  })
  .strict();

const EXACT_GENERATION_METHODS: Readonly<Record<string, readonly string[]>> = {
  "/api/project/overview-dashboard": ["GET", "HEAD"],
  "/api/project/auto-health-check": ["POST"],
  "/api/project/config": ["GET", "HEAD", "PUT"],
  "/api/project/config/reset-overrides": ["POST"],
  "/api/extensions/generation/status": ["GET", "HEAD"],
  "/api/extensions/generation/models": ["GET", "HEAD"],
  "/api/extensions/generation/dreamina/auth": ["GET", "HEAD"],
  "/api/extensions/generation/dreamina/auth/start": ["POST"],
  "/api/extensions/generation/dreamina/auth/wait": ["POST"],
  "/api/extensions/generation/dreamina/auth/cancel": ["POST"],
  "/api/extensions/generation/dreamina/canvas": ["GET", "HEAD"],
  "/api/extensions/generation/dreamina/canvas/bind": ["POST"],
  "/api/extensions/generation/libtv/credentials": ["POST"],
  "/api/extensions/generation/libtv/credentials/clear": ["POST"],
  "/api/extensions/generation/libtv/test-connection": ["POST"],
  "/api/extensions/generation/quote": ["POST"],
  "/api/extensions/generation/dispatch": ["POST"],
  "/api/generation/platform-status": ["GET", "HEAD"],
  "/api/generation/catalog": ["GET", "HEAD"],
  "/api/generation/picking-queue": ["GET", "HEAD"],
  "/api/media/variants/toggle": ["POST"],
  "/api/media/defects": ["POST"],
  "/api/media/ingest": ["POST"],
  "/api/generation/duration-check": ["POST"],
  "/api/generation/ledger": ["GET", "HEAD"],
  "/api/generation/ledger/export": ["GET", "HEAD"],
  "/api/health-check": ["POST"],
  "/api/tasks": ["GET", "HEAD"],
  "/api/task-history": ["GET", "HEAD"],
  "/api/task-history/clear": ["POST"],
  "/api/project/setting-media": ["GET", "HEAD"],
  "/api/project/setting-media/adopt": ["POST"],
  "/api/project/references": ["GET", "HEAD"],
  "/api/project/references/import": ["POST"],
  "/api/project/references/import-doc": ["POST"],
  "/api/project/references/promote": ["POST"],
  "/api/project/references/relink-batch": ["POST"],
  "/api/project/references/clean-orphans": ["POST"],
  "/api/project/references/trash": ["GET", "HEAD"],
  "/api/project/references/trash/restore": ["POST"],
  "/api/project/references/trash/prune": ["POST"],
  "/api/project/references/assign": ["POST"],
  "/api/project/references/order-preview": ["POST"],
  "/api/project/references/model-switch-check": ["POST"],
};

export function generationMethods(pathname: string): readonly string[] | undefined {
  const exact = EXACT_GENERATION_METHODS[pathname];
  if (exact !== undefined) return exact;
  if (REF_ITEM_DATA_URL_PATTERN.test(pathname)) {
    return ["GET", "HEAD"];
  }
  if (
    TASK_ACTION_PATTERN.test(pathname)
    || REF_ITEM_ACTION_PATTERN.test(pathname)
  ) {
    return ["POST"];
  }
  return undefined;
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function normalizeFailureEnvelope(resObj: {
  ok: false;
  code?: string;
  message?: string;
  error?: { code: string; message: string };
}) {
  return {
    ok: false as const,
    error: resObj.error ?? {
      code: resObj.code ?? "request-failed",
      message: resObj.message ?? "请求未能完成。",
    },
  };
}

const BAD_REQUEST_REFERENCE_ERROR_CODES = new Set([
  "assign-unsupported-media",
  "crop-unsupported-media",
  "relink-unsupported-media",
  "invalid-source-url",
]);

function writeReferenceOutcome(
  res: RouteContext["res"],
  resObj: { ok: true; [key: string]: unknown } | { ok: false; code?: string; message?: string; error?: { code: string; message: string } },
  dataOverride?: unknown,
): void {
  if (resObj.ok) {
    writeJson(res, 200, { ok: true, data: dataOverride === undefined ? resObj : dataOverride });
    return;
  }
  const envelope = normalizeFailureEnvelope(resObj);
  const status =
    envelope.error.code === "references-index-corrupt"
      ? 409
      : BAD_REQUEST_REFERENCE_ERROR_CODES.has(envelope.error.code)
        ? 400
        : 200;
  writeJson(res, status, envelope);
}

const activeDreaminaAuthWaits = new WeakMap<RouteContext["session"], Map<string, Set<AbortController>>>();

function registerDreaminaAuthWaitController(
  session: RouteContext["session"],
  deviceCode: string,
  controller: AbortController,
): void {
  let byDevice = activeDreaminaAuthWaits.get(session);
  if (!byDevice) {
    byDevice = new Map();
    activeDreaminaAuthWaits.set(session, byDevice);
  }
  let set = byDevice.get(deviceCode);
  if (!set) {
    set = new Set();
    byDevice.set(deviceCode, set);
  }
  set.add(controller);
}

function unregisterDreaminaAuthWaitController(
  session: RouteContext["session"],
  deviceCode: string,
  controller: AbortController,
): void {
  const byDevice = activeDreaminaAuthWaits.get(session);
  const set = byDevice?.get(deviceCode);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) {
    byDevice?.delete(deviceCode);
  }
}

function cancelDreaminaAuthWaitControllers(session: RouteContext["session"], deviceCode?: string): number {
  const byDevice = activeDreaminaAuthWaits.get(session);
  if (!byDevice) return 0;
  let cancelled = 0;
  if (deviceCode !== undefined) {
    const set = byDevice.get(deviceCode);
    if (set) {
      for (const controller of set) {
        if (!controller.signal.aborted) {
          controller.abort();
          cancelled += 1;
        }
      }
      byDevice.delete(deviceCode);
    }
    return cancelled;
  }
  for (const [, set] of byDevice) {
    for (const controller of set) {
      if (!controller.signal.aborted) {
        controller.abort();
        cancelled += 1;
      }
    }
  }
  byDevice.clear();
  return cancelled;
}

function writeDreaminaExtensionDisabled(res: RouteContext["res"]): void {
  writeJson(res, 403, {
    ok: false,
    error: {
      code: "generation-extension-disabled",
      message: "当前未启用生成扩展，已拒绝访问即梦扩展接口。",
    },
  });
}

function maskOpaqueId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "****";
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-3)}`;
}

function normalizeDurationParam(raw: string | number | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return String(raw);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function buildExtensionStatusData(session: RouteContext["session"], signal?: AbortSignal) {
  const ext = resolveGenerationExtension(session.generationExtension.provider);
  const projectRoot = session.dataSource?.snapshot.projectRoot ?? null;
  let bindingsCorruptMessage: string | null = null;
  let extStatus: Awaited<ReturnType<typeof ext.getPlatformStatus>>;
  try {
    extStatus = await ext.getPlatformStatus(signal);
  } catch (error: unknown) {
    if (error instanceof CorruptDreaminaBindingsError) {
      bindingsCorruptMessage = error.message;
      const activeId = session.generationExtension.getActiveProviderId() ?? "dreamina";
      extStatus = {
        mounted: true,
        available: false,
        providerId: activeId,
        displayName: activeId === "dreamina" ? "即梦（Dreamina）" : activeId,
        statusMessage: error.message,
        authRequired: false,
        accountLabel: null,
        cliVersion: null,
        canvasId: null,
        canvasWebUrl: null,
      };
    } else {
      throw error;
    }
  }
  const isDreamina = extStatus.mounted && extStatus.providerId === "dreamina";
  const isLibTv = extStatus.mounted && extStatus.providerId === "libtv";
  // 严格按 providerId 隔离：绝不把即梦画布绑定信息读取或透传给 Disabled / LibTV / Mock 状态
  let boundCanvas: Awaited<ReturnType<ReturnType<typeof session.generationExtension.getDreaminaPlatform>["getProjectCanvas"]>> = null;
  if (isDreamina && projectRoot !== null && bindingsCorruptMessage === null) {
    try {
      boundCanvas = await session.generationExtension.getDreaminaPlatform().getProjectCanvas(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptDreaminaBindingsError) {
        bindingsCorruptMessage = error.message;
      } else {
        throw error;
      }
    }
  }

  const dreaminaInstalled = isDreamina
    ? Boolean(
        extStatus.available
        || extStatus.authRequired
        || (typeof extStatus.cliVersion === "string" && extStatus.cliVersion.length > 0),
      )
    : false;
  const dreaminaVersion = isDreamina ? (extStatus.cliVersion ?? null) : null;
  const dreaminaLoggedIn = isDreamina && extStatus.available === true;
  const dreaminaAccountLabel = isDreamina && extStatus.accountLabel ? redactSecrets(extStatus.accountLabel) : null;

  const canvas = isDreamina
    ? (boundCanvas !== null
      ? {
          projectId: boundCanvas.canvasId,
          canvasId: boundCanvas.canvasId,
          title: boundCanvas.title,
          webUrl: boundCanvas.webUrl,
          boundAt: boundCanvas.boundAt,
          updatedAt: boundCanvas.updatedAt,
        }
      : extStatus.canvasId
        ? {
            projectId: extStatus.canvasId,
            canvasId: extStatus.canvasId,
            title: extStatus.displayName,
            webUrl: extStatus.canvasWebUrl ?? null,
          }
        : null)
    : null;

  return {
    mounted: extStatus.mounted,
    available: extStatus.available,
    providerId: extStatus.providerId,
    displayName: extStatus.displayName,
    statusMessage: bindingsCorruptMessage
      ? `${redactSecrets(extStatus.statusMessage)}（${redactSecrets(bindingsCorruptMessage)}）`
      : redactSecrets(extStatus.statusMessage),
    ...(bindingsCorruptMessage ? { bindingsCorrupt: true } : {}),
    authRequired: extStatus.authRequired ?? false,
    accountLabel: extStatus.accountLabel ? redactSecrets(extStatus.accountLabel) : null,
    cliVersion: extStatus.cliVersion ?? null,
    canvasId: isDreamina ? (extStatus.canvasId ?? canvas?.projectId ?? null) : isLibTv ? (extStatus.canvasId ?? null) : null,
    canvasWebUrl: isDreamina ? (extStatus.canvasWebUrl ?? canvas?.webUrl ?? null) : null,
    ...(extStatus.capabilities ? { capabilities: extStatus.capabilities } : {}),
    dreaminaInstalled,
    dreaminaVersion,
    dreaminaLoggedIn,
    dreaminaAccountLabel,
    canvas,
  };
}

export async function handleGenerationRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, pathname, session } = ctx;

  if (pathname === "/api/extensions/generation/status") {
    const responseAbort = createResponseAbortController(res);
    try {
      const status = await buildExtensionStatusData(session, responseAbort.signal);
      writeJson(res, 200, { ok: true, data: status });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/generation/platform-status") {
    const responseAbort = createResponseAbortController(res);
    try {
      const status = await buildExtensionStatusData(session, responseAbort.signal);
      const isLibTv = status.mounted && status.providerId === "libtv";
      const isDreamina = status.mounted && status.providerId === "dreamina";
      const activePlatform = isDreamina ? "dreamina" : isLibTv ? "libtv" : "mock";
      const effectivePlatform = isDreamina
        ? "dreamina"
        : isLibTv && status.available
          ? "libtv"
          : "mock";
      writeJson(res, 200, {
        ok: true,
        data: {
          ...status,
          activePlatform,
          effectivePlatform,
          libtvReady: isLibTv && status.available,
          dreaminaReady: isDreamina && status.available,
          configured: status.mounted,
          message: status.statusMessage,
        },
      });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/extensions/generation/models") {
    const unknownKeys = [...url.searchParams.keys()].filter((key) => key !== "modality");
    if (unknownKeys.length > 0 || url.searchParams.getAll("modality").length > 1) {
      writeInvalidInput(res, "模型列表查询仅支持单个 modality 参数（image 或 video）。");
      return true;
    }
    const rawModality = url.searchParams.get("modality") ?? "image";
    if (rawModality !== "image" && rawModality !== "video") {
      writeInvalidInput(res, "modality 仅支持 image 或 video。");
      return true;
    }
    const modality: GenerationSlotModality = rawModality;
    const ext = resolveGenerationExtension(session.generationExtension.provider);
    if (ext.id === "unmounted") {
      writeJson(res, 200, {
        ok: true,
        data: {
          mounted: false,
          providerId: null,
          modality,
          items: [],
          message: "当前未挂载内置生图/生视频扩展，请先在应用设置中启用生成扩展。",
        },
      });
      return true;
    }
    const responseAbort = createResponseAbortController(res);
    let rawItems: ReadonlyArray<{
      key: string;
      name: string;
      maxRefs: number;
      modes?: string[];
      ratios?: string[];
      resolutions?: string[];
      durations?: number[];
    }>;
    try {
      rawItems = typeof ext.listModelConfigs === "function"
        ? await ext.listModelConfigs(modality, responseAbort.signal)
        : [];
    } finally {
      responseAbort.dispose();
    }
    const items = rawItems.map((item) => ({
      key: item.key,
      name: item.name,
      maxRefs: item.maxRefs,
      modes: [...(item.modes ?? [])],
      ratios: [...(item.ratios ?? [])],
      resolutions: [...(item.resolutions ?? [])],
      durations: [...(item.durations ?? [])],
    }));
    writeJson(res, 200, {
      ok: true,
      data: {
        mounted: true,
        providerId: ext.id,
        modality,
        items,
        message:
          items.length > 0
            ? `已加载 ${items.length} 个${modality === "video" ? "视频" : "图像"}模型配置。`
            : "当前扩展未返回可用模型配置。",
      },
    });
    return true;
  }

  if (pathname === "/api/extensions/generation/dreamina/auth") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    const responseAbort = createResponseAbortController(res);
    try {
      const auth = await session.generationExtension.getDreaminaPlatform().getAuthStatus(responseAbort.signal);
      writeJson(res, 200, {
        ok: true,
        data: {
          installed: auth.cliAvailable,
          cliAvailable: auth.cliAvailable,
          cliVersion: auth.cliVersion,
          version: auth.cliVersion,
          loggedIn: auth.authenticated,
          authenticated: auth.authenticated,
          authRequired: auth.authRequired,
          accountLabel: auth.accountLabel ? redactSecrets(auth.accountLabel) : null,
          accountIdMasked: maskOpaqueId(auth.accountId),
          membership: auth.membership ? redactSecrets(auth.membership) : null,
          credits: auth.credits ?? null,
          ...(auth.code ? { code: auth.code } : {}),
          message: redactSecrets(auth.message),
        },
      });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/extensions/generation/dreamina/auth/start") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    if ((await readEmptyJsonObjectBody(req, res, "/api/extensions/generation/dreamina/auth/start")) === false) {
      return true;
    }
    const responseAbort = createResponseAbortController(res);
    try {
      const challenge = await session.generationExtension.getDreaminaPlatform().startLogin(responseAbort.signal);
      writeJson(res, 200, {
        ok: true,
        data: {
          status: challenge.status,
          ...(challenge.verificationUriComplete ? { verificationUriComplete: challenge.verificationUriComplete } : {}),
          ...(challenge.verificationUri ? { verificationUri: challenge.verificationUri } : {}),
          ...(challenge.userCode ? { userCode: challenge.userCode } : {}),
          ...(challenge.deviceCode ? { deviceCode: challenge.deviceCode } : {}),
          ...(challenge.expiresInSeconds !== undefined ? { expiresIn: challenge.expiresInSeconds } : {}),
          ...(challenge.code ? { code: challenge.code } : {}),
          message: redactSecrets(challenge.message),
        },
      });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/extensions/generation/dreamina/auth/wait") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = dreaminaAuthWaitSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `等待即梦授权入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const abortController = new AbortController();
    registerDreaminaAuthWaitController(session, parsed.data.deviceCode, abortController);
    const onResClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onResClose);
    if (res.destroyed) {
      abortController.abort();
    }
    try {
      const waited = await session.generationExtension.getDreaminaPlatform().waitLogin({
        deviceCode: parsed.data.deviceCode,
        ...(parsed.data.timeoutSeconds === undefined ? {} : { timeoutSeconds: parsed.data.timeoutSeconds }),
        signal: abortController.signal,
      });
      if (res.writableEnded || res.destroyed) {
        return true;
      }
      writeJson(res, 200, {
        ok: true,
        data: {
          status: waited.status,
          ...(waited.accountLabel !== undefined
            ? { accountLabel: waited.accountLabel ? redactSecrets(waited.accountLabel) : null }
            : {}),
          ...(waited.code ? { code: waited.code } : {}),
          message: redactSecrets(waited.message),
        },
      });
      return true;
    } finally {
      res.off("close", onResClose);
      unregisterDreaminaAuthWaitController(session, parsed.data.deviceCode, abortController);
    }
  }

  if (pathname === "/api/extensions/generation/dreamina/auth/cancel") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const rawBody = read.body === undefined || read.body === null ? {} : read.body;
    const parsed = dreaminaAuthCancelSchema.safeParse(rawBody);
    if (!parsed.success) {
      writeInvalidInput(res, `取消即梦授权入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const cancelled = cancelDreaminaAuthWaitControllers(session, parsed.data.deviceCode);
    writeJson(res, 200, {
      ok: true,
      data: {
        cancelled,
      },
    });
    return true;
  }

  if (pathname === "/api/extensions/generation/dreamina/canvas") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    const unknownKeys = [...url.searchParams.keys()].filter((key) => key !== "includeList");
    if (unknownKeys.length > 0 || url.searchParams.getAll("includeList").length > 1) {
      writeInvalidInput(res, "画布查询仅支持 includeList 参数（0 或 1）。");
      return true;
    }
    const rawIncludeList = url.searchParams.get("includeList");
    if (
      rawIncludeList !== null
      && rawIncludeList !== "1"
      && rawIncludeList !== "0"
      && rawIncludeList !== "true"
      && rawIncludeList !== "false"
    ) {
      writeInvalidInput(res, "includeList 参数仅支持 1/0/true/false。");
      return true;
    }
    const includeList = rawIncludeList === "1" || rawIncludeList === "true";
    const dreamina = session.generationExtension.getDreaminaPlatform();
    const projectRoot = session.dataSource?.snapshot.projectRoot ?? null;
    let bound: Awaited<ReturnType<typeof dreamina.getProjectCanvas>> = null;
    try {
      bound = projectRoot !== null ? await dreamina.getProjectCanvas(projectRoot) : null;
    } catch (error: unknown) {
      if (error instanceof CorruptDreaminaBindingsError) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: error.code,
            message: redactSecrets(error.message),
          },
        });
        return true;
      }
      throw error;
    }
    const canvas = bound !== null
      ? {
          projectId: bound.canvasId,
          canvasId: bound.canvasId,
          title: bound.title,
          webUrl: bound.webUrl,
          boundAt: bound.boundAt,
          updatedAt: bound.updatedAt,
        }
      : null;

    if (!includeList) {
      writeJson(res, 200, {
        ok: true,
        data: {
          projectOpen: projectRoot !== null,
          canvas,
        },
      });
      return true;
    }

    const responseAbort = createResponseAbortController(res);
    try {
      const listed = await dreamina.listCanvases(responseAbort.signal);
      writeJson(res, 200, {
        ok: true,
        data: {
          projectOpen: projectRoot !== null,
          canvas,
          items: listed.items.map((item) => ({
            projectId: item.canvasId,
            canvasId: item.canvasId,
            title: item.title,
            webUrl: item.webUrl,
            ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
          })),
          listOk: listed.ok,
          ...(listed.code ? { listCode: listed.code } : {}),
          ...(listed.message ? { listMessage: redactSecrets(listed.message) } : {}),
        },
      });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/extensions/generation/dreamina/canvas/bind") {
    if (!session.generationExtension.isEnabled()) {
      writeDreaminaExtensionDisabled(res);
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = dreaminaCanvasBindSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `即梦画布绑定参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const dreamina = session.generationExtension.getDreaminaPlatform();
    const projectRoot = await realpath(source.snapshot.projectRoot).catch(() => path.resolve(source.snapshot.projectRoot));

    if (parsed.data.action === "create") {
      const responseAbort = createResponseAbortController(res);
      try {
        const created = await dreamina.createAndBindProjectCanvas(
          projectRoot,
          parsed.data.title,
          responseAbort.signal,
        );
        if (!created.ok) {
          writeJson(res, 200, {
            ok: false,
            error: {
              code: created.code,
              message: redactSecrets(created.message),
            },
          });
          return true;
        }
        writeJson(res, 200, {
          ok: true,
          data: {
            action: "create" as const,
            canvas: {
              projectId: created.canvas.canvasId,
              canvasId: created.canvas.canvasId,
              title: created.canvas.title,
              webUrl: created.canvas.webUrl,
              boundAt: created.canvas.boundAt,
              updatedAt: created.canvas.updatedAt,
            },
          },
        });
        return true;
      } catch (error: unknown) {
        if (error instanceof CorruptDreaminaBindingsError) {
          writeJson(res, 409, {
            ok: false,
            error: {
              code: error.code,
              message: redactSecrets(error.message),
            },
          });
          return true;
        }
        writeInvalidInput(res, redactSecrets(error instanceof Error ? error.message : String(error)));
        return true;
      } finally {
        responseAbort.dispose();
      }
    }

    try {
      const bound = await dreamina.bindProjectCanvas(projectRoot, {
        canvasId: parsed.data.projectId,
        title: parsed.data.title && parsed.data.title.length > 0 ? parsed.data.title : "即梦项目画布",
        webUrl: parsed.data.webUrl ?? null,
      });
      writeJson(res, 200, {
        ok: true,
        data: {
          action: "bind" as const,
          canvas: {
            projectId: bound.canvasId,
            canvasId: bound.canvasId,
            title: bound.title,
            webUrl: bound.webUrl,
            boundAt: bound.boundAt,
            updatedAt: bound.updatedAt,
          },
        },
      });
      return true;
    } catch (error: unknown) {
      if (error instanceof CorruptDreaminaBindingsError) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: error.code,
            message: redactSecrets(error.message),
          },
        });
        return true;
      }
      writeInvalidInput(res, redactSecrets(error instanceof Error ? error.message : String(error)));
      return true;
    }
  }

  if (pathname === "/api/extensions/generation/libtv/credentials") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = libtvCredentialsSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `LibTV 凭据入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const result = await session.settings.saveLibTvCredentials(parsed.data);
    if (!result.ok) {
      writeJson(res, result.code === "libtv-credentials-invalid" ? 400 : 200, {
        ok: false,
        error: {
          code: result.code,
          message: redactSecrets(result.message),
        },
      });
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: {
        configured: result.configured,
        view: result.view,
      },
    });
    return true;
  }

  if (pathname === "/api/extensions/generation/libtv/credentials/clear") {
    if ((await readEmptyJsonObjectBody(req, res, "/api/extensions/generation/libtv/credentials/clear")) === false) {
      return true;
    }
    const result = await session.settings.clearLibTvCredentials();
    if (!result.ok) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: result.code,
          message: redactSecrets(result.message),
        },
      });
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: {
        configured: result.configured,
        view: result.view,
      },
    });
    return true;
  }

  if (pathname === "/api/extensions/generation/libtv/test-connection") {
    const read = await readParsedJsonBody(req, res, true);
    if (!read.ok) return true;
    const parsed = libtvTestConnectionSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `LibTV 连接检测入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const currentCfg = session.settings.generationPlatformConfig();
    const savedCred = session.settings.generationPlatformCredential("libtv");
    const responseAbort = createResponseAbortController(res);
    try {
      const result = await testLibTvConnection(
        {
          platform: "libtv",
          accountBaseUrl: parsed.data.accountBaseUrl ?? currentCfg.accountBaseUrl,
          canvasBaseUrl: parsed.data.canvasBaseUrl ?? currentCfg.canvasBaseUrl,
          canvasId: parsed.data.canvasId ?? currentCfg.canvasId,
          allowInsecureLocalHttp: parsed.data.allowInsecureLocalHttp ?? currentCfg.allowInsecureLocalHttp,
          ...(parsed.data.usertoken !== undefined ? { usertoken: parsed.data.usertoken } : {}),
          ...(parsed.data.token !== undefined ? { token: parsed.data.token } : {}),
          ...(parsed.data.useruuid !== undefined ? { useruuid: parsed.data.useruuid } : {}),
          ...(parsed.data.webid !== undefined ? { webid: parsed.data.webid } : {}),
          ...(parsed.data.activeAccountId !== undefined ? { activeAccountId: parsed.data.activeAccountId } : {}),
          ...(parsed.data.accessKey !== undefined ? { accessKey: parsed.data.accessKey } : {}),
          ...(parsed.data.secretKey !== undefined ? { secretKey: parsed.data.secretKey } : {}),
        },
        { credentials: savedCred.credentials, error: savedCred.error },
        { signal: responseAbort.signal },
      );
      writeJson(res, 200, {
        ok: true,
        data: {
          ...result,
          message: redactSecrets(result.message),
        },
      });
    } finally {
      responseAbort.dispose();
    }
    return true;
  }

  if (pathname === "/api/extensions/generation/quote") {
    const ext = resolveGenerationExtension(session.generationExtension.provider);
    if (!session.generationExtension.isEnabled() && ext === session.generationExtension.provider) {
      writeJson(res, 200, {
        ok: true,
        data: {
          mounted: false,
          supported: false,
          estimatedCredits: 0,
          minimumCreditCeiling: 0,
          creditUnit: "积分",
          requiresConfirmation: false,
          warnings: [],
        },
      });
      return true;
    }
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = generationQuoteSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `生成报价入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const data = parsed.data;
    const duration = normalizeDurationParam(data.duration);
    const quoteCtx: GenerationExtensionContext = {
      projectRoot: source.snapshot.projectRoot,
      modality: data.modality,
      category: data.category,
      targetId: data.objectId,
      purpose: data.purpose,
      prompt: data.prompt,
      ...(data.title === undefined ? {} : { title: data.title }),
      ...(data.modelKey === undefined ? {} : { modelKey: data.modelKey }),
      ...(data.modeType === undefined ? {} : { modeType: data.modeType }),
      ...(data.aspect === undefined ? {} : { aspect: data.aspect }),
      ...(data.resolution === undefined ? {} : { resolution: data.resolution }),
      ...(duration === undefined ? {} : { duration }),
      ...(data.count === undefined ? {} : { count: data.count }),
      ...(data.canvasId === undefined ? {} : { canvasId: data.canvasId }),
      ...(data.references === undefined ? {} : { references: data.references }),
      ...(data.targetOutputDir === undefined ? {} : { params: { targetOutputDir: data.targetOutputDir } }),
    };
    let estimate: Awaited<ReturnType<typeof ext.estimateBeforeAuthorize>>;
    let quoteId: string | undefined;
    let quoteExpiresAt: string | undefined;
    const responseAbort = createResponseAbortController(res);
    try {
      estimate = await ext.estimateBeforeAuthorize(quoteCtx, responseAbort.signal);
      quoteId = (estimate as { quoteId?: string }).quoteId;
      quoteExpiresAt = (estimate as { quoteExpiresAt?: string }).quoteExpiresAt;
      if (estimate.mounted && estimate.supported && !quoteId) {
        const registered = session.generationExtension.registerQuote({
          providerId: ext.id,
          projectRoot: quoteCtx.projectRoot,
          modality: data.modality,
          category: data.category,
          targetId: data.objectId,
          purpose: data.purpose,
          prompt: data.prompt,
          modelKey: data.modelKey,
          modeType: data.modeType,
          resolvedModel: estimate.model,
          resolvedMode: estimate.mode,
          aspect: data.aspect,
          resolution: data.resolution,
          duration,
          count: data.count,
          references: data.references,
          ...(data.targetOutputDir === undefined ? {} : { targetOutputDir: data.targetOutputDir }),
          canvasId: estimate.canvasId ?? data.canvasId,
          canvasWebUrl: estimate.canvasWebUrl,
          draftNodeId: estimate.draftNodeId,
          estimatedCredits: estimate.estimatedCredits,
          minimumCreditCeiling: estimate.minimumCreditCeiling ?? estimate.estimatedCredits,
          requiresConfirmation: estimate.requiresConfirmation ?? true,
        });
        quoteId = registered.quoteId;
        quoteExpiresAt = new Date(registered.expiresAt).toISOString();
      }
    } catch (error: unknown) {
      if (error instanceof CorruptDreaminaBindingsError) {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: error.code,
            message: redactSecrets(error.message),
          },
        });
        return true;
      }
      if (error instanceof SafeMediaRefError) {
        writeJson(res, error.httpStatus, {
          ok: false,
          error: {
            code: error.code,
            message: redactSecrets(error.message),
          },
        });
        return true;
      }
      writeJson(res, 400, {
        ok: false,
        error: {
          code: "quote-failed",
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
        },
      });
      return true;
    } finally {
      responseAbort.dispose();
    }
    writeJson(res, 200, {
      ok: true,
      data: {
        ...estimate,
        ...(quoteId ? { quoteId } : {}),
        ...(quoteExpiresAt ? { quoteExpiresAt } : {}),
        ...(estimate.warnings ? { warnings: estimate.warnings.map((w) => redactSecrets(w)) } : {}),
        message: redactSecrets(estimate.message),
      },
    });
    return true;
  }

  if (pathname === "/api/extensions/generation/dispatch") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = generationDispatchSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `生成派发入参不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
      return true;
    }
    const data = parsed.data;
    if (data.authorized !== true || data.authorizedBy.trim().length === 0) {
      writeJson(res, 400, {
        ok: false,
        error: {
          code: "generate-unauthorized",
          message: "生成必须先经创作者明确确认并填写授权人。",
        },
      });
      return true;
    }
    const ext = resolveGenerationExtension(session.generationExtension.provider);
    const hasApprovedCeiling =
      typeof data.approvedCreditCeiling === "number"
      && Number.isFinite(data.approvedCreditCeiling)
      && data.approvedCreditCeiling >= 0;
    const hasDraftNodeId = typeof data.draftNodeId === "string" && data.draftNodeId.trim().length > 0;
    if (ext.id === "dreamina" && (!hasApprovedCeiling || !hasDraftNodeId)) {
      writeJson(res, 400, {
        ok: false,
        error: {
          code: "dreamina-credit-approval-required",
          message: "即梦生成必须先完成报价，并显式携带已确认的积分上限（approvedCreditCeiling，0 积分任务须传 0）与草稿节点（draftNodeId）。",
        },
      });
      return true;
    }

    const duration = normalizeDurationParam(data.duration);
    const hasQuoteId = typeof data.quoteId === "string" && data.quoteId.trim().length > 0;
    const hasPositiveCeiling = hasApprovedCeiling && (data.approvedCreditCeiling ?? 0) > 0;
    const mustVerifyQuote =
      ext.id === "dreamina"
      || ext.id === "libtv"
      || hasDraftNodeId
      || hasPositiveCeiling
      || hasQuoteId;

    let consumedRecord: ReturnType<typeof session.generationExtension.registerQuote> | undefined;
    if (mustVerifyQuote) {
      // D3-09: 在同步消费报价凭证前先完成可预判的即梦画布绑定一致性检查，避免画布已切换时白白消费原报价单。
      // 使用纯只读 peekIssuedQuoteCanvasId，绝不提前清理已过期报价，保持过期报错精确返回 409 dreamina-quote-expired。
      if (ext.id === "dreamina" && hasQuoteId) {
        const quotedCanvasId = session.generationExtension
          .getDreaminaPlatform()
          .peekIssuedQuoteCanvasId?.(data.quoteId!);
        if (quotedCanvasId) {
          let boundCanvas: Awaited<ReturnType<ReturnType<typeof session.generationExtension.getDreaminaPlatform>["getProjectCanvas"]>>;
          try {
            boundCanvas = await session.generationExtension
              .getDreaminaPlatform()
              .getProjectCanvas(source.snapshot.projectRoot);
          } catch (error: unknown) {
            if (error instanceof CorruptDreaminaBindingsError) {
              writeJson(res, 409, {
                ok: false,
                error: { code: "dreamina-bindings-corrupt", message: error.message },
              });
              return true;
            }
            throw error;
          }
          if (boundCanvas === null || boundCanvas.canvasId !== quotedCanvasId) {
            writeJson(res, 409, {
              ok: false,
              error: {
                code: "dreamina-quote-invalid",
                message: boundCanvas === null
                  ? "项目当前未绑定即梦画布或绑定已解除，原报价单已失效，请重新绑定并获取报价。"
                  : "项目绑定的即梦画布在报价后已切换，原报价单已失效，请重新获取报价。",
              },
            });
            return true;
          }
        }
      }
      // 在任何入队操作前同步核验并原子消费服务端报价凭证，阻断篡改与并发/重放二次扣费。
      const consumed = session.generationExtension.consumeQuoteForDispatch({
        quoteId: data.quoteId,
        providerId: ext.id,
        projectRoot: source.snapshot.projectRoot,
        modality: data.modality,
        category: data.category,
        targetId: data.objectId,
        purpose: data.purpose,
        prompt: data.prompt,
        modelKey: data.modelKey,
        modeType: data.modeType,
        aspect: data.aspect,
        resolution: data.resolution,
        duration,
        count: data.count,
        references: data.references,
        ...(data.targetOutputDir === undefined ? {} : { targetOutputDir: data.targetOutputDir }),
        canvasId: data.canvasId,
        draftNodeId: data.draftNodeId,
        approvedCreditCeiling: data.approvedCreditCeiling,
      });
      if (!consumed.ok) {
        writeJson(res, consumed.httpStatus, {
          ok: false,
          error: {
            code: consumed.code,
            message: redactSecrets(consumed.message),
          },
        });
        return true;
      }
      consumedRecord = consumed.record;
      if (ext.id === "dreamina" && consumedRecord.canvasId) {
        let boundCanvas: Awaited<ReturnType<ReturnType<typeof session.generationExtension.getDreaminaPlatform>["getProjectCanvas"]>>;
        try {
          boundCanvas = await session.generationExtension
            .getDreaminaPlatform()
            .getProjectCanvas(source.snapshot.projectRoot);
        } catch (error: unknown) {
          session.generationExtension.releaseUnqueuedQuote(consumedRecord.quoteId);
          if (error instanceof CorruptDreaminaBindingsError) {
            writeJson(res, 409, {
              ok: false,
              error: { code: "dreamina-bindings-corrupt", message: error.message },
            });
            return true;
          }
          throw error;
        }
        if (boundCanvas === null || boundCanvas.canvasId !== consumedRecord.canvasId) {
          session.generationExtension.releaseUnqueuedQuote(consumedRecord.quoteId);
          writeJson(res, 409, {
            ok: false,
            error: {
              code: "dreamina-quote-invalid",
              message: boundCanvas === null
                ? "项目当前未绑定即梦画布或绑定已解除，原报价单已失效，请重新绑定并获取报价。"
                : "项目绑定的即梦画布在报价后已切换，原报价单已失效，请重新获取报价。",
            },
          });
          return true;
        }
      }
    }

    const params: Record<string, unknown> = {};
    if (consumedRecord !== undefined) {
      params.estimatedCredits = consumedRecord.estimatedCredits;
      params.quoteId = consumedRecord.quoteId;
    } else if (ext.id === "mock") {
      params.estimatedCredits = 0;
    }
    if (data.targetOutputDir !== undefined) {
      params.targetOutputDir = data.targetOutputDir;
    }
    if (consumedRecord?.canvasWebUrl !== undefined && consumedRecord.canvasWebUrl !== null) {
      params.canvasWebUrl = consumedRecord.canvasWebUrl;
    } else if (ext.id === "dreamina" && data.canvasWebUrl !== undefined) {
      params.canvasWebUrl = data.canvasWebUrl;
    }

    const dispatchPayload: GenerationExtensionContext & { authorized: boolean; authorizedBy: string } = {
      projectRoot: source.snapshot.projectRoot,
      modality: data.modality,
      category: data.category,
      targetId: data.objectId,
      purpose: data.purpose,
      prompt: data.prompt,
      authorized: true,
      authorizedBy: data.authorizedBy.trim(),
      ...(data.title === undefined ? {} : { title: data.title }),
      ...(data.modelKey === undefined ? {} : { modelKey: data.modelKey }),
      ...(data.modeType === undefined ? {} : { modeType: data.modeType }),
      ...(data.aspect === undefined ? {} : { aspect: data.aspect }),
      ...(data.resolution === undefined ? {} : { resolution: data.resolution }),
      ...(duration === undefined ? {} : { duration }),
      ...(data.count === undefined ? {} : { count: data.count }),
      ...(consumedRecord?.canvasId ? { canvasId: consumedRecord.canvasId } : data.canvasId === undefined ? {} : { canvasId: data.canvasId }),
      ...(data.approvedCreditCeiling === undefined ? {} : { approvedCreditCeiling: data.approvedCreditCeiling }),
      ...(consumedRecord?.draftNodeId ? { draftNodeId: consumedRecord.draftNodeId } : data.draftNodeId === undefined ? {} : { draftNodeId: data.draftNodeId }),
      ...(data.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: data.skipKeyframeGate }),
      ...(data.references === undefined ? {} : { references: data.references }),
      ...(Object.keys(params).length > 0 ? { params } : {}),
    };

    let receipt;
    try {
      receipt =
        ext === session.generationExtension.provider
          ? await session.generationExtension.dispatchAuthorizedGeneration(dispatchPayload, {
              ...(consumedRecord ? { quoteId: consumedRecord.quoteId, consumedRecord } : {}),
            })
          : await ext.dispatchGeneration(dispatchPayload);
    } catch (error: unknown) {
      if (consumedRecord !== undefined) {
        session.generationExtension.releaseUnqueuedQuote(consumedRecord.quoteId);
      }
      throw error;
    }

    // D3-09: 若派发在入队前即被本地门禁确定性拒绝（未创建任务、未锁定草稿、未触达远端发单），
    // 安全释放本次报价消费锁，避免修正门禁后重试被 409 dreamina-quote-already-consumed 死锁。
    if (
      consumedRecord !== undefined
      && receipt.accepted === false
      && receipt.code !== undefined
      && RELEASABLE_PRE_ENQUEUE_ERROR_CODES.has(receipt.code)
    ) {
      session.generationExtension.releaseUnqueuedQuote(consumedRecord.quoteId);
    }

    writeJson(res, 200, {
      ok: true,
      data: {
        ...receipt,
        message: redactSecrets(receipt.message),
      },
    });
    return true;
  }

  if (pathname === "/api/generation/catalog") {
    try {
      writeJson(res, 200, await buildGenerationCatalog(session));
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: redactSecrets(error.message) } });
        return true;
      }
      throw error;
    }
    return true;
  }

  if (pathname === "/api/generation/picking-queue") {
    try {
      writeJson(res, 200, await buildGenerationPickingQueue(session));
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: redactSecrets(error.message) } });
        return true;
      }
      throw error;
    }
    return true;
  }

  if (pathname === "/api/media/variants/toggle") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = mediaVariantToggleSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `多视角开关参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
      return true;
    }
    const result = await toggleMediaVariant(source.snapshot.projectRoot, parsed.data);
    if (result.ok && session.dataSource === source) {
      await session.refreshProject().catch(() => undefined);
    }
    writeJson(res, 200, result.ok ? result : normalizeFailureEnvelope(result));
    return true;
  }

  if (pathname === "/api/media/defects") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = mediaDefectsUpdateSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `瑕疵标签参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
      return true;
    }
    const result = await updateCandidateDefects(source.snapshot.projectRoot, parsed.data);
    if (result.ok && session.dataSource === source) {
      await session.refreshProject().catch(() => undefined);
    }
    writeJson(res, 200, result.ok ? result : normalizeFailureEnvelope(result));
    return true;
  }

  if (pathname === "/api/media/ingest") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const ingestSchema = z.union([
      z
        .object({
          mode: z.literal("batch").optional(),
          sourceDir: z.string().min(1, "sourceDir 不能为空").max(600),
          category: z.enum(["auto", "character", "scene", "prop", "style", "transition"]).optional(),
          approve: z.boolean().optional(),
          enable: z.boolean().optional(),
          dryRun: z.boolean().optional(),
          platform: z.string().max(120).optional(),
          model: z.string().max(120).optional(),
          prompt: z.string().max(16000).optional(),
          note: z.string().max(2000).optional(),
          sourceUrl: z.string().max(2000).optional(),
          skipDuplicates: z.boolean().optional(),
        })
        .strict(),
      z
        .object({
          mode: z.literal("files").optional(),
          targets: z.array(z.string().min(1).max(200)).min(1).max(50),
          files: z.array(z.string().min(1).max(600)).min(1).max(50),
          dryRun: z.boolean().optional(),
          platform: z.string().max(120).optional(),
          model: z.string().max(120).optional(),
          prompt: z.string().max(16000).optional(),
          note: z.string().max(2000).optional(),
          sourceUrl: z.string().max(2000).optional(),
          skipDuplicates: z.boolean().optional(),
        })
        .strict(),
    ]);
    const parsed = ingestSchema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, `外部素材入库参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
      return true;
    }
    if (parsed.data.sourceUrl !== undefined) {
      try {
        normalizeSafeIngestSourceUrl(parsed.data.sourceUrl);
      } catch (urlError: unknown) {
        writeInvalidInput(res, urlError instanceof Error ? urlError.message : "来源链接不合法");
        return true;
      }
    }
    const projectRoot = await realpath(source.snapshot.projectRoot).catch(() => path.resolve(source.snapshot.projectRoot));
    const validateExternalSourcePath = async (rawPath: string, expectedKind: "file" | "directory"): Promise<string | null> => {
      const trimmed = rawPath.trim();
      if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(trimmed)) return null;
      const isAbs = path.isAbsolute(trimmed);
      if (!isAbs) {
        const normalizedRel = trimmed.replaceAll("\\", "/");
        if (normalizedRel.split("/").some((seg) => seg === "..")) return null;
      }
      const resolved = isAbs ? path.resolve(trimmed) : path.resolve(projectRoot, trimmed);
      if (UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(resolved)) return null;
      const lst = await lstat(resolved).catch(() => null);
      if (!lst || lst.isSymbolicLink()) return null;
      const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
      const realTarget = await realpath(resolved).catch(() => null);
      if (!realTarget || UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(realTarget)) return null;

      const normPath = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
      const normRoot = normPath(realRoot);
      const normTarget = normPath(realTarget);
      if (normTarget.startsWith(`${normRoot}${path.sep}`)) {
        const innerCheck = await verifyNoSymlinkInsideRoot(projectRoot, resolved, {
          expect: expectedKind === "directory" ? "dir" : "file",
        });
        if (!innerCheck.ok) return null;
      }

      // 拒绝项目根目录本身（及目录模式下项目根目录的任意祖先目录），防止把受管目录当成外部来源扫描入库
      if (normTarget === normRoot) {
        return null;
      }
      if (expectedKind === "directory") {
        const targetPrefix = normTarget.endsWith(path.sep) ? normTarget : `${normTarget}${path.sep}`;
        if (normRoot.startsWith(targetPrefix)) {
          return null;
        }
      }

      const protectedDirs = [
        path.join(realRoot, ".cranefilm"),
        path.join(realRoot, ".git"),
        path.join(realRoot, "导出"),
        path.join(realRoot, "素材记录"),
        path.join(realRoot, "工作记录"),
        path.join(realRoot, "outputs"),
        path.join(realRoot, "assets", "library"),
        path.join(realRoot, "内容"),
        path.join(realRoot, "00_前期研究"),
        path.join(realRoot, "01_概念策划"),
        path.join(realRoot, "02_世界设定"),
        path.join(realRoot, "03_分镜与镜头"),
        path.join(realRoot, "03_分镜脚本"),
        path.join(realRoot, "04_关键帧生成"),
        path.join(realRoot, "04_图片提示词"),
        path.join(realRoot, "05_视频生成"),
        path.join(realRoot, "05_视频提示词"),
        path.join(realRoot, "06_执行计划"),
        path.join(realRoot, "07_发布物料"),
      ];
      for (const pDir of protectedDirs) {
        const normProtected = normPath(pDir);
        if (normTarget === normProtected || normTarget.startsWith(`${normProtected}${path.sep}`)) {
          return null;
        }
      }
      if (normTarget.startsWith(`${normRoot}${path.sep}`)) {
        const relSegments = path.relative(realRoot, realTarget).split(path.sep).filter(Boolean);
        if (relSegments.some((seg) => seg.startsWith(".") || seg === "_媒体" || seg === "_衔接帧")) {
          return null;
        }
      }
      const st = await stat(realTarget).catch(() => null);
      if (!st) return null;
      if (expectedKind === "directory" && !st.isDirectory()) return null;
      if (expectedKind === "file" && !st.isFile()) return null;
      return realTarget;
    };

    try {
      const ingestInput = parsed.data;
      if ("sourceDir" in ingestInput) {
        const batchInput = ingestInput;
        const safeDir = await validateExternalSourcePath(batchInput.sourceDir, "directory");
        if (safeDir === null) {
          writeInvalidInput(res, "批量入库目录不存在、不是文件夹，或位于受保护运行目录内。");
          return true;
        }
        const batchResult = await withProjectWriteLock(projectRoot, async () => {
          const imported = await importBatchMediaFiles({
            projectRoot,
            sourceDir: safeDir,
            category: batchInput.category ?? "auto",
            approve: batchInput.approve === true,
            enable: batchInput.enable === true,
            dryRun: batchInput.dryRun === true,
            ...(batchInput.platform !== undefined ? { platform: batchInput.platform } : {}),
            ...(batchInput.model !== undefined ? { model: batchInput.model } : {}),
            ...(batchInput.prompt !== undefined ? { prompt: batchInput.prompt } : {}),
            ...(batchInput.note !== undefined ? { note: batchInput.note } : {}),
            ...(batchInput.sourceUrl !== undefined ? { sourceUrl: batchInput.sourceUrl } : {}),
            ...(batchInput.skipDuplicates === true ? { skipDuplicates: true } : {}),
          });
          if (!imported.dryRun) {
            try {
              const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
              const filtered = filterAssembledTouchedPaths({
                modifiedSourceRelPaths: [],
                deletedDerivedRelPaths: [],
                assembleResult: assembled,
              });
              for (const failure of filtered.writeFailures) {
                console.warn(
                  redactSecrets(`[generation-routes] batch ingest summary write failure (${failure.relPath}): ${failure.message}`),
                );
              }
              if (filtered.touchedRelPaths.length > 0) {
                await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
              }
            } catch (error: unknown) {
              console.warn(
                redactSecrets(
                  `[generation-routes] batch ingest assembleContentTree failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
                ),
              );
            }
          }
          return imported;
        });
        if (!batchResult.dryRun && session.dataSource === source) {
          await session.refreshProject().catch(() => undefined);
        }
        writeJson(res, 200, {
          ok: true,
          data: {
            mode: "batch",
            dryRun: batchResult.dryRun,
            importedCount: batchResult.items.length,
            skippedCount: batchResult.skipped.length,
            duplicateCount: batchResult.duplicates.length,
            skippedDuplicateCount: batchResult.skippedDuplicates.length,
            reportPath: batchResult.reportPath ?? null,
            items: batchResult.items.map((item) => ({
              target: item.target,
              category: item.category,
              subtag: item.subtag,
              relativePath: item.relativePath,
              needsReview: item.needsReview,
              duplicateOf: item.duplicateOf ?? null,
            })),
          },
        });
        return true;
      }

      const fileInput = ingestInput;
      for (const rawTarget of fileInput.targets) {
        const trimmedTarget = rawTarget.trim();
        if (
          !trimmedTarget ||
          trimmedTarget.includes("\0") ||
          trimmedTarget.includes("\\") ||
          trimmedTarget.includes("..") ||
          trimmedTarget.startsWith("/") ||
          trimmedTarget.endsWith("/") ||
          trimmedTarget.split("/").length > 2
        ) {
          writeInvalidInput(res, `外部素材入库目标包含非法路径字符：${rawTarget}`);
          return true;
        }
      }
      const safeFiles: string[] = [];
      for (const f of fileInput.files) {
        const safeFile = await validateExternalSourcePath(f, "file");
        if (safeFile === null) {
          writeInvalidInput(res, `外部素材文件无效、不存在或位于受保护目录内：${f}`);
          return true;
        }
        safeFiles.push(safeFile);
      }
      const fileResult = await withProjectWriteLock(projectRoot, async () => {
        const ingested = await ingestMediaFiles({
          projectRoot,
          targets: fileInput.targets,
          files: safeFiles,
          dryRun: fileInput.dryRun === true,
          ...(fileInput.platform !== undefined ? { platform: fileInput.platform } : {}),
          ...(fileInput.model !== undefined ? { model: fileInput.model } : {}),
          ...(fileInput.prompt !== undefined ? { prompt: fileInput.prompt } : {}),
          ...(fileInput.note !== undefined ? { note: fileInput.note } : {}),
          ...(fileInput.sourceUrl !== undefined ? { sourceUrl: fileInput.sourceUrl } : {}),
        });
        if (!ingested.dryRun) {
          try {
            const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
            const filtered = filterAssembledTouchedPaths({
              modifiedSourceRelPaths: [],
              deletedDerivedRelPaths: [],
              assembleResult: assembled,
            });
            for (const failure of filtered.writeFailures) {
              console.warn(
                redactSecrets(`[generation-routes] file ingest summary write failure (${failure.relPath}): ${failure.message}`),
              );
            }
            if (filtered.touchedRelPaths.length > 0) {
              await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
            }
          } catch (error: unknown) {
            console.warn(
              redactSecrets(
                `[generation-routes] file ingest assembleContentTree failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
          }
        }
        return ingested;
      });
      if (!fileResult.dryRun && session.dataSource === source) {
        await session.refreshProject().catch(() => undefined);
      }
      const refItems = fileResult.references ?? [];
      writeJson(res, 200, {
        ok: true,
        data: {
          mode: "files",
          dryRun: fileResult.dryRun,
          importedCount: fileResult.items.length + refItems.length,
          skippedCount: fileResult.skipped.length,
          duplicateCount: refItems.filter((r) => r.deduplicated).length,
          reportPath: null,
          items: [
            ...fileResult.items.map((item) => ({
              target: item.target,
              category: item.identity.category,
              relativePath: item.relativePath,
            })),
            ...refItems.map((ref) => ({
              target: "reference",
              category: "reference",
              relativePath: ref.record.relativePath,
            })),
          ],
        },
      });
      return true;
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "media-ingest-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return true;
    }
  }

  if (pathname === "/api/health-check") {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    if ((await readEmptyJsonObjectBody(req, res, "/api/health-check")) === false) return true;
    writeJson(res, 200, await session.tasks.triggerHealthCheck());
    return true;
  }

  if (pathname === "/api/generation/duration-check") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({ model: z.string().min(1).max(120), seconds: z.number().int().min(1).max(600) })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "时长预检需要合法的 model 与整数秒 seconds。");
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: { ...checkVideoDuration(parsed.data.model, parsed.data.seconds), models: VIDEO_MODEL_OPTIONS },
    });
    return true;
  }

  if (pathname === "/api/task-history/clear") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const parsed = z.object({ ids: z.array(z.string().min(1)).min(1) }).strict().safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "历史清理必须明确提供任务 id 列表。");
      return true;
    }
    writeJson(res, 200, await session.tasks.clearTaskHistory(parsed.data.ids));
    return true;
  }

  if (pathname === "/api/generation/ledger" || pathname === "/api/generation/ledger/export") {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: pathname.endsWith("/export")
        ? await session.tasks.exportGenerationLedger()
        : await session.tasks.generationLedger(),
    });
    return true;
  }

  if (pathname === "/api/task-history") {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const numeric = (key: string): number | undefined =>
      url.searchParams.has(key) ? Number(url.searchParams.get(key)) : undefined;
    const rawType = url.searchParams.get("type");
    const rawState = url.searchParams.get("state");
    const allowedKeys = ["offset", "limit", "type", "state", "objectId", "includeHidden"];
    if (
      [...url.searchParams.keys()].some((key) => !allowedKeys.includes(key) || url.searchParams.getAll(key).length !== 1) ||
      (url.searchParams.has("includeHidden") && !["true", "false"].includes(url.searchParams.get("includeHidden")!)) ||
      (numeric("offset") !== undefined && numeric("offset")! < 0) ||
      (numeric("limit") !== undefined && (numeric("limit")! < 1 || numeric("limit")! > 500)) ||
      ["offset", "limit", "objectId"].some((key) => url.searchParams.has(key) && url.searchParams.get(key)!.trim() === "") ||
      (rawType !== null && !["health-check", "generation", "export"].includes(rawType)) ||
      (rawState !== null && !["queued", "running", "finished"].includes(rawState)) ||
      ["offset", "limit"].some((key) => numeric(key) !== undefined && !Number.isSafeInteger(numeric(key)))
    ) {
      writeInvalidInput(res, "历史查询参数无效。");
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: session.tasks.queryTaskHistory({
        offset: numeric("offset"),
        limit: numeric("limit"),
        type: (rawType as "generation" | "health-check" | "export" | null) ?? undefined,
        state: (rawState as "queued" | "running" | "finished" | null) ?? undefined,
        objectId: url.searchParams.get("objectId") ?? undefined,
        includeHidden: url.searchParams.get("includeHidden") === "true",
      }),
    });
    return true;
  }

  if (pathname === "/api/tasks") {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    writeJson(res, 200, { ok: true, data: { tasks: session.tasks.listTasks() } });
    return true;
  }

  const taskActionMatch = pathname.match(TASK_ACTION_PATTERN);
  if (taskActionMatch !== null) {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const taskId = decodeSegment(taskActionMatch[1] ?? "");
    const action = taskActionMatch[2] as "redownload" | "recheck-remote" | "retry-failed" | "manage";
    if (taskId === null) {
      writeInvalidInput(res, "任务 id 的 URL 编码无法解码。");
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    if (action === "redownload") {
      const activeTasks = session.tasks;
      if (!(await readEmptyJsonObjectBody(req, res, "/api/tasks/:id/redownload"))) return true;
      if (session.tasks !== activeTasks) {
        if (session.tasks === null) {
          writeJson(res, 200, notOpenError());
        } else {
          writeJson(res, 409, {
            ok: false,
            error: {
              code: "project-switched",
              message: "当前打开的项目已切换，本次操作已取消，请在新项目确认后重试。",
            },
          });
        }
        return true;
      }
      writeJson(res, 200, await activeTasks.redownloadTask(taskId));
      return true;
    }
    if (action === "recheck-remote") {
      const activeTasks = session.tasks;
      if (!(await readEmptyJsonObjectBody(req, res, "/api/tasks/:id/recheck-remote"))) return true;
      if (session.tasks !== activeTasks) {
        if (session.tasks === null) {
          writeJson(res, 200, notOpenError());
        } else {
          writeJson(res, 409, {
            ok: false,
            error: {
              code: "project-switched",
              message: "当前打开的项目已切换，本次操作已取消，请在新项目确认后重试。",
            },
          });
        }
        return true;
      }
      writeJson(res, 200, await activeTasks.recheckRemoteTask(taskId));
      return true;
    }
    if (action === "retry-failed") {
      const activeTasks = session.tasks;
      const read = await readParsedJsonBody(req, res, true);
      if (!read.ok) return true;
      if (session.tasks !== activeTasks) {
        if (session.tasks === null) {
          writeJson(res, 200, notOpenError());
        } else {
          writeJson(res, 409, {
            ok: false,
            error: {
              code: "project-switched",
              message: "当前打开的项目已切换，本次操作已取消，请在新项目确认后重试。",
            },
          });
        }
        return true;
      }
      const parsed = z
        .object({
          confirmed: z.boolean().optional(),
          authorizedBy: z.string().trim().min(1).max(80).optional(),
        })
        .strict()
        .safeParse(read.body ?? {});
      if (!parsed.success) {
        writeInvalidInput(res, "重试任务参数不合法。");
        return true;
      }
      writeJson(res, 200, await activeTasks.retryFailedTask(taskId, parsed.data));
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({ action: z.enum(["cancel-queued", "abandon", "redownload", "recheck-remote", "retry-failed"]) })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "任务管理操作参数不合法。");
      return true;
    }
    writeJson(res, 200, await session.tasks.manageGenerationTask({ taskId, action: parsed.data.action }));
    return true;
  }

  const taskItemMatch = pathname.match(TASK_ITEM_PATTERN);
  if (taskItemMatch !== null) {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const taskId = decodeSegment(taskItemMatch[1] ?? "");
    if (taskId === null) {
      writeInvalidInput(res, "任务 id 的 URL 编码无法解码。");
      return true;
    }
    const task = session.tasks.getTask(taskId);
    if (task === null) {
      writeJson(res, 200, { ok: false, error: { code: "task-not-found", message: `任务不存在：${taskId}` } });
      return true;
    }
    writeJson(res, 200, { ok: true, data: task });
    return true;
  }

  const taskCancelMatch = pathname.match(TASK_CANCEL_PATTERN);
  if (taskCancelMatch !== null) {
    if (session.tasks === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const taskId = decodeSegment(taskCancelMatch[1] ?? "");
    if (taskId === null) {
      writeInvalidInput(res, "任务 id 的 URL 编码无法解码。");
      return true;
    }
    const activeTasks = session.tasks;
    if (!(await readEmptyJsonObjectBody(req, res, "/api/tasks/:id/cancel"))) return true;
    if (session.tasks !== activeTasks) {
      if (session.tasks === null) {
        writeJson(res, 200, notOpenError());
      } else {
        writeJson(res, 409, {
          ok: false,
          error: {
            code: "project-switched",
            message: "当前打开的项目已切换，本次操作已取消，请在新项目确认后重试。",
          },
        });
      }
      return true;
    }
    writeJson(res, 200, await activeTasks.cancelTask(taskId));
    return true;
  }

  if (pathname === "/api/project/setting-media") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const kind = url.searchParams.get("kind") as SettingMediaKind | null;
    const stableId = url.searchParams.get("stableId") ?? "";
    const baseStableId = url.searchParams.get("baseStableId") ?? undefined;
    if (kind === null || !(SETTING_KINDS as readonly string[]).includes(kind)) {
      writeInvalidInput(res, `kind 必须是 ${SETTING_KINDS.join("、")} 之一。`);
      return true;
    }
    try {
      const result = await readSettingMediaChain(source.snapshot.projectRoot, {
        kind,
        stableId,
        ...(baseStableId !== undefined ? { baseStableId } : {}),
      });
      writeJson(
        res,
        200,
        "ok" in result && result.ok === false
          ? { ok: false, error: { code: result.code, message: result.message } }
          : { ok: true, data: result },
      );
    } catch (error: unknown) {
      writeJson(res, 200, {
        ok: false,
        error: { code: "setting-media-read-failed", message: error instanceof Error ? error.message : String(error) },
      });
    }
    return true;
  }

  if (pathname === "/api/project/setting-media/adopt") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const activeTasks = session.tasks;
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, MAX_IMAGE_UPLOAD_BODY_BYTES);
      if (!read.ok) return;
      const schema = z
        .object({
          kind: z.enum(SETTING_KINDS),
          stableId: z.string().min(1).max(160).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "字段包含非法控制字符"),
          sourceRelativePath: z.string().min(1).max(600).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "路径包含非法控制字符").optional(),
          bytesBase64: z.string().min(1).max(MAX_BASE64_IMAGE_CHARS).optional(),
          fileName: z.string().min(1).max(260).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "文件名包含非法控制字符").optional(),
          note: z.string().max(240).optional(),
        })
        .strict();
      const parsed = schema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, "设为定妆入参不合法。");
        return;
      }
      const result = await adoptReferenceAsSetting(source.snapshot.projectRoot, parsed.data);
      if (result.ok && session.dataSource === source && session.tasks === activeTasks) {
        await session.refreshProject().catch(() => undefined);
        if (session.dataSource === source && session.tasks === activeTasks) {
          await activeTasks?.pauseStaleBatchTasks("设定参考图已更新为自带定妆，待发单任务已自动暂停，请复核后再继续。").catch(() => undefined);
        }
      }
      writeJson(
        res,
        200,
        result.ok === false ? { ok: false, error: { code: result.code, message: result.message } } : { ok: true, data: result },
      );
    });
    return true;
  }

  /* ---------------- 项目参考素材库端点 ---------------- */

  if (pathname === "/api/project/references") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const rawFilter = url.searchParams.get("filter") ?? "all";
    const validFilters = ["all", "external", "freeform_gen", "unreferenced", "missing"] as const;
    if (!(validFilters as readonly string[]).includes(rawFilter)) {
      writeInvalidInput(res, "参考图筛选条件不合法。");
      return true;
    }
    try {
      writeJson(res, 200, {
        ok: true,
        data: await listReferences(source.snapshot.projectRoot, { filter: rawFilter as ReferenceFilterTab }),
      });
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
        return true;
      }
      throw error;
    }
    return true;
  }

  if (pathname === "/api/project/references/import") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, MAX_IMAGE_UPLOAD_BODY_BYTES);
      if (!read.ok) return;
      const schema = z
        .object({
          sourceFilePath: z.string().min(1).max(600).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "路径包含非法控制字符").optional(),
          bytesBase64: z.string().min(1).max(MAX_BASE64_IMAGE_CHARS).optional(),
          fileName: z.string().min(1).max(260).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "文件名包含非法控制字符").optional(),
          origin: z.enum(["external", "freeform_gen", "promoted_candidate"]).optional(),
          allowVideo: z.boolean().optional(),
          title: z.string().max(200).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标题包含非法控制字符").optional(),
          sourceNote: z.string().max(2000).refine((v) => !v.includes("\0"), "来源说明包含非法字符").optional(),
          sourcePlatform: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源平台包含非法控制字符").optional(),
          sourceModel: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源模型包含非法控制字符").optional(),
          sourcePrompt: z.string().max(4000).refine((v) => !v.includes("\0"), "来源提示词包含非法字符").optional(),
          sourceUrl: z.string().max(2000).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源网址包含非法控制字符").optional(),
          tags: z.array(z.string().max(60).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标签包含非法控制字符")).max(30).optional(),
          batchNote: z.string().max(500).refine((v) => !v.includes("\0"), "批次备注包含非法字符").optional(),
          intent: z.enum(INTENT_ENUM).optional(),
          characterSubtype: z.enum(SUBTYPE_ENUM).optional(),
          strength: z.enum(STRENGTH_ENUM).optional(),
          realisticFaceNotice: z.boolean().optional(),
        })
        .strict();
      const parsed = schema.safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, "导入参考图入参不合法。");
        return;
      }
      const resObj = await importReferenceAsset(source.snapshot.projectRoot, parsed.data);
      writeReferenceOutcome(res, resObj);
    });
    return true;
  }

  if (pathname === "/api/project/references/import-doc") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const schema = z
      .object({
        filePaths: z
          .array(z.string().min(1).max(600).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "文件路径包含非法控制字符"))
          .min(1)
          .max(100),
        title: z.string().max(200).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标题包含非法控制字符").optional(),
        sourceNote: z.string().max(2000).refine((v) => !v.includes("\0"), "来源说明包含非法字符").optional(),
        sourcePlatform: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源平台包含非法控制字符").optional(),
        sourceModel: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源模型包含非法控制字符").optional(),
        sourcePrompt: z.string().max(4000).refine((v) => !v.includes("\0"), "来源提示词包含非法字符").optional(),
        sourceUrl: z.string().max(2000).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源网址包含非法控制字符").optional(),
        tags: z.array(z.string().max(60).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标签包含非法控制字符")).max(30).optional(),
        batchNote: z.string().max(500).refine((v) => !v.includes("\0"), "批次备注包含非法字符").optional(),
      })
      .strict();
    const parsed = schema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "导入参考文档入参不合法。");
      return true;
    }
    const resObj = await importReferenceDocuments(source.snapshot.projectRoot, parsed.data);
    if (resObj.ok && session.dataSource === source) {
      await session.refreshProject().catch(() => undefined);
    }
    writeReferenceOutcome(
      res,
      resObj,
      resObj.ok
        ? {
            imported: resObj.imported,
            deduplicated: resObj.deduplicated,
            items: resObj.items,
            warnings: resObj.warnings,
          }
        : undefined,
    );
    return true;
  }

  if (pathname === "/api/project/references/promote") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const schema = z
      .object({
        attachmentRelativePath: z.string().min(1),
        fileName: z.string().min(1).optional(),
        origin: z.enum(["external", "freeform_gen", "promoted_candidate"]).optional(),
        sourceNote: z.string().max(500).optional(),
        intent: z.enum(INTENT_ENUM).optional(),
        characterSubtype: z.enum(SUBTYPE_ENUM).optional(),
        strength: z.enum(STRENGTH_ENUM).optional(),
      })
      .strict();
    const parsed = schema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "收进图库入参不合法。");
      return true;
    }
    try {
      const resObj = await promoteAttachmentToLibrary(source.snapshot.projectRoot, parsed.data);
      writeReferenceOutcome(res, resObj);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
        return true;
      }
      throw error;
    }
    return true;
  }

  const refDataUrlMatch = pathname.match(REF_ITEM_DATA_URL_PATTERN);
  if (refDataUrlMatch !== null) {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const referenceId = decodeSegment(refDataUrlMatch[1] ?? "");
    if (referenceId === null) {
      writeInvalidInput(res, "参考图 id 不合法。");
      return true;
    }
    try {
      const resObj = await readReferenceImageDataUrl(source.snapshot.projectRoot, referenceId);
      writeReferenceOutcome(
        res,
        resObj,
        resObj.ok ? { dataUrl: resObj.dataUrl, mime: resObj.mime } : undefined,
      );
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: redactSecrets(error.message) } });
        return true;
      }
      throw error;
    }
    return true;
  }

  const refItemMatch = pathname.match(REF_ITEM_ACTION_PATTERN);
  if (refItemMatch !== null) {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const referenceId = decodeSegment(refItemMatch[1] ?? "");
    const action = refItemMatch[2] as "crop" | "meta" | "relink";
    if (referenceId === null) {
      writeInvalidInput(res, "参考图 id 不合法。");
      return true;
    }
    if (action === "meta") {
      const read = await readParsedJsonBody(req, res, false);
      if (!read.ok) return true;
      const parsed = z
        .object({
          intent: z.enum(INTENT_ENUM).optional(),
          characterSubtype: z.enum(SUBTYPE_ENUM).optional(),
          strength: z.enum(STRENGTH_ENUM).optional(),
          title: z.string().max(200).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标题包含非法控制字符").optional(),
          sourceNote: z.string().max(2000).refine((v) => !v.includes("\0"), "来源说明包含非法字符").optional(),
          sourcePlatform: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源平台包含非法控制字符").optional(),
          sourceModel: z.string().max(120).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源模型包含非法控制字符").optional(),
          sourcePrompt: z.string().max(4000).refine((v) => !v.includes("\0"), "来源提示词包含非法字符").optional(),
          sourceUrl: z.string().max(2000).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "来源网址包含非法控制字符").optional(),
          tags: z.array(z.string().max(60).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "标签包含非法控制字符")).max(30).optional(),
          batchNote: z.string().max(500).refine((v) => !v.includes("\0"), "批次备注包含非法字符").optional(),
          realisticFaceNotice: z.boolean().optional(),
        })
        .strict()
        .safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, "参考意图元数据参数不合法。");
        return true;
      }
      const resObj = await updateReferenceMetadata(source.snapshot.projectRoot, referenceId, parsed.data);
      writeReferenceOutcome(res, resObj, resObj.ok ? resObj.item : undefined);
      return true;
    }

    await withLargeUploadSlot(req, res, async () => {
      const read = await readParsedJsonBody(req, res, false, MAX_IMAGE_UPLOAD_BODY_BYTES);
      if (!read.ok) return;

      if (action === "crop") {
        const parsed = z
          .object({
            rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
            croppedPngBase64: z.string().max(MAX_BASE64_IMAGE_CHARS).optional(),
          })
          .strict()
          .safeParse(read.body);
        if (!parsed.success) {
          writeInvalidInput(res, "裁切参数不合法。");
          return;
        }
        try {
          const resObj = await cropReferenceImage(source.snapshot.projectRoot, { referenceId, ...parsed.data });
          writeReferenceOutcome(res, resObj);
        } catch (error: unknown) {
          if (error instanceof CorruptReferencesIndexError) {
            writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
            return;
          }
          throw error;
        }
        return;
      }

      const parsed = z
        .object({
          sourceFilePath: z.string().min(1).max(600).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "路径包含非法控制字符").optional(),
          bytesBase64: z.string().min(1).max(MAX_BASE64_IMAGE_CHARS).optional(),
          fileName: z.string().min(1).max(260).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "文件名包含非法控制字符").optional(),
        })
        .strict()
        .safeParse(read.body);
      if (!parsed.success) {
        writeInvalidInput(res, "单条重连参数不合法。");
        return;
      }
      try {
        const resObj = await relinkSingleReference(source.snapshot.projectRoot, { referenceId, ...parsed.data });
        writeReferenceOutcome(res, resObj, resObj.ok ? resObj.item : undefined);
      } catch (error: unknown) {
        if (error instanceof CorruptReferencesIndexError) {
          writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
          return;
        }
        throw error;
      }
    });
    return true;
  }

  if (pathname === "/api/project/references/relink-batch") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        folderPath: z.string().min(1).max(600).refine((v) => !CONTROL_CHAR_PATTERN.test(v), "目录路径包含非法控制字符"),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "批量重连必须指定本地目录。");
      return true;
    }
    try {
      const resObj = await relinkMissingReferencesFromFolder(source.snapshot.projectRoot, parsed.data.folderPath);
      writeReferenceOutcome(res, resObj);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
        return true;
      }
      throw error;
    }
    return true;
  }

  if (pathname === "/api/project/references/clean-orphans") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        confirmed: z.boolean(),
        relativePaths: z.array(z.string().min(1)).optional(),
        includeUnreferencedItems: z.boolean().optional(),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "清理孤图入参不合法。");
      return true;
    }
    const resObj = await cleanOrphanReferences(source.snapshot.projectRoot, {
      ...parsed.data,
      ...(ctx.trashItem === undefined ? {} : { trashItem: ctx.trashItem }),
    });
    writeReferenceOutcome(res, resObj);
    return true;
  }

  if (pathname === "/api/project/references/assign") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const activeTasks = session.tasks;
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const schema = z.discriminatedUnion("targetType", [
      z.object({
        referenceId: z.string().min(1),
        cropId: z.string().min(1).optional(),
        targetType: z.literal("setting"),
        kind: z.enum(SETTING_KINDS),
        stableId: z.string().min(1),
        note: z.string().max(240).optional(),
      }).strict(),
      z.object({
        referenceId: z.string().min(1),
        cropId: z.string().min(1).optional(),
        targetType: z.literal("keyframe"),
        shotId: z.string().min(1),
        purpose: z.string().min(1).optional(),
        note: z.string().max(240).optional(),
      }).strict(),
      z.object({
        referenceId: z.string().min(1),
        cropId: z.string().min(1).optional(),
        targetType: z.enum(["shot", "video", "freeform"]),
        targetId: z.string().min(1),
        slotIndex: z.number().int().min(1).optional(),
      }).strict(),
    ]);
    const parsed = schema.safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "指派参考图入参不合法。");
      return true;
    }
    try {
      const resObj = await assignReferenceToTarget(source.snapshot.projectRoot, parsed.data);
      if (resObj.ok && parsed.data.targetType !== "freeform" && session.dataSource === source && session.tasks === activeTasks) {
        await activeTasks?.pauseStaleBatchTasks?.("上游参考/定妆/关键帧素材已变更，已暂停未发单排队任务等待重新确认。").catch(() => 0);
      }
      writeReferenceOutcome(res, resObj);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } });
        return true;
      }
      throw error;
    }
    return true;
  }

  if (pathname === "/api/project/references/order-preview") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        modality: z.enum(["image", "video"]),
        model: z.string().optional(),
        modeType: z.string().optional(),
        prompt: z.string().min(1),
        count: z.number().int().positive().optional(),
        aspect: z.string().optional(),
        resolution: z.string().optional(),
        duration: z.string().optional(),
        enableSound: z.boolean().optional(),
        platform: z.string().optional(),
        references: z.array(z.object({
          referenceId: z.string().optional(),
          cropId: z.string().optional(),
          path: z.string().min(1),
          sha256: z.string().min(1),
          intent: z.enum(INTENT_ENUM).optional(),
          strength: z.enum(STRENGTH_ENUM).optional(),
        }).strict()).default([]),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "参考顺序预检入参不合法。");
      return true;
    }
    const extStatus = session.tasks?.getExtensionPlatformStatus?.();
    if (
      extStatus?.effectivePlatform === "dreamina"
      || (extStatus?.extensionEnabled === true && extStatus.activePlatform === "dreamina")
      || parsed.data.platform?.trim().toLowerCase() === "dreamina"
    ) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "dreamina-batch-not-supported",
          message: "当前已启用即梦平台；自由创作即梦任务请走即梦报价确认弹窗，禁止静默降级为本地模拟。",
        },
      });
      return true;
    }
    if (
      extStatus?.extensionEnabled === true
      && extStatus.activePlatform === "libtv"
      && !extStatus.libtvReady
    ) {
      writeJson(res, 200, {
        ok: false,
        error: {
          code: "generation-platform-not-ready",
          message: "当前已启用 LibTV 生成平台，但尚未就绪（请先完善凭据与接口地址），已阻止静默回退到本地模拟。",
        },
      });
      return true;
    }
    const effectivePlatform = extStatus?.effectivePlatform ?? session.tasks?.getPlatformStatus().effectivePlatform ?? "mock";
    const resObj = await previewFreeformOrder(source.snapshot.projectRoot, {
      ...parsed.data,
      activePlatform: effectivePlatform,
      ...(parsed.data.platform === undefined || parsed.data.platform === "auto"
        ? { platform: effectivePlatform }
        : {}),
    });
    writeJson(res, 200, resObj.ok ? { ok: true, data: resObj } : normalizeFailureEnvelope(resObj));
    return true;
  }

  if (pathname === "/api/project/references/model-switch-check") {
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        modality: z.enum(["image", "video"]),
        fromModel: z.string().optional(),
        toModel: z.string().min(1),
        modeType: z.string().optional(),
        references: z.array(z.object({
          referenceId: z.string().optional(),
          cropId: z.string().optional(),
          path: z.string().min(1),
          sha256: z.string().min(1),
          intent: z.enum(INTENT_ENUM).optional(),
          strength: z.enum(STRENGTH_ENUM).optional(),
        }).strict()).default([]),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "切模型兼容检查入参不合法。");
      return true;
    }
    writeJson(res, 200, { ok: true, data: checkModelSwitchCompatibility(parsed.data) });
    return true;
  }

  if (pathname === "/api/project/references/trash") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    const listed = await listSafeTrash(source.snapshot.projectRoot);
    writeJson(res, 200, { ok: true, data: listed });
    return true;
  }

  if (pathname === "/api/project/references/trash/restore") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        entryId: z.string().min(1).max(256),
        targetRelPath: z.string().min(1).max(400).optional(),
        overwrite: z.boolean().optional(),
      })
      .strict()
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "恢复回收站文件入参不合法。");
      return true;
    }
    const outcome = await restoreFileFromSafeTrash(source.snapshot.projectRoot, parsed.data);
    if (!outcome.ok) {
      const status =
        outcome.code === "trash-entry-invalid" || outcome.code === "trash-path-invalid"
          ? 400
          : outcome.code === "trash-entry-not-found"
            ? 404
            : outcome.code === "trash-restore-target-exists"
              ? 409
              : 200;
      writeJson(res, status, { ok: false, error: { code: outcome.code, message: outcome.message } });
      return true;
    }
    if (session.dataSource === source) {
      await session.refreshProject().catch(() => undefined);
    }
    writeJson(res, 200, {
      ok: true,
      data: {
        entryId: outcome.entryId,
        restoredRelPath: outcome.restoredRelPath,
        trashRelPath: outcome.trashRelPath,
      },
    });
    return true;
  }

  if (pathname === "/api/project/references/trash/prune") {
    const source = session.dataSource;
    if (source === null) {
      writeJson(res, 200, notOpenError());
      return true;
    }
    if (session.writeMode === "readonly") {
      writeReadonlyBlocked(res);
      return true;
    }
    const read = await readParsedJsonBody(req, res);
    if (!read.ok) return true;
    const parsed = z
      .object({
        confirmed: z.boolean(),
        entryId: z.string().min(1).max(256).optional(),
        all: z.boolean().optional(),
        olderThanDays: z.number().int().min(0).max(3650).optional(),
      })
      .strict()
      .refine((v) => v.entryId !== undefined || v.all === true || v.olderThanDays !== undefined, {
        message: "请指定要清理的回收站条目、保留天数，或选择清空全部回收站。",
      })
      .safeParse(read.body);
    if (!parsed.success) {
      writeInvalidInput(res, "清理回收站入参不合法。");
      return true;
    }
    const outcome = await pruneSafeTrash(source.snapshot.projectRoot, parsed.data);
    if (!outcome.ok) {
      const status =
        outcome.code === "trash-entry-invalid" || outcome.code === "trash-path-invalid"
          ? 400
          : outcome.code === "trash-entry-not-found"
            ? 404
            : 200;
      writeJson(res, status, { ok: false, error: { code: outcome.code, message: outcome.message } });
      return true;
    }
    writeJson(res, 200, {
      ok: true,
      data: {
        deletedIds: outcome.deletedIds,
        deletedCount: outcome.deletedCount,
        freedBytes: outcome.freedBytes,
        remainingCount: outcome.remainingCount,
      },
    });
    return true;
  }

  return false;
}
