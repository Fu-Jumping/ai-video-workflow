// E1 界面 —— 类型化 API 客户端：把桌面桥的通用代理请求折叠成按端点的方法，
// 并把一切失败（网络层/结构化错误/异常包裹）统一折叠为 ApiError（code + message + status），
// 页面层只认 ApiError，不再各自解析响应形状。
import { getDesktopBridge } from "./desktop.js";
import type { StaticPreviewView, StaticPreviewSource } from "./static-preview-contracts.js";
import type {
  AboutInfoView,
  AppSettingsSaveInput,
  AppSettingsView,
  CreateProjectInput,
  DiagnosticExportResult,
  DiagnosticPreviewResult,
  FfmpegProbeResult,
  EndpointBody,
  ExportSummary,
  MediaStatus,
  OpenProjectSummary,
  ProjectOverview,
  RecentProjectCheckItem,
  SequencePutSegment,
  SequenceTableView,
  TaskView,
  UpdateCheckResult,
  WriteModeInfo,
  ProjectStepId,
  ProjectDocumentsView,
} from "./types.js";
import type {
  MediaAssetsView,
  MediaReviewInput,
  MediaReviewSummary,
  MediaSelectInput,
  MediaSelectSummary,
  ProposalApplySummary,
  ProposalCommentSummary,
  ProposalConfirmSummary,
  ProposalDetail,
  ProposalIterateSummary,
  ProposalRejectSummary,
  ProposalRollbackSummary,
  ProposalSummaryItem,
  ProposalSelectionInput,
  ReviewQueueView,
  ShotContext,
  StructureSnapshot,
  StructureOperation,
  PreparedStructurePreview,
  StructureReceipt,
  StoryboardReviewView,
  StoryboardSaveRequest,
  StoryboardSaveResult,
} from "./workbench-contracts.js";

/** Step 2 设定素材链与替身任务的界面侧合同（与服务同源字段）。 */
export interface SettingMediaBrief {
  identityKey: string;
  displayName?: string;
  currentSelection?: string;
  selected: { version: number; candidate: number; fileName: string; absolutePath: string; relativePath: string; sha256?: string; readable: boolean } | null;
  candidates: Array<{ version: number; candidate: number; fileName: string; selected: boolean; platformStatus: string; downloadStatus: string; reviewStatus: string }>;
}

export interface SettingMediaChainView {
  kind: "foundation" | "state" | "angle";
  stableId: string;
  identityKey: string;
  baseIdentityKey: string | null;
  base: { version: number; candidate: number; fileName: string; absolutePath?: string; relativePath: string; sha256?: string } | null;
  own: SettingMediaBrief | null;
  history: Array<{ version: number; model: string; taskId: string; expectedCount: number; references: Array<{ order: number; fileName: string; purpose?: string }> }>;
  blocker: string | null;
}

export interface SettingGenerationRequest {
  kind: "foundation" | "state" | "angle";
  stableId: string;
  baseStableId?: string;
  model: string;
  prompt: string;
  params: Record<string, unknown>;
}

export interface SettingGenerationPlanView extends SettingGenerationRequest {
  identityKey: string;
  baseIdentityKey: string | null;
  references: Array<{ order: number; fileName: string; purpose?: string }>;
  expectedCount: number;
}

export interface SettingGenerationStubView {
  identityKey: string;
  version: number;
  taskId: string;
  candidates: Array<{ version: number; candidate: number; fileName: string; selected: boolean }>;
}

/** 409 review-file-drifted 冲突文件明细（与服务端 ReviewFileDriftDetail 同形）。 */
export interface ApiErrorDriftedFile {
  relPath: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  expectedBaselineSha256?: string | null;
  actualBaselineSha256?: string | null;
  expectedChangeType?: "added" | "modified" | "deleted";
  autoSummaryTier?: 1 | 2;
  autoSummaryLabel?: string;
}

/** 服务端结构化错误附带的扩展字段（如 409 冲突文件列表、自动总单可重拼标记等）。 */
export interface ApiErrorDetails {
  driftedFiles?: ApiErrorDriftedFile[];
  autoSummaryRealignable?: boolean;
  driftedAutoSummaryPaths?: string[];
  manualDriftRelPaths?: string[];
  [key: string]: unknown;
}

/** 从结构化错误体提取除 code/message 外的扩展详情（供 ApiError 与 review-peek-client 共用）。 */
export function extractApiErrorDetails(errorObj: Record<string, unknown>): ApiErrorDetails | undefined {
  const details: ApiErrorDetails = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(errorObj)) {
    if (key === "code" || key === "message" || value === undefined) continue;
    details[key] = value;
    hasAny = true;
  }
  return hasAny ? details : undefined;
}

