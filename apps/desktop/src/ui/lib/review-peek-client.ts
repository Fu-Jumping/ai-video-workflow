// UI-2B 独立客户端：只读原内容速览、冲突按最新内容重算、生成任务取消及创作者友好显示脱敏辅助。
import type { DismissReviewFilesResult } from "cranefilm/lib/review-queue";
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type {
  AcceptReviewFilesResult,
  ApplyPartialReviewFileInput,
  ApplyPartialReviewFileResult,
  ArchiveResolvedReviewBatchesOptions,
  ArchiveResolvedReviewBatchesResult,
  AutoSummaryFileClassification,
  AutoSummaryTier,
  ExternalReviewBatch,
  ExternalReviewBatchView,
  ExternalReviewFieldDiff,
  ExternalReviewFileEntry,
  ExternalReviewFileView,
  ExternalReviewPartialDetail,
  ExternalReviewQueueView,
  InitExternalReviewBaselineReceipt,
  RealignAutoSummaryFileOutcome,
  RealignAutoSummaryReviewFilesInput,
  RealignAutoSummaryReviewFilesResult,
  ResolvedAnnotationSummary,
  RevertReviewFilesResult,
  ReviewAnnotationRecord,
  ReviewAnnotationStatus,
  ReviewFileDriftDetail,
  RevisionAnnotationInput,
  RevisionAnnotationItem,
  RevisionAnnotationReceipt,
  RevisionAnnotationsListView,
  SetRevisionAnnotationStatusInput,
  SetRevisionAnnotationStatusReceipt,
} from "../../service/project/external-review-service.js";
import type {
  PeekSection,
  RebaseProposalResult,
  RebaseTargetOutcome,
  ReviewPeekResult,
  ReviewPeekViewMode,
} from "../../service/project/review-peek-rebase.js";
import { ApiError, extractApiErrorDetails } from "./api-client.js";
import { navigate } from "./router.js";
import { getDesktopBridge } from "./desktop.js";
import type { EndpointBody, TaskView } from "./types.js";
import type { ProposalDetail } from "./workbench-contracts.js";

export type {
  AcceptReviewFilesResult,
  ApplyPartialReviewFileInput,
  ApplyPartialReviewFileResult,
  ArchiveResolvedReviewBatchesOptions,
  ArchiveResolvedReviewBatchesResult,
  AutoSummaryFileClassification,
  AutoSummaryTier,
  DismissReviewFilesResult,
  ExternalReviewBatch,
  ExternalReviewBatchView,
  ExternalReviewFieldDiff,
  ExternalReviewFileEntry,
  ExternalReviewFileView,
  ExternalReviewPartialDetail,
  ExternalReviewQueueView,
  InitExternalReviewBaselineReceipt,
  PeekSection,
  RealignAutoSummaryFileOutcome,
  RealignAutoSummaryReviewFilesInput,
  RealignAutoSummaryReviewFilesResult,
  RebaseProposalResult,
  RebaseTargetOutcome,
  ResolvedAnnotationSummary,
  RevertReviewFilesResult,
  ReviewAnnotationRecord,
  ReviewAnnotationStatus,
  ReviewFileDriftDetail,
  ReviewPeekResult,
  ReviewPeekViewMode,
  RevisionAnnotationInput,
  RevisionAnnotationItem,
  RevisionAnnotationReceipt,
  RevisionAnnotationsListView,
  SetRevisionAnnotationStatusInput,
  SetRevisionAnnotationStatusReceipt,
  TaskView,
};

export type ReviewCategoryFilter = "all" | "script" | "setting" | "storyboard" | "prompt" | "publish";

export const GEN_TASK_FIVE_STAGES = [
  "解析提示词",
  "准备参考",
  "提交任务",
  "等待出片",
  "回存项目",
] as const;

