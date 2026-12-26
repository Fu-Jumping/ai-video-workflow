// 桌面端参考库轻量 HTTP 客户端。
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS,
  getDefaultVideoMode,
  getVideoRefLimits,
} from "cranefilm/lib/libtv/model-catalog";
import type { AppSettingsView } from "./types.js";
import type { TaskView } from "../../service/tasks/types.js";
import type {
  CharacterReferenceSubtype,
  ReferenceAdherenceStrength,
  ReferenceDocumentViewItem,
  ReferenceFilterTab,
  ReferenceIntentTag,
  ReferenceViewItem,
} from "../../service/references/types.js";
import type { OrphanReferenceFile } from "../../service/references/library.js";
import type { SafeTrashEntry, SafeTrashEntryKind, SafeTrashListResult } from "../../service/references/trash.js";

export interface ModelSwitchCheckResult {
  allowed: boolean;
  needsConfirmation?: boolean;
  level?: "ok" | "confirm" | "blocked";
  fromModel?: string;
  toModel: string;
  maxRefs: number;
  overflowIndexes: number[];
  message: string;
  reason?: string;
  warnings: string[];
  blockers: string[];
  droppedItems: Array<{ referenceId?: string; reason: string }>;
}

export type {
  CharacterReferenceSubtype,
  OrphanReferenceFile,
  ReferenceAdherenceStrength,
  ReferenceDocumentViewItem,
  ReferenceFilterTab,
  ReferenceIntentTag,
  ReferenceViewItem,
  SafeTrashEntry,
  SafeTrashEntryKind,
  SafeTrashListResult,
};

export interface CatalogModelChoice {
  key: string;
  name: string;
  modality: "image" | "video";
  maxRefs: number;
}

export const IMAGE_MODEL_CHOICES: readonly CatalogModelChoice[] = LIBTV_IMAGE_MODELS.map((m) => ({
  key: m.key,
  name: m.name,
  modality: "image",
  maxRefs: m.imageRefMax ?? 0,
}));

export const VIDEO_MODEL_CHOICES: readonly CatalogModelChoice[] = LIBTV_VIDEO_MODELS.map((m) => {
  const mode = getDefaultVideoMode(m, "image2video");
  const limits = getVideoRefLimits(m, mode);
  const maxRefs = limits.mixed2videoConfig?.imageMax ?? limits.max ?? 0;
  return {
    key: m.key,
    name: m.name,
    modality: "video",
    maxRefs,
  };
});

export const DEFAULT_IMAGE_MODEL = DEFAULT_IMAGE_MODEL_KEY;
export const DEFAULT_VIDEO_MODEL = DEFAULT_VIDEO_MODEL_KEY;

async function callApi<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const bridge = getDesktopBridge();
  const res = await bridge.apiRequest(method, path, body);
  if (res.status === 0 || res.body === null || typeof res.body !== "object") {
    throw new ApiError("service-unreachable", "本地服务未响应，请重试", res.status);
  }
  const payload = res.body as { ok?: unknown; data?: T; error?: { code?: string; message?: string } };
  if (payload.ok === false) {
    throw new ApiError(payload.error?.code ?? "request-failed", payload.error?.message ?? "请求失败", res.status);
  }
  if (payload.ok === true && "data" in payload) {
    return payload.data as T;
  }
  if (res.status >= 400) {
    throw new ApiError("unexpected-response", `服务响应异常（${res.status}）`, res.status);
  }
  return res.body as T;
}