/** 界面侧的统一调用失败：code 为端点错误码（或 service-unreachable / unexpected-response）。 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: ApiErrorDetails;
  readonly driftedFiles?: ApiErrorDriftedFile[];
  readonly autoSummaryRealignable?: boolean;
  readonly driftedAutoSummaryPaths?: string[];
  readonly manualDriftRelPaths?: string[];

  constructor(code: string, message: string, status: number, details?: ApiErrorDetails) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    if (details !== undefined) {
      this.details = details;
      if (Array.isArray(details.driftedFiles)) {
        this.driftedFiles = details.driftedFiles;
      }
      if (typeof details.autoSummaryRealignable === "boolean") {
        this.autoSummaryRealignable = details.autoSummaryRealignable;
      }
      if (Array.isArray(details.driftedAutoSummaryPaths)) {
        this.driftedAutoSummaryPaths = details.driftedAutoSummaryPaths.filter(
          (item): item is string => typeof item === "string",
        );
      }
      if (Array.isArray(details.manualDriftRelPaths)) {
        this.manualDriftRelPaths = details.manualDriftRelPaths.filter(
          (item): item is string => typeof item === "string",
        );
      }
    }
  }
}

/** 判断响应体是否为端点结构化失败（{ok:false,error:{code,message,...}}）。 */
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