function isStructuredError(
  body: unknown,
): body is { ok: false; error: { code: string; message: string } & Record<string, unknown> } {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { ok?: unknown }).ok === false &&
    typeof (body as { error?: unknown }).error === "object" &&
    (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function callPeekApi<T>(method: ApiRequestMethod, reqPath: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, reqPath, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    const details = extractApiErrorDetails(result.body.error);
    throw new ApiError(result.body.error.code, result.body.error.message, result.status, details);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

export const reviewPeekClient = {
  /** 只读拉取磁盘或改前基线原内容与结构化上下文（右栏速览使用）。 */
  peek: (params: {
    target?: string;
    path?: string;
    proposalId?: string;
    batchId?: string;
    view?: ReviewPeekViewMode;
  }): Promise<ReviewPeekResult> => {
    const query = new URLSearchParams();
    if (params.target) query.set("target", params.target);
    if (params.path) query.set("path", params.path);
    if (params.proposalId) query.set("proposalId", params.proposalId);
    if (params.batchId) query.set("batchId", params.batchId);
    if (params.view) query.set("view", params.view);
    const q = query.toString();
    return callPeekApi("GET", q ? `/api/review/peek?${q}` : "/api/review/peek");
  },

  /** 拉取外部 AI 推送审阅批次与未推送兜底改动：GET /api/review/external/queue（默认不带查询串以保持向后兼容）。 */
  getExternalQueue: (params?: { resolvedLimit?: number; resolvedOffset?: number }): Promise<ExternalReviewQueueView> => {
    const query = new URLSearchParams();
    if (params?.resolvedLimit !== undefined) query.set("resolvedLimit", String(params.resolvedLimit));
    if (params?.resolvedOffset !== undefined) query.set("resolvedOffset", String(params.resolvedOffset));
    const q = query.toString();
    return callPeekApi("GET", q ? `/api/review/external/queue?${q}` : "/api/review/external/queue");
  },

  /** 保留外部推送改动（更新 .cranefilm/review-baseline/）：POST /api/review/external/keep。 */
  keepExternal: (input: { batchId?: string; relPaths: string[] }): Promise<AcceptReviewFilesResult> =>
    callPeekApi("POST", "/api/review/external/keep", input),

  /** 撤销外部推送改动（恢复基线并按需重拼内容树）：POST /api/review/external/revert。 */
  revertExternal: (input: { batchId?: string; relPaths: string[] }): Promise<RevertReviewFilesResult> =>
    callPeekApi("POST", "/api/review/external/revert", input),

  /** 对外部审核单文件按勾选字段局部保留/撤回：POST /api/review/external/partial。 */
  applyPartialExternal: (input: ApplyPartialReviewFileInput): Promise<ApplyPartialReviewFileResult> =>
    callPeekApi("POST", "/api/review/external/partial", input),

  /** 安全重拼自动汇总总单（Tier 1 / Tier 2）并刷新批次对比视图（不提前推进基线）：POST /api/review/external/realign-auto。 */
  realignAutoExternal: (input: RealignAutoSummaryReviewFilesInput): Promise<RealignAutoSummaryReviewFilesResult> =>
    callPeekApi("POST", "/api/review/external/realign-auto", input),

  /** 为尚无基线的老项目显式建立对照基线：POST /api/review/external/baseline-init。 */
  initBaselineExternal: (): Promise<InitExternalReviewBaselineReceipt> =>
    callPeekApi("POST", "/api/review/external/baseline-init", {}),

  /** 手动归档超出保留条数的旧终态批次至 archive/<YYYY-MM>/：POST /api/review/external/archive。 */
  archiveExternal: (input: ArchiveResolvedReviewBatchesOptions = {}): Promise<ArchiveResolvedReviewBatchesResult> =>
    callPeekApi("POST", "/api/review/external/archive", input),

  /** 忽略/归档已过时或漂移的外部推送审阅条目：POST /api/review/external/dismiss。 */
  dismissExternal: (input: { batchId: string; relPaths?: string[]; reason?: string }): Promise<DismissReviewFilesResult> =>
    callPeekApi("POST", "/api/review/external/dismiss", input),

  /** 落盘导演返修批注到 .cranefilm/review-annotations.json 与 待返修批注.md 并生成剪贴板指令：POST /api/review/external/annotate。 */
  annotateExternal: (input: RevisionAnnotationInput): Promise<RevisionAnnotationReceipt> =>
    callPeekApi("POST", "/api/review/external/annotate", input),

  /** 只读拉取结构化返修工单列表：GET /api/review/external/annotations。 */
  listAnnotations: (options: { includeResolved?: boolean } = {}): Promise<RevisionAnnotationsListView> =>
    callPeekApi(
      "GET",
      options.includeResolved ? "/api/review/external/annotations?includeResolved=1" : "/api/review/external/annotations",
    ),

  /** 更新单条返修工单状态（标为已解决 / 重新打开）：POST /api/review/external/annotations/status。 */
  setAnnotationStatus: (input: SetRevisionAnnotationStatusInput): Promise<SetRevisionAnnotationStatusReceipt> =>
    callPeekApi("POST", "/api/review/external/annotations/status", input),

  /** 当待审提案因磁盘更新出现基线冲突时，按最新磁盘内容自动重算基线与锚点。 */
  rebaseProposal: (proposalId: string, targetRelPath?: string): Promise<RebaseProposalResult> =>
    callPeekApi(
      "POST",
      `/api/proposals/${encodeURIComponent(proposalId)}/rebase`,
      targetRelPath ? { targetRelPath } : {},
    ),

  /** 实时读取单个后台任务详情（用于生成卡 5 段进度展示）。 */
  getTask: (taskId: string): Promise<TaskView> =>
    callPeekApi("GET", `/api/tasks/${encodeURIComponent(taskId)}`),

  /** 取消未完结或排队中的生成/导出任务。 */
  cancelTask: (taskId: string): Promise<TaskView> =>
    callPeekApi("POST", `/api/tasks/${encodeURIComponent(taskId)}/cancel`, {}),
};

/** 前端便捷入口：对外部审核单文件执行字段级局部保留/撤回。 */
export function applyPartialExternalReview(
  input: ApplyPartialReviewFileInput,
): Promise<ApplyPartialReviewFileResult> {
  return reviewPeekClient.applyPartialExternal(input);
}

/* ------------------------------ 面向创作者友好映射（隐藏内部编号与路径） ------------------------------ */

const ENTITY_REF_SYNTAX_PATTERN = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/gu;

/** 剥离 `[@展示名](ref:id)` 中的内部引用语法，保留创作者可读的 `@展示名`。 */
export function stripEntityRefSyntax(raw: string): string {
  if (!raw) return "";
  return raw.replace(ENTITY_REF_SYNTAX_PATTERN, (_full, rawDisplayName: string) =>
    rawDisplayName.startsWith("@") ? rawDisplayName : `@${rawDisplayName}`,
  );
}

/** 把内部编号、提案文件或盘符路径统一净化为创作者可读中文（仅在主视图使用，不影响折叠技术明细）。 */
export function sanitizeForCreatorView(raw: string): string {
  if (!raw) return "";
  let text = stripEntityRefSyntax(raw);
  text = text.replace(HTML_COMMENT_PATTERN, "");
  text = text.replace(/(?<![A-Za-z])[A-Za-z]:\\[^\s"'`<>|]+/gu, "项目文稿");
  text = text.replace(/(?<![A-Za-z])[A-Za-z]:\/(?!\/)[^\s"'`<>|]+/gu, "项目文稿");
  text = text.replace(/\/(?:Users|home|Volumes|private|var|tmp|etc)\/[^\s"'`<>|]+/gu, "项目文稿");
  text = text.replace(/prop-\d{8}-\d{4}\.proposal\.json/giu, "修改建议");
  text = text.replace(/\bprop-(?:[0-9a-f]{24}|\d{8}-\d{4}|\d+)\b/giu, "修改建议");
  text = text.replace(/\brev-[A-Za-z0-9_-]+\b/giu, "修订版本");
  text = text.replace(/\.cranefilm\/sequence\.json/giu, "顺序表");
  text = text.replace(/\.proposal\.json/giu, "修订建议");
  text = text.replace(/\.md\b/giu, "");
  text = text.replace(
    /\b(chr|scn|shot|grp|group|style|storyboard|sta|ang|sty|scene|seg|usage|sub|prop|rev)-([0-9a-f]{24}|\d+[a-z0-9_-]*)\b/giu,
    (_full, prefix, suffix) => {
      const lower = String(prefix).toLowerCase();
      const numMatch = String(suffix).match(/^0*(\d+)([a-z])?$/iu);
      const numLabel = numMatch ? `${Number(numMatch[1])}${(numMatch[2] ?? "").toLowerCase()}` : null;
      if (lower === "shot") return numLabel !== null ? `第 ${numLabel} 镜` : "对应镜头";
      if (lower === "scn" || lower === "scene") return numLabel !== null ? `第 ${numLabel} 场` : "对应场次";
      if (lower === "grp" || lower === "group") return numLabel !== null ? `第 ${numLabel} 组` : "对应镜头组";
      if (lower === "chr") return "角色设定";
      if (lower === "style" || lower === "sty") return "视觉风格";
      if (lower === "sta") return "角色状态";
      if (lower === "ang") return "场景视角";
      if (lower === "storyboard") return "分镜条目";
      if (lower === "seg") return "成片片段";
      if (lower === "prop") return "修改建议";
      if (lower === "rev") return "修订版本";
      return "参考项";
    },
  );
  text = text.replace(/\b[0-9a-f]{24}\b/giu, "参考项");
  return text.replace(/\s{2,}/gu, " ").trim();
}

export function sanitizeForCreatorMultiline(raw: string): string {
  if (!raw) return "";
  return raw
    .split(/\r?\n/u)
    .map((line) => sanitizeForCreatorView(line))
    .join("\n")
    .trim();
}

const STEP_DIR_PREFIX_RE = /^(?:00_|01_|02_|03_|04_|05_|06_|07_)/u;
const STEP2_OVERVIEW_REL_PATH = "02_世界设定/00_设定总表.md";
const STEP2_ENTITY_DIR_RE = /^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\//u;
const STEP2_ENTITY_PRIMARY_RE = /^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\/00_[^/]+\.md$/u;
const STEP4_MASTER_SHEET_REL_PATH = "04_关键帧生成/00_图片发片提示词总单.md";
const STEP5_MASTER_SHEET_REL_PATH = "05_视频生成/00_视频发片提示词总单.md";
const STEP5_TRANSITION_FRAMES_DIR_REL_PATH = "05_视频生成/_衔接帧";
const STEP4_DISPATCH_ANCHOR_RE = /^(shot-\d{1,4}[a-z]?)(?:-(keyframe-\d{1,3}))?$/iu;
const STEP5_DISPATCH_ANCHOR_RE = /^(shot-\d{1,4}[a-z]?)$/iu;
const MEDIA_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|mov|webm|mkv)$/iu;

function stripHashAnchor(relPath: string): { baseNorm: string; anchor: string } {
  const norm = relPath.replace(/\\/gu, "/");
  const idx = norm.indexOf("#");
  if (idx < 0) return { baseNorm: norm, anchor: "" };
  return { baseNorm: norm.slice(0, idx), anchor: norm.slice(idx + 1) };
}

function parseKeyframeLabelFromText(text: string): string | null {
  const kfMatch = text.match(/(?:关键帧|keyframe|kf)[-_]?0*(\d+[a-z]?)/iu);
  if (!kfMatch) return null;
  const kfNumMatch = kfMatch[1]!.match(/^(\d+)([a-z]?)$/iu);
  return kfNumMatch ? `${Number(kfNumMatch[1])}${(kfNumMatch[2] ?? "").toLowerCase()}` : kfMatch[1]!;
}

function normalizeShotAnchorToken(rawShot: string): { shotId: string; shotTitle: string } | null {
  const numPart = rawShot.toLowerCase().slice("shot-".length).match(/^(\d+)([a-z]?)$/iu);
  if (!numPart) return null;
  const suffix = (numPart[2] ?? "").toLowerCase();
  return {
    shotId: `shot-${numPart[1]!.padStart(3, "0")}${suffix}`,
    shotTitle: `第 ${Number(numPart[1])}${suffix} 镜`,
  };
}

function parseStep4DispatchAnchor(anchor: string): { shotId: string; shotTitle: string; keyframeLabel: string | null } | null {
  const match = anchor.match(STEP4_DISPATCH_ANCHOR_RE);
  if (!match) return null;
  const normalized = normalizeShotAnchorToken(match[1]!);
  if (!normalized) return null;
  const keyframeLabel = match[2] ? parseKeyframeLabelFromText(match[2]) : null;
  return { ...normalized, keyframeLabel };
}

function parseStep5DispatchAnchor(anchor: string): { shotId: string; shotTitle: string } | null {
  const match = anchor.match(STEP5_DISPATCH_ANCHOR_RE);
  if (!match) return null;
  return normalizeShotAnchorToken(match[1]!);
}

export function friendlyStepNameFromRelPath(relPath: string): string {
  const { baseNorm: norm } = stripHashAnchor(relPath);
  if (norm === ".cranefilm/sequence.json" || norm.startsWith("06_")) return "成片";
  if (norm === ".cranefilm/shot-overrides.json") return "关键帧与视频";
  if (norm.startsWith("00_")) return "策划";
  if (norm.startsWith("01_")) return "策划";
  if (norm.startsWith("02_")) return "设定";
  if (norm.startsWith("03_")) return "分镜";
  if (norm.startsWith("04_")) return "关键帧";
  if (norm.startsWith("05_")) return "视频";
  if (norm.startsWith("07_")) return "发布";
  if (norm.includes("剧本") || norm.includes("故事内核")) return "策划";
  if (norm.includes("00_设定总表") || norm.includes("世界设定") || norm.includes("角色设定") || norm.includes("场景设定")) return "设定";
  if (norm.includes("关键帧生成") || norm.includes("图片发片") || norm.includes("图片提示词")) return "关键帧";
  if (norm.includes("视频生成") || norm.includes("视频发片") || norm.includes("视频提示词")) return "视频";
  if (norm.includes("发布")) return "发布";
  return "文稿";
}

export function friendlyObjectLabelFromRelPath(relPath: string): string {
  const { baseNorm: norm, anchor } = stripHashAnchor(relPath);
  if (norm === ".cranefilm/sequence.json") return "顺序表";
  if (norm === ".cranefilm/shot-overrides.json") return "单镜微调配置";
  if (norm.startsWith("07_")) return "平台发布文案";
  if (norm.startsWith("01_")) {
    if (norm.includes("故事内核")) return "故事内核与立意";
    if (norm.includes("剧本")) return "剧本正文";
  } else if (norm.startsWith("02_")) {
    if (norm === STEP2_OVERVIEW_REL_PATH) return "世界设定总表";
    const entityMatch = norm.match(STEP2_ENTITY_DIR_RE);
    if (entityMatch) {
      const categoryLabel = entityMatch[1]!;
      const entityName = sanitizeForCreatorView(entityMatch[2]!) || categoryLabel;
      return `${categoryLabel} · ${entityName}`;
    }
    if (norm.includes("角色设定")) return "角色设定";
    if (norm.includes("场景设定")) return "场景设定";
  } else if (norm === STEP4_MASTER_SHEET_REL_PATH) {
    if (anchor) {
      const parsed = parseStep4DispatchAnchor(anchor);
      if (parsed?.keyframeLabel) return `图片发片提示词总单 · ${parsed.shotTitle} 关键帧 ${parsed.keyframeLabel}`;
      if (parsed) return `图片发片提示词总单 · ${parsed.shotTitle}`;
    }
    return "图片发片提示词总单";
  } else if (norm === STEP5_MASTER_SHEET_REL_PATH) {
    if (anchor) {
      const parsed = parseStep5DispatchAnchor(anchor);
      if (parsed) return `视频发片提示词总单 · ${parsed.shotTitle}`;
    }
    return "视频发片提示词总单";
  } else if (norm === STEP5_TRANSITION_FRAMES_DIR_REL_PATH || norm.startsWith(`${STEP5_TRANSITION_FRAMES_DIR_REL_PATH}/`)) {
    return "衔接帧素材";
  } else if (!STEP_DIR_PREFIX_RE.test(norm)) {
    if (norm.includes("故事内核")) return "故事内核与立意";
    if (norm.includes("剧本")) return "剧本正文";
    if (norm.includes("角色设定")) return "角色设定";
    if (norm.includes("场景设定")) return "场景设定";
    if (norm.includes("发布")) return "平台发布文案";
  }

  const segments = norm.split("/");
  const sceneSeg = segments.find((seg) => /^(?:场|scn)-\d+/iu.test(seg));
  const groupSeg = segments.find((seg) => /^(?:镜头组|group|grp)[-_]?\d+/iu.test(seg));
  const shotSeg = segments.find((seg) => /^(?:镜头|shot|镜)[-_]?0*\d+[a-z]?/iu.test(seg));
  const sceneMatch = sceneSeg?.match(/(\d+)/u);
  const groupMatch = groupSeg?.match(/(\d+)/u);
  const shotMatch = shotSeg?.match(/(\d+)([a-z](?![a-z0-9]))?/iu) ?? norm.match(/(?:镜头|shot|镜)[-_]?0*(\d+)([a-z](?![a-z0-9]))?/iu);

  const rawFileName = segments.at(-1) ?? "";
  const fileName = rawFileName.replace(/\.md$/iu, "");
  const isMediaFile = MEDIA_FILE_EXT_RE.test(rawFileName);
  if (shotMatch) {
    const shotTitle = `第 ${Number(shotMatch[1])}${(shotMatch[2] ?? "").toLowerCase()} 镜`;
    if (norm.startsWith("05_") || norm.includes("视频提示词")) {
      return isMediaFile ? `${shotTitle} · 视频素材` : `${shotTitle} · 视频提示词`;
    }
    if (norm.startsWith("04_") || norm.includes("图片提示词")) {
      const kfLabel = parseKeyframeLabelFromText(fileName) ?? parseKeyframeLabelFromText(norm);
      if (kfLabel) {
        return isMediaFile ? `${shotTitle} · 关键帧 ${kfLabel}` : `${shotTitle} · 关键帧 ${kfLabel} 图片提示词`;
      }
      return isMediaFile ? `${shotTitle} · 关键帧素材` : `${shotTitle} · 图片提示词`;
    }
    if (sceneMatch) return `第 ${Number(sceneMatch[1])} 场 · ${shotTitle}`;
    return shotTitle;
  }
  if (groupMatch && fileName.includes("总览")) {
    return sceneMatch
      ? `第 ${Number(sceneMatch[1])} 场 · 第 ${Number(groupMatch[1])} 组总览`
      : `第 ${Number(groupMatch[1])} 组总览`;
  }
  if (sceneMatch && fileName.includes("总览")) {
    return `第 ${Number(sceneMatch[1])} 场总览`;
  }
  const cleaned = sanitizeForCreatorView(fileName.replace(/^\d+_/u, ""));
  return cleaned || "项目文稿";
}

export function parseShotIdFromRelPath(relPath: string): string | undefined {
  const { baseNorm, anchor } = stripHashAnchor(relPath);
  if (baseNorm === STEP4_MASTER_SHEET_REL_PATH) {
    return anchor ? parseStep4DispatchAnchor(anchor)?.shotId : undefined;
  }
  if (baseNorm === STEP5_MASTER_SHEET_REL_PATH) {
    return anchor ? parseStep5DispatchAnchor(anchor)?.shotId : undefined;
  }
  const match = baseNorm.match(/(?:镜头|shot|镜)[-_]?0*(\d+)([a-z](?![a-z0-9]))?/iu);
  if (!match) return undefined;
  return `shot-${match[1]!.padStart(3, "0")}${(match[2] ?? "").toLowerCase()}`;
}

export function guessPeekTargetFromRelPath(relPath: string): string {
  const { baseNorm: norm, anchor } = stripHashAnchor(relPath);
  if (norm === ".cranefilm/shot-overrides.json") return "rel:.cranefilm/shot-overrides.json";
  if (norm.startsWith("07_")) return "doc:publish";
  if (norm.startsWith("01_")) {
    if (norm.includes("故事内核")) return "doc:core";
    if (norm.includes("剧本")) return "doc:script";
    return `rel:${norm}`;
  }
  if (norm.startsWith("02_")) {
    if (norm === STEP2_OVERVIEW_REL_PATH) return `rel:${STEP2_OVERVIEW_REL_PATH}`;
    const primaryEntityMatch = norm.match(STEP2_ENTITY_PRIMARY_RE);
    if (primaryEntityMatch) return `entity:${primaryEntityMatch[2]}`;
    if (norm.startsWith("02_世界设定/角色/") || norm.startsWith("02_世界设定/场景/")) return `rel:${norm}`;
    if (norm.includes("角色设定")) return "doc:characters";
    if (norm.includes("场景设定")) return "doc:scenes";
    return `rel:${norm}`;
  }
  if (norm === STEP4_MASTER_SHEET_REL_PATH) {
    const parsed = anchor ? parseStep4DispatchAnchor(anchor) : null;
    return parsed ? `shot:${parsed.shotId}` : `rel:${norm}`;
  }
  if (norm === STEP5_MASTER_SHEET_REL_PATH) {
    const parsed = anchor ? parseStep5DispatchAnchor(anchor) : null;
    return parsed ? `shot:${parsed.shotId}` : `rel:${norm}`;
  }
  if (norm === STEP5_TRANSITION_FRAMES_DIR_REL_PATH || norm.startsWith(`${STEP5_TRANSITION_FRAMES_DIR_REL_PATH}/`)) {
    return `rel:${norm}`;
  }
  if (norm.startsWith("00_") || norm.startsWith("06_")) {
    return `rel:${norm}`;
  }
  if (!STEP_DIR_PREFIX_RE.test(norm)) {
    if (norm.includes("故事内核")) return "doc:core";
    if (norm.includes("剧本")) return "doc:script";
    if (norm.includes("角色设定")) return "doc:characters";
    if (norm.includes("场景设定")) return "doc:scenes";
    if (norm.includes("发布")) return "doc:publish";
  }

  const shotId = parseShotIdFromRelPath(relPath);
  if (shotId) {
    return `shot:${shotId}`;
  }
  const groupMatch = norm.match(/(?:镜头组|group|grp)[-_]?0*(\d+)/iu);
  if (groupMatch) {
    const num = groupMatch[1]!.padStart(3, "0");
    return `group:group-${num}`;
  }
  const sceneMatch = norm.match(/(?:场|scn)-(\d+)/iu);
  if (sceneMatch) {
    const num = sceneMatch[1]!.padStart(3, "0");
    return `scene:scn-${num}`;
  }
  return `rel:${norm}`;
}

export function navigateForProjectRef(documentId: string): void {
  const { baseNorm: norm } = stripHashAnchor(documentId);
  const shotParam = parseShotIdFromRelPath(documentId);

  if (norm.startsWith("04_")) {
    navigate("images", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (norm.startsWith("05_")) {
    navigate("videos", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (norm === ".cranefilm/sequence.json" || norm.startsWith("06_")) {
    navigate("production");
    return;
  }
  if (norm.startsWith("07_")) {
    navigate("publish");
    return;
  }
  if (norm.startsWith("02_")) {
    navigate("settings");
    return;
  }
  if (norm.startsWith("00_") || norm.startsWith("01_")) {
    navigate("planning");
    return;
  }
  if (norm.startsWith("03_")) {
    navigate("storyboard", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (
    norm.includes("关键帧生成") ||
    norm.includes("图片发片") ||
    norm.includes("图片提示词") ||
    norm.includes("关键帧提示词")
  ) {
    navigate("images", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (norm.includes("视频生成") || norm.includes("视频发片") || norm.includes("视频提示词")) {
    navigate("videos", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (norm.includes("分镜与镜头")) {
    navigate("storyboard", shotParam ? { shot: shotParam } : undefined);
    return;
  }
  if (norm.includes("粗剪")) {
    navigate("production");
    return;
  }
  if (norm.includes("发布")) {
    navigate("publish");
    return;
  }
  if (norm.includes("世界设定") || norm.includes("00_设定总表") || norm.includes("角色设定") || norm.includes("场景设定")) {
    navigate("settings");
    return;
  }
  if (norm.includes("剧本") || norm.includes("故事内核")) {
    navigate("planning");
    return;
  }
  if (shotParam) {
    navigate("storyboard", { shot: shotParam });
    return;
  }
  navigate("planning");
}

export function categoryForRelPath(relPath: string): Exclude<ReviewCategoryFilter, "all"> {
  const { baseNorm: norm } = stripHashAnchor(relPath);
  if (norm === ".cranefilm/sequence.json" || norm.startsWith("06_") || norm.startsWith("07_")) return "publish";
  if (norm === ".cranefilm/shot-overrides.json" || norm.startsWith("04_") || norm.startsWith("05_")) return "prompt";
  if (norm.startsWith("02_")) return "setting";
  if (norm.startsWith("03_")) return "storyboard";
  if (norm.startsWith("00_") || norm.startsWith("01_")) return "script";
  if (norm.includes("发布")) return "publish";
  if (
    norm.includes("提示词") ||
    norm.includes("关键帧生成") ||
    norm.includes("图片发片") ||
    norm.includes("视频生成") ||
    norm.includes("视频发片")
  ) {
    return "prompt";
  }
  if (norm.includes("世界设定") || norm.includes("00_设定总表") || norm.includes("角色设定") || norm.includes("场景设定")) {
    return "setting";
  }
  if (norm.includes("分镜与镜头")) return "storyboard";
  return "script";
}

export function categoriesForProposalDetail(
  relPaths: readonly string[],
  fallbackText?: string,
  hasShotHint?: boolean,
): Set<Exclude<ReviewCategoryFilter, "all">> {
  const result = new Set<Exclude<ReviewCategoryFilter, "all">>();
  for (const p of relPaths) result.add(categoryForRelPath(p));
  if (result.size === 0) {
    const text = fallbackText ?? "";
    if (text.includes("提示词") || text.includes("关键帧") || text.includes("首帧")) {
      result.add("prompt");
    } else if (text.includes("发布") || text.includes("文案") || text.includes("粗剪") || text.includes("导出")) {
      result.add("publish");
    } else if (text.includes("角色") || text.includes("场景设定") || text.includes("设定")) {
      result.add("setting");
    } else if (text.includes("剧本") || text.includes("故事内核") || text.includes("大纲") || text.includes("梗概") || text.includes("立意")) {
      result.add("script");
    } else if (text.includes("镜") || text.includes("分镜") || hasShotHint) {
      result.add("storyboard");
    } else {
      result.add("script");
    }
  }
  return result;
}

export function groupProposalChangesByScene(detail: ProposalDetail): Array<{
  groupKey: string;
  groupLabel: string;
  targetKey: string;
  relPaths: string[];
}> {
  const groups = new Map<string, { groupKey: string; groupLabel: string; targetKey: string; relPaths: string[] }>();
  const allRelPaths = [...new Set([...detail.targetDiffs.map((d) => d.relPath), ...detail.changes.map((c) => c.relPath)])];
  for (const relPath of allRelPaths) {
    const norm = relPath.replace(/\\/gu, "/");
    const sceneMatch = norm.match(/(?:场|scn)-(\d+)/iu);
    let groupKey: string;
    let groupLabel: string;
    let targetKey: string;
    if (sceneMatch) {
      const n = Number(sceneMatch[1]);
      groupKey = `scene-${n}`;
      groupLabel = `第 ${n} 场`;
      targetKey = `scene:scn-${String(n).padStart(3, "0")}`;
    } else {
      const step = friendlyStepNameFromRelPath(norm);
      groupKey = `step-${step}`;
      groupLabel = step;
      targetKey = guessPeekTargetFromRelPath(norm);
    }
    const existing = groups.get(groupKey);
    if (existing) {
      if (!existing.relPaths.includes(relPath)) existing.relPaths.push(relPath);
    } else {
      groups.set(groupKey, { groupKey, groupLabel, targetKey, relPaths: [relPath] });
    }
  }
  return [...groups.values()];
}