export const referencesClient = {
  list(filter: ReferenceFilterTab = "all"): Promise<{
    items: ReferenceViewItem[];
    documents?: ReferenceDocumentViewItem[];
    counts: Record<ReferenceFilterTab, number>;
    orphans: OrphanReferenceFile[];
  }> {
    return callApi("GET", `/api/project/references?filter=${encodeURIComponent(filter)}`);
  },

  importAsset(input: {
    sourceFilePath?: string;
    bytesBase64?: string;
    fileName?: string;
    origin?: "external" | "freeform_gen" | "promoted_candidate";
    allowVideo?: boolean;
    title?: string;
    sourceNote?: string;
    sourcePlatform?: string;
    sourceModel?: string;
    sourcePrompt?: string;
    sourceUrl?: string;
    tags?: string[];
    batchNote?: string;
    intent?: ReferenceIntentTag;
    characterSubtype?: CharacterReferenceSubtype;
    strength?: ReferenceAdherenceStrength;
    realisticFaceNotice?: boolean;
  }): Promise<{ deduplicated: boolean; item: ReferenceViewItem; similarHits: Array<{ id: string; fileName: string; distance: number }> }> {
    return callApi("POST", "/api/project/references/import", input);
  },

  importDoc(input: {
    filePaths: string[];
    title?: string;
    sourceNote?: string;
    sourcePlatform?: string;
    sourceModel?: string;
    sourcePrompt?: string;
    sourceUrl?: string;
    tags?: string[];
    batchNote?: string;
  }): Promise<{
    imported: number;
    deduplicated: number;
    items: ReferenceDocumentViewItem[];
    warnings: string[];
  }> {
    return callApi("POST", "/api/project/references/import-doc", input);
  },

  promoteAttachment(input: {
    attachmentRelativePath: string;
    fileName?: string;
    sourceNote?: string;
    intent?: ReferenceIntentTag;
    characterSubtype?: CharacterReferenceSubtype;
    strength?: ReferenceAdherenceStrength;
  }): Promise<{ deduplicated: boolean; item: ReferenceViewItem }> {
    return callApi("POST", "/api/project/references/promote", input);
  },

  readDataUrl(referenceId: string): Promise<{ dataUrl: string; mime: string }> {
    return callApi("GET", `/api/project/references/${encodeURIComponent(referenceId)}/data-url`);
  },

  crop(
    referenceId: string,
    rect: { x: number; y: number; width: number; height: number },
    croppedPngBase64?: string,
  ): Promise<{ crop: { id: string; relativePath: string; sha256: string }; item: ReferenceViewItem }> {
    return callApi("POST", `/api/project/references/${encodeURIComponent(referenceId)}/crop`, {
      rect,
      ...(croppedPngBase64 ? { croppedPngBase64 } : {}),
    });
  },

  updateMeta(
    referenceId: string,
    patch: {
      intent?: ReferenceIntentTag;
      characterSubtype?: CharacterReferenceSubtype;
      strength?: ReferenceAdherenceStrength;
      title?: string;
      sourceNote?: string;
      sourcePlatform?: string;
      sourceModel?: string;
      sourcePrompt?: string;
      sourceUrl?: string;
      tags?: string[];
      batchNote?: string;
      realisticFaceNotice?: boolean;
    },
  ): Promise<ReferenceViewItem> {
    return callApi("POST", `/api/project/references/${encodeURIComponent(referenceId)}/meta`, patch);
  },

  relinkSingle(
    referenceId: string,
    input: { sourceFilePath?: string; bytesBase64?: string; fileName?: string },
  ): Promise<ReferenceViewItem> {
    return callApi("POST", `/api/project/references/${encodeURIComponent(referenceId)}/relink`, input);
  },

  relinkBatch(folderPath: string): Promise<{ relinkedCount: number; relinkedIds: string[]; stillMissingIds: string[] }> {
    return callApi("POST", "/api/project/references/relink-batch", { folderPath });
  },

  ingestMedia(
    input:
      | {
          mode?: "batch";
          sourceDir: string;
          category?: "auto" | "character" | "scene" | "prop" | "style" | "transition";
          approve?: boolean;
          enable?: boolean;
          dryRun?: boolean;
          platform?: string;
          model?: string;
          prompt?: string;
          note?: string;
          sourceUrl?: string;
          skipDuplicates?: boolean;
        }
      | {
          mode?: "files";
          targets: string[];
          files: string[];
          dryRun?: boolean;
          platform?: string;
          model?: string;
          prompt?: string;
          note?: string;
          sourceUrl?: string;
        },
  ): Promise<{
    mode: "batch" | "files";
    dryRun: boolean;
    importedCount: number;
    skippedCount: number;
    duplicateCount: number;
    skippedDuplicateCount?: number;
    reportPath: string | null;
  }> {
    return callApi("POST", "/api/media/ingest", input);
  },

  cleanOrphans(input: {
    confirmed: boolean;
    relativePaths?: string[];
    includeUnreferencedItems?: boolean;
  }): Promise<{ trashed: Array<{ relativePath: string; method: "os-trash" | "avw-trash"; trashPath?: string }> }> {
    return callApi("POST", "/api/project/references/clean-orphans", input);
  },

  listTrash(): Promise<SafeTrashListResult> {
    return callApi("GET", "/api/project/references/trash");
  },

  restoreTrash(input: {
    entryId: string;
    targetRelPath?: string;
    overwrite?: boolean;
  }): Promise<{ entryId: string; restoredRelPath: string; trashRelPath: string }> {
    return callApi("POST", "/api/project/references/trash/restore", input);
  },

  pruneTrash(input: {
    confirmed: boolean;
    entryId?: string;
    all?: boolean;
    olderThanDays?: number;
  }): Promise<{ deletedIds: string[]; deletedCount: number; freedBytes: number; remainingCount: number }> {
    return callApi("POST", "/api/project/references/trash/prune", input);
  },

  assign(
    input:
      | { referenceId: string; cropId?: string; targetType: "setting"; kind: "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style"; stableId: string; note?: string }
      | { referenceId: string; cropId?: string; targetType: "keyframe"; shotId: string; purpose?: string; note?: string }
      | { referenceId: string; cropId?: string; targetType: "shot" | "video" | "freeform"; targetId: string; slotIndex?: number },
  ): Promise<{ targetType: string; mountedSha256: string; relativePath: string; creditsUsed: number; item: ReferenceViewItem }> {
    return callApi("POST", "/api/project/references/assign", input);
  },

  adoptAsSetting(input: {
    kind: "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style";
    stableId: string;
    sourceRelativePath?: string;
    bytesBase64?: string;
    fileName?: string;
    note?: string;
  }): Promise<{ brief: unknown; adoptedRelativePath: string; sha256: string; creditsUsed: 0 }> {
    return callApi("POST", "/api/project/setting-media/adopt", input);
  },

  listTasks(): Promise<{ tasks: TaskView[] }> {
    return callApi("GET", "/api/tasks");
  },

  redownloadTask(taskId: string): Promise<TaskView> {
    return callApi("POST", `/api/tasks/${encodeURIComponent(taskId)}/redownload`, {});
  },

  recheckRemoteTask(taskId: string): Promise<TaskView> {
    return callApi("POST", `/api/tasks/${encodeURIComponent(taskId)}/recheck-remote`, {});
  },

  retryFailedTask(
    taskId: string,
    options?: { confirmed?: boolean; authorizedBy?: string },
  ): Promise<TaskView> {
    const body: Record<string, unknown> = {};
    if (options?.confirmed === true) body.confirmed = true;
    if (options?.authorizedBy) body.authorizedBy = options.authorizedBy;
    return callApi("POST", `/api/tasks/${encodeURIComponent(taskId)}/retry-failed`, body);
  },

  getSettings(): Promise<AppSettingsView> {
    return callApi("GET", "/api/settings");
  },
};
