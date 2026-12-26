// Step 6 成片时间线 v2、静态/实时预演、导出预检与三路线导出轻量 HTTP 客户端（不触碰 api-client.ts）。
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type {
  AudioTrackExtensionItemStored,
  AudioTrackKind,
  AudioTracksExtensionStored,
  SequenceAudioTrackAvailability,
  SequenceAudioTrackView,
  SequenceClipType,
  SequenceFitMode,
  SequenceRecalculationAlert,
  SequenceSegmentView,
  SequenceSubtitleView,
  SequenceTableView,
  SubtitleObsoleteReason,
} from "../../service/project/sequence-store.js";
import type {
  DeleteProjectAudioData,
  ImportProjectAudioData,
  ImportProjectAudioInput,
  ProjectAudioAssetItem,
} from "../../service/project/audio-library.js";
import type {
  ExportAudioTracksSummary,
  ExportAudioTrackWarning,
  ExportPlanAudioClip,
  ExportPreflight,
  ExportPreflightAudioSummary,
  ExportPreflightIssue,
  ExportPreflightReport,
  ExportRouteId,
  ExportSummaryAudioExtension,
  MissingClipStrategy,
} from "../../service/export/types.js";
import type { ReferenceViewItem } from "../../service/references/types.js";
import type { TaskView } from "../../service/tasks/types.js";

export type {
  AudioTrackExtensionItemStored,
  AudioTrackKind,
  AudioTracksExtensionStored,
  DeleteProjectAudioData,
  ExportAudioTracksSummary,
  ExportAudioTrackWarning,
  ExportPlanAudioClip,
  ExportPreflight,
  ExportPreflightAudioSummary,
  ExportPreflightIssue,
  ExportPreflightReport,
  ExportRouteId,
  ExportSummaryAudioExtension,
  ImportProjectAudioData,
  ImportProjectAudioInput,
  MissingClipStrategy,
  ProjectAudioAssetItem,
  SequenceAudioTrackAvailability,
  SequenceAudioTrackView,
  SequenceClipType,
  SequenceFitMode,
  SequenceRecalculationAlert,
  SequenceSegmentView,
  SequenceSubtitleView,
  SequenceTableView,
  SubtitleObsoleteReason,
};

export interface SequenceUsagePutPayload {
  usageId: string;
  shotId: string;
  storyboardIds: string[];
  clipType: SequenceClipType;
  draftRelativePath?: string;
  trimStartSeconds?: number;
  trimEndSeconds?: number;
  availableDurationSnapshot?: number | null;
  audioEnabled?: boolean;
  audioVolume?: number;
  fitModeOverride?: SequenceFitMode;
  note?: string;
}

export interface SequenceSubtitlePutPayload {
  id: string;
  primaryText: string;
  secondaryText: string;
  speaker: string;
  anchorUsageId: string | null;
  offsetStart: number;
  offsetEnd: number;
  absStart: null;
  absEnd: null;
  staleScript?: boolean;
  obsoleteReason?: SubtitleObsoleteReason;
}

export interface EdlChecklistItem {
  id: string;
  watchOrder: number;
  shotId: string;
  sceneId: string;
  category: "转场/叠化" | "黑场/渐亮/切黑" | "日期/字幕/片名" | "片段拼贴复用" | "后期包装";
  description: string;
  sourcePath: string;
  checked: boolean;
  checkedAt: string | null;
}

export interface EdlChecklistView {
  roughCutEnabled: boolean;
  edlRelPath: string;
  edlFileExists: boolean;
  updatedAt: string | null;
  totalCount: number;
  checkedCount: number;
  items: EdlChecklistItem[];
}

export interface ExportTriggerV2Input {
  sequenceFingerprint: string;
  routes?: ExportRouteId[];
  missingStrategy?: MissingClipStrategy;
  burnSubtitles?: boolean;
  aspectRatio?: string;
  ffmpegPath?: string;
}

async function callDelivery<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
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
    throw new ApiError("unexpected-response", `请求失败（HTTP ${res.status}）`, res.status);
  }
  return res.body as T;
}

export const deliveryClient = {
  getSequenceV2(): Promise<SequenceTableView> {
    return callDelivery("GET", "/api/sequence");
  },

  putSequenceV2(payload: {
    usages: SequenceUsagePutPayload[];
    subtitles: SequenceSubtitlePutPayload[];
    audioTracksExtension?: AudioTracksExtensionStored;
    expectedSequenceFingerprint?: string | null;
  }): Promise<SequenceTableView> {
    return callDelivery("PUT", "/api/sequence", {
      schemaVersion: 2,
      usages: payload.usages,
      subtitles: payload.subtitles,
      audioTracksExtension: payload.audioTracksExtension ?? { tracks: [] },
      ...(payload.expectedSequenceFingerprint !== undefined ? { expectedSequenceFingerprint: payload.expectedSequenceFingerprint } : {}),
    });
  },

  preflightExport(
    input: {
      routes?: ExportRouteId[];
      ffmpegPath?: string | null;
      skipFfmpegBinaryCheck?: boolean;
      missingStrategy?: MissingClipStrategy;
      burnSubtitles?: boolean;
    } = {},
  ): Promise<ExportPreflightReport> {
    return callDelivery("POST", "/api/export/preflight", input);
  },

  triggerExportV2(input: ExportTriggerV2Input): Promise<TaskView> {
    return callDelivery("POST", "/api/export", input);
  },

  getEdlChecklist(): Promise<EdlChecklistView> {
    return callDelivery("GET", "/api/delivery/edl-checklist");
  },

  toggleEdlChecklistItem(input: { itemId: string; checked: boolean }): Promise<{
    itemId: string;
    checked: boolean;
    updatedAt: string;
  }> {
    return callDelivery("POST", "/api/delivery/edl-checklist/toggle", input);
  },

  async listFreeDraftVideos(): Promise<ReferenceViewItem[]> {
    const data = await callDelivery<{ items?: ReferenceViewItem[] }>("GET", "/api/project/references?filter=freeform_gen");
    return (data.items ?? []).filter((item) => item.mediaKind === "video" && item.relativePath.startsWith("assets/library/drafts/"));
  },

  async listAudioAssets(): Promise<ProjectAudioAssetItem[]> {
    const data = await callDelivery<{ assets?: ProjectAudioAssetItem[] }>("GET", "/api/sequence/audio/assets");
    return data.assets ?? [];
  },

  importAudioAsset(input: {
    sourcePath?: string;
    fileName?: string;
    contentBase64?: string;
  }): Promise<ImportProjectAudioData> {
    return callDelivery("POST", "/api/sequence/audio/import", input);
  },

  deleteAudioAsset(relativePath: string): Promise<DeleteProjectAudioData> {
    return callDelivery("POST", "/api/sequence/audio/assets/delete", { relativePath });
  },
};
