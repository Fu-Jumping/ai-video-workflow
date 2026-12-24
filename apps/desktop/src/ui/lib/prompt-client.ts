// Step 4 关键帧提示词与 Step 5 视频提示词工作台独立 HTTP 客户端（严禁修改 api-client.ts）。
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { SyncReferenceOrderResult } from "../../service/project/cascade-engine.js";
import type {
  MediaAssetView,
  ModelCatalogEntryView,
  ModelCatalogPayload,
  ModelValidationSummary,
  PromptCandidateAssetView,
  PromptOverrideMode,
  PromptReferenceSlot,
  PromptSyncState,
  SoundSubtitleConstraints,
  Step4KeyframeView,
  Step4ShotWorkspaceView,
  Step4WorkspaceView,
  Step5KeyframeGateSummary,
  Step5SegmentLine,
  Step5ShotWorkspaceView,
  Step5TransitionFrameView,
  Step5WorkspaceView,
  UnlinkedReferenceNotice,
} from "../../service/project/prompt-workspace.js";
import type {
  AcknowledgeRecheckInput,
  AcknowledgeRecheckResult,
  RecheckAckScope,
  RecheckReason,
  RecheckReasonKind,
} from "../../service/project/recheck.js";
import type { ReferenceAdherenceStrength, ReferenceIntentTag, ReferenceViewItem } from "./references-client.js";

export type {
  AcknowledgeRecheckInput,
  AcknowledgeRecheckResult,
  MediaAssetView,
  ModelCatalogEntryView,
  ModelCatalogPayload,
  ModelValidationSummary,
  PromptCandidateAssetView,
  PromptOverrideMode,
  PromptReferenceSlot,
  PromptSyncState,
  RecheckAckScope,
  RecheckReason,
  RecheckReasonKind,
  SoundSubtitleConstraints,
  Step4KeyframeView,
  Step4ShotWorkspaceView,
  Step4WorkspaceView,
  Step5KeyframeGateSummary,
  Step5SegmentLine,
  Step5ShotWorkspaceView,
  Step5TransitionFrameView,
  Step5WorkspaceView,
  SyncReferenceOrderResult,
  UnlinkedReferenceNotice,
};