/** 发一次代理请求并折叠结果：结构化错误与网络层失败都抛 ApiError，成功返回 data。 */
async function call<T>(method: "GET" | "HEAD" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, path, body);
  } catch (error: unknown) {
    // 桥本身不可用（如普通浏览器打开）：也折叠成 ApiError，页面统一展示，不白屏。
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

/* ===== 交付页只读事实 —— GET /api/project/recheck 的界面侧镜像（与服务端 RecheckList 同形） ===== */

/** 待重看的一条媒体事实（候选文件；只用于说明「哪些媒体变了/被人工标了要重看」）。 */
export interface RecheckMediaItemView {
  identityKey: string;
  fileName: string;
  categoryLabel: string;
}

/** 待重看的一条原因：文字已改（提案写入影响面）、结构变化、媒体已改或人工标记要重看。 */
export type RecheckReasonView =
  | { kind: "text-applied"; proposalId: string; writtenAt: string; label: string }
  | { kind: "structure-changed"; editId: string; writtenAt: string; nodeIds: string[]; label: string }
  | { kind: "media-changed"; label: string; candidates: RecheckMediaItemView[] }
  | { kind: "media-marked"; label: string; candidates: RecheckMediaItemView[] };

/** 待重看清单的单镜头条目（displayName 缺省时界面回退 shotId）。 */
export interface RecheckShotEntryView {
  shotId: string;
  displayName?: string;
  reasons: RecheckReasonView[];
}

/** 待重看清单（只读派生，零写入）。 */
export interface RecheckView {
  derivedAt: string;
  shots: RecheckShotEntryView[];
}

/** 本地服务端点的类型化客户端（全部经桌面桥代理，令牌由主进程附加）。 */
export const desktopClient = {
  structureSnapshot(): Promise<StructureSnapshot> {
    return call<StructureSnapshot>("GET", "/api/project/structure");
  },
  structureDraft(): Promise<{ operations: StructureOperation[]; baselineFingerprint: string } | null> {
    return call("GET", "/api/project/structure/draft");
  },
  previewStructure(operations: StructureOperation[]): Promise<PreparedStructurePreview> {
    return call<PreparedStructurePreview>("POST", "/api/project/structure/preview", { operations });
  },
  applyStructure(preview: PreparedStructurePreview): Promise<StructureReceipt> {
    return call<StructureReceipt>("POST", `/api/project/structure/preview/${preview.id}/apply`, {
      fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope,
    });
  },
  restoreStructure(receipt: StructureReceipt): Promise<StructureReceipt> {
    return call<StructureReceipt>("POST", `/api/project/structure/edits/${receipt.id}/restore`, {
      fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope,
    });
  },
  projectDocuments(step: ProjectStepId): Promise<ProjectDocumentsView> {
    return call<ProjectDocumentsView>("GET", `/api/project/documents?step=${encodeURIComponent(step)}`);
  },
  /** 第 3 步审阅读取模型：场/组/镜头/分镜字段、时长、素材与引用（只读）。 */
  storyboardReview(): Promise<StoryboardReviewView> {
    return call<StoryboardReviewView>("GET", "/api/project/storyboard");
  },
  /** 把审阅/文档视图的人工字段写回正式 Markdown，并重拼自动区块与执行文件。 */
  saveStoryboard(input: StoryboardSaveRequest): Promise<StoryboardSaveResult> {
    return call<StoryboardSaveResult>("POST", "/api/project/storyboard/save", input);
  },
  /** 生成前本地时长预检：只读模型能力表，不调用供应商、不改分镜。 */
  checkVideoDuration(input: { model: string; seconds: number }): Promise<{ supported: boolean; model: string; seconds: number; message: string; models: readonly { value: string; label: string }[] }> {
    return call("POST", "/api/generation/duration-check", input);
  },
  /** 打开创作项目：POST /api/project/open。 */
  openProject(projectPath: string, options?: { takeoverStaleLock?: boolean }): Promise<OpenProjectSummary> {
    return call<OpenProjectSummary>("POST", "/api/project/open", {
      path: projectPath,
      ...(options?.takeoverStaleLock ? { takeoverStaleLock: true } : {}),
    });
  },
  /** 从选定的空文件夹新建项目：POST /api/project/create；成功后服务端会话已进入该项目。 */
  createProject(input: string | CreateProjectInput): Promise<OpenProjectSummary> {
    const body = typeof input === "string" ? { path: input } : input;
    return call<OpenProjectSummary>("POST", "/api/project/create", body);
  },
  /** 纯只读批量检测最近项目路径状态：POST /api/project/check-recent。 */
  checkRecentProjects(paths: readonly string[]): Promise<{ items: RecentProjectCheckItem[] }> {
    return call<{ items: RecentProjectCheckItem[] }>("POST", "/api/project/check-recent", { paths });
  },
  /** 项目概览（梗概、当前步骤、镜头总数）：GET /api/project/overview。 */
  overview(): Promise<ProjectOverview> {
    return call<ProjectOverview>("GET", "/api/project/overview");
  },
  /** 媒体状态摘要：GET /api/project/media-status。 */
  mediaStatus(): Promise<MediaStatus> {
    return call<MediaStatus>("GET", "/api/project/media-status");
  },
  /** 重读内容树快照并返回新的项目摘要：POST /api/project/refresh（生成完成后联动媒体状态用）。 */
  refreshProject(): Promise<OpenProjectSummary> {
    return call<OpenProjectSummary>("POST", "/api/project/refresh", {});
  },
  /** 触发体检任务：POST /api/health-check。返回刚入队的任务视图（通常 queued），用返回的 id 轮询 getTask；一次只能跑一次体检。 */
  triggerHealthCheck(): Promise<TaskView> {
    return call<TaskView>("POST", "/api/health-check");
  },
  /** 当前项目的任务清单：GET /api/tasks（含应用重启后恢复的历史任务）。 */
  listTasks(): Promise<{ tasks: TaskView[] }> {
    return call<{ tasks: TaskView[] }>("GET", "/api/tasks");
  },
  /** 单个任务视图：GET /api/tasks/:id；不存在报 task-not-found。 */
  getTask(id: string): Promise<TaskView> {
    return call<TaskView>("GET", `/api/tasks/${encodeURIComponent(id)}`);
  },
  /** 请求取消任务：POST /api/tasks/:id/cancel。取消是「受理」——排队中立即终态，运行中任务会在阶段边界才停。 */
  cancelTask(id: string): Promise<TaskView> {
    return call<TaskView>("POST", `/api/tasks/${encodeURIComponent(id)}/cancel`);
  },
  /** 服务状态快照（壳侧状态，非 /api 端点；用于打开页的服务健康横幅）。 */
  getStatus<T>(): Promise<T> {
    return getDesktopBridge().getStatus() as Promise<T>;
  },
  /** 原生文件夹选择对话框；取消为 null。 */
  selectDirectory(): Promise<string | null> {
    return getDesktopBridge().selectDirectory();
  },

  /* ============== 轮 B —— 工作台端点（E4 聊天流 + E5 提案六端点 + 镜头上下文） ============== */

  /** 镜头上下文（场、描述、分镜、前后镜头）：GET /api/project/shots/:id。 */
  shotContext(shotId: string): Promise<ShotContext> {
    return call<ShotContext>("GET", `/api/project/shots/${encodeURIComponent(shotId)}`);
  },
  /** 只读正式文档正文：给写回预览取当前未加载的下游文件；正式路径之外拒绝。 */
  documentContent(relPath: string): Promise<{ relPath: string; content: string }> {
    return call("GET", `/api/project/document-content?relPath=${encodeURIComponent(relPath)}`);
  },
  /** 提案列表：GET /api/proposals?status=pending|handled。 */
  proposeSettings(input: { userMessage?: string; targets: Array<{ relPath: string; oldText: string; newText: string; reason?: string; occurrence?: number }> }): Promise<import("../../service/persist/proposal-store.js").ProposalRecord> {
    return call<import("../../service/persist/proposal-store.js").ProposalRecord>("POST", "/api/project/settings/propose", input);
  },
  listProposals(status: "pending" | "handled"): Promise<{ proposals: ProposalSummaryItem[] }> {
    return call<{ proposals: ProposalSummaryItem[] }>("GET", `/api/proposals?status=${status}`);
  },
  /** 提案详情（逐文件行级 diff；fromVersion 给定时附版本对比 ?from=vN）：GET /api/proposals/:id。 */
  proposalDetail(id: string, fromVersion?: number): Promise<ProposalDetail> {
    const suffix = fromVersion === undefined ? "" : `?from=v${fromVersion}`;
    return call<ProposalDetail>("GET", `/api/proposals/${encodeURIComponent(id)}${suffix}`);
  },
  /** 勾选要写入的目标文件（全勾/部分勾/全不勾都合法）：POST /api/proposals/:id/confirm。 */
  confirmProposal(id: string, input: string[] | ProposalSelectionInput): Promise<ProposalConfirmSummary> {
    return call<ProposalConfirmSummary>("POST", `/api/proposals/${encodeURIComponent(id)}/confirm`, Array.isArray(input) ? { confirmedRelPaths: input } : input);
  },
  /** 确认写入（按已勾选执行；回执逐文件如实记录）：POST /api/proposals/:id/apply。 */
  applyProposal(id: string, input?: { version: number; selectionToken: string }): Promise<ProposalApplySummary> {
    return call<ProposalApplySummary>("POST", `/api/proposals/${encodeURIComponent(id)}/apply`, input ?? {});
  },
  /** 拒绝提案（固定文案回执，文件不被修改）：POST /api/proposals/:id/reject。 */
  rejectProposal(id: string): Promise<ProposalRejectSummary> {
    return call<ProposalRejectSummary>("POST", `/api/proposals/${encodeURIComponent(id)}/reject`);
  },
  /** 追加评论（targetRelPath 可选，挂到某目标文件）：POST /api/proposals/:id/comments。 */
  commentProposal(id: string, text: string, targetRelPath?: string): Promise<ProposalCommentSummary> {
    return call<ProposalCommentSummary>("POST", `/api/proposals/${encodeURIComponent(id)}/comments`, {
      text,
      ...(targetRelPath === undefined ? {} : { targetRelPath }),
    });
  },
  /** 消费评论迭代出新版本（无新评论报 no-new-comments）：POST /api/proposals/:id/iterate。 */
  iterateProposal(id: string): Promise<ProposalIterateSummary> {
    return call<ProposalIterateSummary>("POST", `/api/proposals/${encodeURIComponent(id)}/iterate`);
  },
  /** 撤销已写入的文件（按备份回滚并复验）：POST /api/proposals/:id/rollback。 */
  rollbackProposal(id: string): Promise<ProposalRollbackSummary> {
    return call<ProposalRollbackSummary>("POST", `/api/proposals/${encodeURIComponent(id)}/rollback`);
  },

  /* ============== E9 —— 人工审核标记（人的写入通道） ============== */

  /** 单镜头媒体候选清单（四态视图 + 汇总；材料页媒体状态区数据源）：GET /api/media/assets?shotId=…。 */
  generationConfig(): Promise<{ model: string | null; settings: Record<string, unknown>; targets: Record<string, { model: string; settings?: Record<string, unknown> }> }> {
    return call("GET", "/api/project/generation-config");
  },
  saveGenerationTarget(input: { targetId: string; model: string | null; settings?: Record<string, unknown> }): Promise<{ model: string | null; settings: Record<string, unknown>; targets: Record<string, { model: string; settings?: Record<string, unknown> }> }> {
    return call("PUT", "/api/project/generation-config", input);
  },
  /** Step 2 设定素材链：按稳定 ID 读基底/状态/角度的选用、候选与批次历史。 */
  settingMedia(input: { kind: "foundation" | "state" | "angle"; stableId: string; baseStableId?: string }): Promise<SettingMediaChainView> {
    const query = new URLSearchParams({ kind: input.kind, stableId: input.stableId });
    if (input.baseStableId !== undefined) query.set("baseStableId", input.baseStableId);
    return call("GET", `/api/project/setting-media?${query.toString()}`);
  },
  mediaAssets(shotId: string): Promise<MediaAssetsView> {
    return call<MediaAssetsView>("GET", `/api/media/assets?shotId=${encodeURIComponent(shotId)}`);
  },
  /** 人工审核标记（「这张过」锚定文件内容；「这张要重看」进待重看清单）：POST /api/media/review。 */
  mediaReview(input: MediaReviewInput): Promise<MediaReviewSummary> {
    return call<MediaReviewSummary>("POST", "/api/media/review", input);
  },

  /* ============== V1 审核屏 —— 待审汇总读取 + 选定选用版本写入 ============== */

  /** 全项目待审汇总（待确认提案 + 镜头对照聚合）：GET /api/review/queue。 */
  reviewQueue(): Promise<ReviewQueueView> {
    return call<ReviewQueueView>("GET", "/api/review/queue");
  },
  /** 「选为选用版本」（同记录内互斥；不动审核态）：POST /api/media/select。 */
  mediaSelect(input: MediaSelectInput): Promise<MediaSelectSummary> {
    return call<MediaSelectSummary>("POST", "/api/media/select", input);
  },

  /* ============== 顺序表与导出 ============== */

  /** 桌面顺序表整表读（含各片段当前选用文件信息）：GET /api/sequence。 */
  getSequence(): Promise<SequenceTableView> {
    return call<SequenceTableView>("GET", "/api/sequence");
  },
  /** 桌面顺序表整表写（增删/排序/裁切一次完成；顺序 = 数组位置）：PUT /api/sequence。 */
  putSequence(segments: SequencePutSegment[], confirmation?: { expectedSequenceFingerprint: string | null }): Promise<SequenceTableView> {
    return call<SequenceTableView>("PUT", "/api/sequence", {
      segments,
      ...(confirmation ? { expectedSequenceFingerprint: confirmation.expectedSequenceFingerprint } : {}),
    });
  },
  /** 触发导出任务（素材包 + 剪映草稿）：POST /api/export。 */
  triggerExport(sequenceFingerprint: string): Promise<TaskView> {
    return call<TaskView>("POST", "/api/export", { sequenceFingerprint });
  },
  /** 待重看清单（E6，只读派生：文字已改 ∪ 媒体已改 ∪ 人工标记）：GET /api/project/recheck。 */
  recheck(): Promise<RecheckView> {
    return call<RecheckView>("GET", "/api/project/recheck");
  },
  getStaticPreview(source: StaticPreviewSource = "confirmed"): Promise<StaticPreviewView> {
    return call<StaticPreviewView>("GET", `/api/static-preview?source=${source}`);
  },
  /** 写入档位与来源（只读；不需要打开项目）：GET /api/settings/write-mode。 */
  writeMode(): Promise<WriteModeInfo> {
    return call<WriteModeInfo>("GET", "/api/settings/write-mode");
  },

  /* ============== V6 应用级设置（不需要打开项目） ============== */

  /** 本机应用设置视图：GET /api/settings。 */
  getAppSettings(): Promise<AppSettingsView> {
    return call<AppSettingsView>("GET", "/api/settings");
  },
  /** 保存应用设置：PUT /api/settings。 */
  saveAppSettings(input: AppSettingsSaveInput): Promise<AppSettingsView> {
    return call<AppSettingsView>("PUT", "/api/settings", input);
  },
  /** 只读预览脱敏诊断日志包内容与 5 条隐私红线检查结果（不写盘）。 */
  previewDiagnosticPack(): Promise<DiagnosticPreviewResult> {
    return call<DiagnosticPreviewResult>("GET", "/api/diagnostics/preview");
  },
  /** 导出脱敏诊断日志包（ZIP）到应用设置目录下的 diagnostics/（绝不写项目目录）。 */
  exportDiagnosticPack(): Promise<DiagnosticExportResult> {
    return call<DiagnosticExportResult>("POST", "/api/diagnostics/export", {});
  },
  /** 关于、FFmpeg 合规信息与三层隔离说明（零自动外呼）：GET /api/settings/about。 */
  getAboutInfo(): Promise<AboutInfoView> {
    return call<AboutInfoView>("GET", "/api/settings/about");
  },
  /** 探测当前配置或传入路径的 FFmpeg 版本与 GPL/LGPL 状态：POST /api/settings/ffmpeg-probe。 */
  probeFfmpeg(path?: string | null): Promise<FfmpegProbeResult> {
    return call<FfmpegProbeResult>("POST", "/api/settings/ffmpeg-probe", path !== undefined ? { path } : {});
  },
  /** 手动点击触发轻量更新元信息查询（经 providerFetch HTTPS 校验，绝不自动下载）：POST /api/settings/check-update。 */
  checkForUpdates(): Promise<UpdateCheckResult> {
    return call<UpdateCheckResult>("POST", "/api/settings/check-update", {});
  },
};
