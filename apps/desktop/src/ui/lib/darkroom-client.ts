import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type {
  GenerationCatalogData,
  GenerationCatalogItem,
  GenerationPickingQueueData,
  PickingActiveVariantItem,
  PickingCandidateItem,
  PickingQueueEntry,
} from "../../service/project/generation-catalog.js";
import { ApiError, desktopClient } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import { shotKeyOf } from "./shot-label.js";
import type { EndpointBody } from "./types.js";

export type {
  GenerationCatalogData,
  GenerationCatalogItem,
  GenerationPickingQueueData,
  PickingActiveVariantItem,
  PickingCandidateItem,
  PickingQueueEntry,
};

export interface GenerationHandoffHint {
  tab?: "pick" | "tasks";
  shotId?: string;
  settingId?: string;
  taskId?: string;
  category?: "all" | "setting" | "keyframe" | "video" | "selected";
  entryKey?: string;
  openBatchModal?: boolean;
}

let pendingGenerationHandoff: GenerationHandoffHint | null = null;

export function setGenerationHandoff(hint: GenerationHandoffHint): void {
  pendingGenerationHandoff = { ...hint };
}

export function consumeGenerationHandoff(): GenerationHandoffHint | null {
  const current = pendingGenerationHandoff;
  pendingGenerationHandoff = null;
  return current;
}

export function clearGenerationHandoff(): void {
  pendingGenerationHandoff = null;
}