/** 写入系统剪贴板：优先 Clipboard API，无权限或 jsdom 环境回退到隐藏 textarea 选中复制。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退到 DOM 选区复制
  }
  if (typeof document !== "undefined" && document.body) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "-9999px";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      return ok;
    } finally {
      textarea.remove();
    }
  }
  return false;
}

export function formatCanvasCardAndNegativesCopyText(input: {
  title: string;
  promptText?: string;
  canvasCardText?: string;
  negativeConstraints?: readonly string[];
  negativeConstraintsText?: string;
}): string {
  const sections: string[] = [`【${input.title} · 画布执行卡】`];
  const prompt = input.promptText?.trim();
  if (prompt) {
    sections.push(`## 提示词\n${prompt}`);
  }
  const card = input.canvasCardText?.trim();
  if (card) {
    sections.push(`## 画布执行卡\n${card}`);
  }
  const negText =
    input.negativeConstraintsText?.trim() ||
    (input.negativeConstraints && input.negativeConstraints.length > 0
      ? input.negativeConstraints.map((item) => `- ${item}`).join("\n")
      : "");
  if (negText) {
    sections.push(`## 负面约束\n${negText}`);
  }
  return sections.join("\n\n");
}

export function formatExternalAiRepairCopyText(input: {
  stepLabel: string;
  shotLabel: string;
  relPath?: string;
  currentPrompt: string;
  canvasCardText?: string;
  negativeConstraintsText?: string;
  negativeConstraints?: readonly string[];
  warnings?: readonly string[];
}): string {
  const normRel = input.relPath?.replace(/\\/gu, "/").split("#", 1)[0];
  const isMasterPromptSheet =
    normRel === "04_关键帧生成/00_图片发片提示词总单.md" ||
    normRel === "05_视频生成/00_视频发片提示词总单.md";
  const lines: string[] = [
    `优化或返修「${input.stepLabel}」提示词：`,
    "",
    `- 目标位置：${input.shotLabel}${input.relPath ? `（${input.relPath}${isMasterPromptSheet ? "，只读汇总总单" : ""}）` : ""}`,
  ];
  const card = input.canvasCardText?.trim();
  if (card) {
    lines.push("", "## 画布执行卡", card);
  }
  lines.push("", "## 当前提示词", input.currentPrompt.trim() || "（当前为空）");
  const neg =
    input.negativeConstraintsText?.trim() ||
    (input.negativeConstraints && input.negativeConstraints.length > 0
      ? input.negativeConstraints.map((item) => `- ${item}`).join("\n")
      : "");
  if (neg) {
    lines.push("", "## 负面约束", neg);
  }
  if (input.warnings && input.warnings.length > 0) {
    lines.push("", "## 规则提醒", ...input.warnings.map((w) => `- ${w}`));
  }
  lines.push(
    "",
    "## 回写要求",
    ...(isMasterPromptSheet
      ? ["- 该提示词总单为只读汇总，请勿直接修改总单；请改为编辑 `03_分镜与镜头/` 对应源文件，或在桌面端第 4/5 步工作台调整后保存。"]
      : []),
    "- 修改后请执行 `content assemble`、`verify` 与 `review push`。",
    "",
    "## 调整方向",
    "- ",
  );
  return lines.join("\n");
}

/** 切换低上限模型一次删掉多张参考图时，按保留下标顺序重映射 {{Image N}} / {{Mixed N}} 并移除失效引用与多余标点。 */
export function remapPromptForKeptIndexes(
  prompt: string,
  totalSlots: number,
  keptIndexes: readonly number[],
): string {
  const oldSlotToNewSlot = new Map<number, number>();
  keptIndexes.forEach((oldIdx, newIdx) => {
    oldSlotToNewSlot.set(oldIdx + 1, newIdx + 1);
  });
  return prompt
    .replace(
      /\{\{\s*(Image|Mixed)\s+(\d+)\s*\}\}(?:\s*[（(][^）)]*[）)])?/gu,
      (full, kind: string, numStr: string) => {
        const oldSlot = Number.parseInt(numStr, 10);
        if (oldSlot < 1 || oldSlot > totalSlots) return full;
        const nextSlot = oldSlotToNewSlot.get(oldSlot);
        if (nextSlot === undefined) return "";
        return full.replace(/\{\{\s*(?:Image|Mixed)\s+\d+\s*\}\}/u, `{{${kind} ${nextSlot}}}`);
      },
    )
    .replace(/、(?:\s*、)+/gu, "、")
    .replace(/,(?:\s*,)+/gu, ",")
    .replace(/([参考对应：:]\s*)[、,]+[\s、,]*/gu, "$1")
    .replace(/(^|\n)[ 、,]+(?=\{\{)/gu, "$1")
    .replace(/(Reference)[,\s]+(?=\{\{)/gu, "$1 ")
    .replace(/[ 、,]+(?=[。.\n]|$)/gu, "")
    .trim();
}

async function callPromptApi<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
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

export interface Step4PreviewRequest {
  shotId: string;
  keyframeId: string;
  modelKey?: string;
  platform?: "gpt-image-2" | "midjourney";
  params?: Record<string, unknown>;
  avoidMode?: PromptOverrideMode;
  avoidTerms?: string[];
  avoidTermsEn?: string[];
  referenceOrder?: PromptReferenceSlot[];
  leadText?: string;
  visualBody?: string;
  assembledPrompt?: string;
  manualEdit?: boolean;
}

export type Step4SaveRequest = Step4PreviewRequest;

export interface Step5PreviewRequest {
  shotId: string;
  modelKey?: string;
  modeType?: string;
  params?: Record<string, unknown>;
  includeSegmentDuration?: boolean;
  styleLimitMode?: PromptOverrideMode;
  styleLimit?: string;
  soundConstraints?: SoundSubtitleConstraints;
  referenceOrder?: PromptReferenceSlot[];
  leadBinding?: string;
  overviewTask?: string;
  segmentLines?: string[];
  tailStyle?: string;
  assembledPrompt?: string;
  manualEdit?: boolean;
}

export type Step5SaveRequest = Step5PreviewRequest;

export const promptClient = {
  getStep4(): Promise<Step4WorkspaceView> {
    return callPromptApi("GET", "/api/project/prompts/step4");
  },

  previewStep4(input: Step4PreviewRequest): Promise<Step4KeyframeView> {
    return callPromptApi("POST", "/api/project/prompts/step4/preview", input);
  },

  saveStep4(input: Step4SaveRequest): Promise<{ keyframe: Step4KeyframeView; snapshotRelPath: string; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step4/save", input);
  },

  syncAutoStep4(shotId?: string): Promise<{ updatedRelPaths: string[]; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step4/sync-auto", shotId ? { shotId } : {});
  },

  addKeyframe(input: { shotId: string; segmentNumber?: number; moment?: string }): Promise<Step4ShotWorkspaceView> {
    return callPromptApi("POST", "/api/project/prompts/step4/keyframes/add", input);
  },

  deleteKeyframe(input: { shotId: string; keyframeId: string }): Promise<Step4ShotWorkspaceView> {
    return callPromptApi("POST", "/api/project/prompts/step4/keyframes/delete", input);
  },

  toggleShotKeyframes(input: {
    shotId: string;
    action: "skip" | "enable";
    segmentNumber?: number;
    moment?: string;
  }): Promise<Step4ShotWorkspaceView> {
    return callPromptApi("POST", "/api/project/prompts/step4/keyframes/toggle-shot", input);
  },

  resolveStep4Conflict(input: {
    shotId: string;
    keyframeId: string;
    action: "merge" | "reset-to-upstream" | "acknowledge-upstream";
    mergedPrompt?: string;
  }): Promise<{ keyframe: Step4KeyframeView; snapshotRelPath: string; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step4/resolve-conflict", input);
  },

  getStep5(): Promise<Step5WorkspaceView> {
    return callPromptApi("GET", "/api/project/prompts/step5");
  },

  previewStep5(input: Step5PreviewRequest): Promise<Step5ShotWorkspaceView> {
    return callPromptApi("POST", "/api/project/prompts/step5/preview", input);
  },

  saveStep5(input: Step5SaveRequest): Promise<{ shot: Step5ShotWorkspaceView; snapshotRelPath: string; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step5/save", input);
  },

  syncAutoStep5(shotId?: string): Promise<{ updatedRelPaths: string[]; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step5/sync-auto", shotId ? { shotId } : {});
  },

  resolveStep5Conflict(input: {
    shotId: string;
    action: "merge" | "reset-to-upstream" | "acknowledge-upstream";
    mergedPrompt?: string;
  }): Promise<{ shot: Step5ShotWorkspaceView; snapshotRelPath: string; summaryWarnings?: string[] }> {
    return callPromptApi("POST", "/api/project/prompts/step5/resolve-conflict", input);
  },

  promoteCandidate(input: {
    shotId: string;
    identityKey: string;
    version: number;
    candidate: number;
    action: "attach-as-ref" | "save-to-library";
    intent?: ReferenceIntentTag;
    strength?: ReferenceAdherenceStrength;
    sourceNote?: string;
  }): Promise<{ deduplicated: boolean; item: ReferenceViewItem; slot: PromptReferenceSlot }> {
    return callPromptApi("POST", "/api/project/prompts/promote-candidate", input);
  },

  selectCandidate(input: {
    shotId: string;
    identityKey: string;
    version: number;
    candidate: number;
  }): Promise<{ candidate: MediaAssetView }> {
    return callPromptApi("POST", "/api/media/select", input);
  },

  reviewCandidate(input: {
    shotId: string;
    identityKey: string;
    version: number;
    candidate: number;
    decision: "accepted" | "needs-recheck" | "rejected";
    note?: string;
  }): Promise<{ candidate: MediaAssetView }> {
    return callPromptApi("POST", "/api/media/review", input);
  },

  getModelCatalog(): Promise<ModelCatalogPayload> {
    return callPromptApi("GET", "/api/project/prompts/model-catalog");
  },

  acknowledgeRecheck(input: {
    shotId: string;
    scope?: RecheckAckScope;
    reasonKinds?: RecheckReasonKind[];
  }): Promise<AcknowledgeRecheckResult> {
    return callPromptApi("POST", "/api/project/recheck/acknowledge", input);
  },

  syncReferenceOrder(input: {
    shotId: string;
    sourceStep: "step4" | "step5";
    referenceOrder: PromptReferenceSlot[];
    keyframeId?: string;
  }): Promise<SyncReferenceOrderResult> {
    return callPromptApi("POST", "/api/project/prompts/sync-reference-order", input);
  },

  resetShotOverride(input: {
    shotId: string;
    step?: "step4" | "step5" | "all";
    keyframeId?: string;
  }): Promise<{
    shotId: string;
    step: "step4" | "step5" | "all";
    step4Shot?: Step4ShotWorkspaceView;
    step5Shot?: Step5ShotWorkspaceView;
    summaryWarnings?: string[];
  }> {
    return callPromptApi("POST", "/api/project/prompts/reset-shot-override", input);
  },

  projectDocuments(step: "images" | "videos"): Promise<{ documents: Array<{ id: string; relPath: string; title: string; content: string }> }> {
    return callPromptApi("GET", `/api/project/documents?step=${step}`);
  },
};
