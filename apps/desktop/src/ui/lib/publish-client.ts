// Step 7 独立发布物料 HTTP 客户端（不触碰 api-client.ts，严禁读取顺序表 .cranefilm/sequence.json）。
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { CoverCropExportResult } from "../../service/publish/cover-crop.js";
import type { PublishLeakHit } from "../../service/publish/leak-scan.js";
import type { CoverRatio, PlatformMetrics, PublishBundle, PublishPlatformId } from "../../service/publish/types.js";

export type {
  CoverCropExportResult,
  CoverRatio,
  PlatformMetrics,
  PublishBundle,
  PublishLeakHit,
  PublishPlatformId,
};

export interface PublishWorkspacePayload {
  bundle: PublishBundle;
  leaks: PublishLeakHit[];
  metrics: Record<PublishPlatformId, PlatformMetrics>;
  draftSource?: "ai" | "offline-fallback";
  modelLabel?: string;
  fallbackReason?: string | null;
}

export interface CoverCandidateSourceItem {
  relPath: string;
  label: string;
  group: "封面素材" | "设定原图" | "关键帧" | "参考素材";
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp";
}

async function callPublish<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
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

export const publishClient = {
  getWorkspace(): Promise<PublishWorkspacePayload> {
    return callPublish("GET", "/api/publish");
  },

  saveWorkspace(bundle: PublishBundle): Promise<PublishWorkspacePayload> {
    return callPublish("PUT", "/api/publish", bundle);
  },

  cleanLeaks(bundle: PublishBundle): Promise<PublishWorkspacePayload> {
    return callPublish("POST", "/api/publish/clean-leaks", { bundle });
  },

  listCoverSources(): Promise<{ sources: CoverCandidateSourceItem[] }> {
    return callPublish("GET", "/api/publish/cover/sources");
  },

  cropCover(input: {
    sourceRelPath?: string | null;
    ratio: CoverRatio;
    crop: { x: number; y: number; width: number; height: number };
    croppedPngBase64?: string;
  }): Promise<CoverCropExportResult> {
    return callPublish("POST", "/api/publish/cover/crop", input);
  },

  uploadCover(input: {
    sourceFilePath?: string;
    bytesBase64?: string;
    fileName?: string;
  }): Promise<{
    masterCoverRelPath: string;
    width: number;
    height: number;
    format: "png" | "jpeg" | "webp";
  }> {
    return callPublish("POST", "/api/publish/cover/upload", input);
  },
};