export function readHashQueryParams(): URLSearchParams {
  const rawHash = window.location.hash.replace(/^#\/?/u, "");
  const queryIndex = rawHash.indexOf("?");
  return queryIndex === -1 ? new URLSearchParams() : new URLSearchParams(rawHash.slice(queryIndex + 1));
}

function isStructuredError(body: unknown): body is { ok: false; error: { code: string; message: string } } {
  return (
    typeof body === "object"
    && body !== null
    && (body as { ok?: unknown }).ok === false
    && typeof (body as { error?: unknown }).error === "object"
    && (body as { error?: unknown }).error !== null
    && (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function call<T>(method: ApiRequestMethod, path: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, path, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    throw new ApiError(result.body.error.code, result.body.error.message, result.status);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

function isMissingEndpointStub(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.code === "service-unreachable" || error.status === 404;
}

function isCatalogPayload(value: unknown): value is GenerationCatalogData {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<GenerationCatalogData>;
  return Array.isArray(v.items) && typeof v.summary === "object" && v.summary !== null;
}

function isPickingQueuePayload(value: unknown): value is GenerationPickingQueueData {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<GenerationPickingQueueData>;
  return Array.isArray(v.items) && typeof v.counts === "object" && v.counts !== null;
}

export async function getGenerationCatalog(): Promise<GenerationCatalogData> {
  const emptyCatalog = (): GenerationCatalogData => ({
    checkedAt: new Date().toISOString(),
    activePlatform: "mock",
    effectivePlatform: "mock",
    libtvReady: false,
    pricingUpdatedAt: "",
    defaultImageModel: "lib-image-2.6-s",
    defaultVideoModel: "star-video2.5",
    summary: { total: 0, setting: 0, keyframe: 0, video: 0, missing: 0, needsRecheck: 0, unreviewed: 0 },
    items: [],
  });
  try {
    const payload = await call<unknown>("GET", "/api/generation/catalog");
    return isCatalogPayload(payload) ? payload : emptyCatalog();
  } catch (error: unknown) {
    if (error instanceof ApiError && error.code === "not-open") throw error;
    if (!isMissingEndpointStub(error)) throw error;
    return emptyCatalog();
  }
}

export async function getGenerationPickingQueue(): Promise<GenerationPickingQueueData> {
  try {
    const payload = await call<unknown>("GET", "/api/generation/picking-queue");
    if (isPickingQueuePayload(payload)) return payload;
  } catch (error: unknown) {
    if (error instanceof ApiError && error.code === "not-open") throw error;
    if (!isMissingEndpointStub(error)) throw error;
  }
  const queue = await desktopClient.reviewQueue();
  const items: PickingQueueEntry[] = [];
  for (const shot of queue.shots) {
    for (const record of shot.records) {
      const isVideo = record.identityKey.startsWith("video:");
      const readableShotName = shot.displayName?.trim() || shotKeyOf(shot.shotId);
      items.push({
        entryKey: record.identityKey,
        identityKey: record.identityKey,
        kindGroup: isVideo ? "video" : "keyframe",
        category: isVideo ? "video" : "keyframe",
        categoryLabel: record.categoryLabel,
        objectId: shot.shotId,
        objectLabel: `${readableShotName} · ${record.purposeLabel}`,
        purpose: record.identityKey.split("/").slice(1).join("/") || record.purposeLabel,
        purposeLabel: record.purposeLabel,
        ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
        shotId: shot.shotId,
        displayName: record.displayName,
        mediaType: isVideo ? "video" : "image",
        references: [],
        hasSelection: record.selected !== null,
        allReady: shot.reviewed,
        needsPick: !shot.reviewed,
        upstreamChanged: record.assets.some((a) => a.humanState === "needs-recheck" || a.markedNeedsRecheck),
        selectedCandidate: record.selected,
        candidates: record.assets.map((asset) => ({
          version: asset.version,
          candidate: asset.candidate,
          fileName: asset.fileName,
          relativePath: asset.absolutePath,
          fileFound: asset.fileFound,
          selected: asset.selected,
          primary: asset.primary === true,
          humanState: asset.humanState,
          humanStateLabel: asset.humanStateLabel,
          reviewStatusLabel: asset.reviewStatusLabel,
          ...(asset.reviewReason ? { reviewReason: asset.reviewReason } : {}),
          ...(asset.markedNeedsRecheck ? { markedNeedsRecheck: true } : {}),
          platformStatus: "completed",
          downloadStatus: asset.fileFound ? "downloaded" : "missing",
        })),
        jumpRoute: isVideo ? "videos" : "images",
        jumpParams: { shot: shot.shotId },
      });
    }
  }
  return {
    derivedAt: queue.derivedAt,
    counts: {
      total: items.length,
      unpicked: items.filter((i) => i.needsPick).length,
      setting: 0,
      keyframe: items.filter((i) => i.kindGroup === "keyframe").length,
      video: items.filter((i) => i.kindGroup === "video").length,
      selected: items.filter((i) => i.allReady).length,
      upstreamChanged: items.filter((i) => i.upstreamChanged).length,
    },
    items,
  };
}

export function selectMedia(input: {
  shotId?: string;
  settingId?: string;
  identityKey: string;
  version: number;
  candidate: number;
}): Promise<{ candidate: unknown }> {
  return call<{ candidate: unknown }>("POST", "/api/media/select", input);
}

export function reviewMedia(input: {
  shotId?: string;
  settingId?: string;
  identityKey: string;
  version: number;
  candidate: number;
  decision: "accepted" | "needs-recheck" | "rejected";
  note?: string;
}): Promise<{ candidate: unknown }> {
  return call<{ candidate: unknown }>("POST", "/api/media/review", input);
}

export interface MediaIngestResponse {
  mode: "batch" | "files";
  dryRun: boolean;
  importedCount: number;
  skippedCount: number;
  duplicateCount: number;
  skippedDuplicateCount?: number;
  reportPath: string | null;
  items: Array<{
    target: string;
    category: string;
    subtag?: string;
    relativePath: string;
    needsReview?: boolean;
    duplicateOf?: string | null;
  }>;
}

export function toggleMediaVariant(input: {
  identityKey: string;
  fileName: string;
  enabled: boolean;
  subtag?: string;
}): Promise<{ identityKey: string; activeVariants: PickingActiveVariantItem[] }> {
  return call<{ identityKey: string; activeVariants: PickingActiveVariantItem[] }>(
    "POST",
    "/api/media/variants/toggle",
    input,
  );
}

export function updateMediaDefects(input: {
  identityKey: string;
  version: number;
  candidate: number;
  knownDefects: string[];
}): Promise<{
  identityKey: string;
  version: number;
  candidate: number;
  fileName: string;
  knownDefects: string[];
}> {
  return call("POST", "/api/media/defects", input);
}

export function ingestMedia(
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
): Promise<MediaIngestResponse> {
  return call<MediaIngestResponse>("POST", "/api/media/ingest", input);
}

export const darkroomClient = {
  getGenerationCatalog,
  getGenerationPickingQueue,
  selectMedia,
  reviewMedia,
  toggleMediaVariant,
  updateMediaDefects,
  ingestMedia,
};
