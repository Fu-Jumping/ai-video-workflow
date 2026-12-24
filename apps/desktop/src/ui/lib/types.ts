// E1 界面 —— 本地服务端点返回形状的渲染层镜像类型。
// 与 src/service 的结构化结果同形（{ok:true,data} | {ok:false,error:{code,message}}）；
// 只镜像、不 import 服务代码——端点合同冻结后，界面按此快照消费。
import type { LocaleMode } from "../../shared/i18n/locales.js";
export type { ProjectStepId, ProjectDocument, ProjectDocumentsView } from "../../service/project/project-documents.js";
export type { LocaleMode };

/** 总表入口：相对路径 + 打开时文件是否真实存在。 */
export interface OverviewTableEntry {
  relPath: string;
  exists: boolean;
}

/** 组内镜头行：树上直接带展示名与待人工处理数，无需逐镜头再查。 */
export interface GroupShotNode {
  shotId: string;
  /** 镜头展示名（H1 冒号后）；缺省时界面回退 shotId。 */
  displayName?: string;
  /** 待人工处理事项数（与总表「本轮待看事项」同口径）。 */
  pendingCount: number;
}

/** POST /api/project/open 成功返回的项目摘要（打开成功后的导航与入口都在这里）。 */
export interface OpenProjectSummary {
  projectName: string;
  projectRoot: string;
  mode: "content-tree";
  formatVersion: number | null;
  contentRootExists: boolean;
  overviewTables: { shotOverview?: OverviewTableEntry; storyboardOverview?: OverviewTableEntry };
  scenes: SceneNode[];
  shotCount: number;
}

/** 内容树导航节点：镜头组。 */
export interface GroupNode {
  groupId: string;
  overviewRelPath: string;
  overviewName?: string;
  shots: GroupShotNode[];
}

/** 内容树导航节点：场。 */
export interface SceneNode {
  sceneId: string;
  directoryRelPath: string;
  overviewRelPath: string;
  overviewName?: string;
  groups: GroupNode[];
}

export type WorkflowProfile = "standard" | "agile";
export type KeyframeMode = "all" | "on_demand" | "skip";

/** GET /api/project/overview 成功返回（E0 基础投影 + 界面线扩展附加盘，扩展字段可缺省）。 */
export interface ProjectOverview {
  projectName: string;
  logline: string;
  currentStep: string;
  shotCount: number;
  /** 结构性问题清单（打开层 + 内容树/镜头图诊断）。 */
  issues?: OverviewIssue[];
  /** 软警告（如素材记录版本漂移）；不影响读取。 */
  warnings?: string[];
  /** .cranefilm/proposals/pending/ 下的提案文件相对路径清单。 */
  pendingProposals?: string[];
  /** LibTV 绑定与生成状态（未绑定为 { available:false }）。 */
  libtv?: LibTvState;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  step4Skipped?: boolean;
}

/** 结构性问题条目。 */
export interface OverviewIssue {
  code: string;
  message: string;
  path?: string;
}

/** LibTV 绑定与生成状态。 */
export type LibTvState =
  | {
      available: true;
      keyframes: { total: number; approved: number; pending: number; failed: number; generating: number };
      videos: { total: number; generated: number; failed: number; generating: number };
    }
  | { available: false };

/** GET /api/project/media-status 成功返回（资产总数/就绪数/未就绪清单 + 按镜头分组）。 */
export interface MediaStatus {
  shotId?: string;
  totalAssets: number;
  readyAssets: number;
  pending: string[];
  /** 按镜头分组汇总（shotId 查询时仅含该镜头；样例数据源缺省）。 */
  byShot?: Array<{ shotId: string; totalAssets: number; readyAssets: number; pending: string[] }>;
}

/** 端点结构化结果的统一包裹（成功带数据，失败带错误码与信息）。 */
export type EndpointBody<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

// E2 任务 —— src/service/tasks 合同的界面侧镜像（只镜像形状、不 import 服务代码，形状手工同步）。

/** 任务类型：体检（本地只读扫描）/ 生成（素材生成全链）/ 导出（素材包 + 剪映草稿）。 */
export type TaskType = "health-check" | "generation" | "export";

/** 任务状态：排队中 / 执行中 / 已完结（取消与中断也落 finished，由 flags 区分）。 */
export type TaskState = "queued" | "running" | "finished";

/** 任务标志位：interrupted=应用重启时未完结被标记；cancelled=被用户取消；
 * abandoned=生成任务已提交平台后取消跟踪（平台任务继续跑，本端不再轮询与下载）。 */
export type TaskFlag = "interrupted" | "cancelled" | "abandoned";

/** 精细生命周期态（区分排队、运行、发单失联待核实、401 暂停、上游变更暂停与终态）。 */
export type TaskLifecycleState =
  | "queued"
  | "running"
  | "submission-uncertain"
  | "paused-for-auth"
  | "paused-stale"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "abandoned"
  | "interrupted";

/** 生成失败三态分类：远端未知、远端明确失败、远端已成功但本地保存失败（可免费补下载）。 */
export type GenerationFailureClass = "remote-unknown" | "remote-failed" | "local-save-failed";

export type TaskPauseReason =
  | "auth-expired"
  | "upstream-changed"
  | "balance-insufficient"
  | "network-offline"
  | "continuation-paused";

export type TaskInitiator = "creator" | "ai";

export type ReferenceIntentTag =
  | "character"
  | "outfit"
  | "scene_mood"
  | "object_shape"
  | "composition"
  | "color_style";

export type CharacterReferenceSubtype = "face_only" | "full_outfit";

export type ReferenceAdherenceStrength = "light" | "balanced" | "strict";

export interface GenerationReferenceSlot {
  path: string;
  version: string;
  sha256: string;
  referenceId?: string;
  cropId?: string;
  intent?: ReferenceIntentTag;
  characterSubtype?: CharacterReferenceSubtype;
  strength?: ReferenceAdherenceStrength;
}

/** 单个执行阶段的状态。 */
export type StageStatus = "pending" | "running" | "done" | "failed";

/** 任务自带步骤清单（进度按清单走，走完一步亮一格）。 */
export interface TaskStage {
  name: string;
  status: StageStatus;
}

/** 任务结果：与工具/端点同构的结构化返回（成功带 data，失败带 error）。 */
export type TaskResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; failureClass?: GenerationFailureClass; cdnUrl?: string; idempotencyKey?: string } };

/** 对外（端点/界面）的任务视图：由记录折叠出的当前态 + 创建/更新时间。 */
export type {
  BatchSnapshot,
  BatchItem,
  BatchTaskBinding,
  PlatformReceipt,
  GenerationCheckpoint,
} from "../../service/tasks/batch-authorization.js";
export type { LedgerRow, LedgerSummary, LedgerView } from "../../service/tasks/generation-facts.js";

export interface TaskView {
  authorizedBy?: string;
  generation?: import("../../service/tasks/batch-authorization.js").BatchTaskBinding;
  targetPlatform?: string;
  platformReceipt?: import("../../service/tasks/batch-authorization.js").PlatformReceipt;
  checkpoint?: import("../../service/tasks/batch-authorization.js").GenerationCheckpoint;
  cancelRequested?: boolean;
  recovery?: "reauthorization-required" | "accepted-interrupted" | "completed-from-checkpoint";
  id: string;
  type: TaskType;
  state: TaskState;
  flags: TaskFlag[];
  stages: TaskStage[];
  progressHint?: string;
  result?: TaskResult;
  lifecycleState?: TaskLifecycleState;
  failureClass?: GenerationFailureClass;
  pauseReason?: TaskPauseReason;
  idempotencyKey?: string;
  cdnUrl?: string;
  initiator?: TaskInitiator;
  conversationId?: string;
  continuationBatchId?: string;
  pricingUpdatedAt?: string;
  actualCredits?: number;
  retriedByTaskId?: string;
  /** 创建时间：该任务第一行的 at。 */
  createdAt: string;
  /** 最近更新时间：该任务最后一行的 at。 */
  updatedAt: string;
}

/** 「这次先看什么」的单条问题：CLI verify 的一条 issue + 影响面重算落到的镜头。 */
export interface HealthCheckIssueItem {
  code: string;
  message: string;
  path?: string;
  /** 本条问题落到哪些镜头；空数组表示不落到具体镜头（如配置、IDE 运行时）。 */
  shotIds: string[];
}

/** 体检汇总：首页「这次先看什么」卡的数据形状。 */
export interface HealthCheckSummary {
  checkedAt: string;
  projectName: string;
  projectRoot: string;
  /** 正文读取模式（统一为 content-tree）。 */
  mode: "content-tree";
  /** 一句话概览。 */
  headline: string;
  buckets: {
    /** 哪里对不上：结构、链接、合同比对类问题。 */
    mismatches: HealthCheckIssueItem[];
    /** 哪些改完没重看：正文/执行文件过期、自动区块被手改等「改完没有重新整理」类问题。 */
    needsRecheck: HealthCheckIssueItem[];
    /** 待办：缺文件、缺配置、缺运行时等「缺了要补」的问题。 */
    todos: HealthCheckIssueItem[];
  };
  /** 影响面重算：受本批问题波及的镜头（去重升序）。 */
  affectedShots: string[];
  stats: {
    issueCount: number;
    acceptedDeviationCount: number;
    shotCount: number;
    durationMs: number;
  };
}

/* ============== UI 收尾轮 —— E7 生成 / E8 顺序表与导出 / 写入档位 的界面侧镜像 ============== */

/** 可生成的素材类别（与服务端 GENERATION_CATEGORY_KEYS 同源；视频类用途固定「视频」）。 */
export type GenerateCategory = "character" | "scene" | "prop" | "style" | "keyframe" | "video";

/** 模拟平台剧本（演示与联调用；真实平台时代由平台配置取代）。 */
export type GenerateScenario = "success" | "payment-failed" | "slow";

/** generation 任务终态 result.data：生成结果摘要（与服务端 GenerationSummary 同形）。 */
export interface GenerationSummary {
  platform: string;
  platformTaskId: string;
  scenario: GenerateScenario;
  identity: { category: GenerateCategory; objectId: string; purpose: string };
  authorizedBy: string;
  version: number;
  candidate: number;
  fileName: string;
  relativePath: string;
  bytes: number;
  sha256: string;
  reviewStatus: "unreviewed";
  /** 媒体四态语义（media-human-state）：waiting = 等你看（待审核）。 */
  humanState: "waiting";
  mediaRecordPath: string;
  batchRecordPath: string;
}

/** export 任务终态 result.data 的剪映明细：生成成功。 */
export interface ExportDraftSuccessView {
  generated: true;
  draftDir: string;
  draftName: string;
  draftId: string;
  timelineId: string;
  warnings?: string[];
}

/** export 任务终态 result.data 的剪映明细：能力不可用降级（回执明示，不算任务失败）。 */
export interface ExportDraftDegradedView {
  generated: false;
  degraded: boolean;
  reason: string;
}

/** export 任务终态 result.data：导出回执（与服务端 ExportSummary 同形）。 */
export interface ExportSummary {
  exportedAt: string;
  sequenceFingerprint?: string;
  sequenceUpdatedAt?: string;
  exportDir: string;
  exportRelPath: string;
  manifestPath: string;
  instructionsPath: string;
  segments: { total: number; copied: number; missing: number; unreviewed: number };
  totalDurationSeconds: number;
  jianying: ExportDraftSuccessView | ExportDraftDegradedView;
}

/** PUT /api/sequence 的单片段入参（整表写；顺序 = 数组位置）。 */
export interface SequencePutSegment {
  shotId: string;
  storyboardIds: string[];
  trimStartSeconds?: number;
  trimEndSeconds?: number;
}

/** 片段当前选用状态三态（与 CLI currentVideoForShot 同口径）。 */
export type SequenceSelectionStatus = "accepted" | "unreviewed" | "missing";

/** 片段当前选用文件信息（GET 联动口径：素材记录实时派生，不落盘）。 */
export interface SequenceSelectionInfo {
  status: SequenceSelectionStatus;
  identity: { category: "video"; objectId: string; purpose: string } | null;
  fileName: string | null;
  version: number | null;
  candidate: number | null;
  reviewStatus: string | null;
  fileExists: boolean;
  durationSeconds: number | null;
  absolutePath: string | null;
  effectiveSeconds: number | null;
}

/** GET /api/sequence 的单片段视图（存储行 + 树与素材的实时联动信息）。 */
export interface SequenceSegmentView {
  order: number;
  shotId: string;
  shotKey: string | null;
  sceneId: string | null;
  groupId: string | null;
  shotExists: boolean;
  storyboardIds: string[];
  storyboardNames: string[];
  trimStartSeconds: number;
  trimEndSeconds: number | null;
  selection: SequenceSelectionInfo;
}

/** GET /api/sequence 的整表视图。 */
export interface SequenceTableView {
  fileExists: boolean;
  version: 1;
  sequenceFingerprint: string | null;
  warnings?: string[];
  updatedAt: string | null;
  segments: SequenceSegmentView[];
}

export type WriteMode = "readonly" | "approval" | "direct";
export type ThemeMode = "dark" | "light" | "system";

/** GET /api/settings/write-mode 的返回（只读；设置页保存值优先于环境变量；界面不再只有环境变量一条来源）。 */
export interface WriteModeInfo {
  mode: WriteMode;
  /** settings = 设置页保存值；env = 环境变量；default = 内置默认。 */
  source: "settings" | "env" | "default";
  envVar: string;
  envValue?: string;
}

/* ================= V6 应用级设置（GET|PUT /api/settings 的界面侧镜像） ================= */

/** 单项生效来源：设置页保存值 / 环境变量 / 内置默认。 */
export type SettingSource = "settings" | "env" | "default";

/** V6-M5 生成扩展平台枚举（与 service/settings/types.ts 完全一致）。 */
export type GenerationPlatformId = "mock" | "libtv" | "dreamina";

/** V6-M5 生成扩展只读配置快照（绝不含任何明文密钥或令牌）。 */
export interface GenerationExtensionSettings {
  enabled: boolean;
  provider: GenerationPlatformId;
  dreaminaCliPath: string | null;
  dreaminaProfile: string;
  libtvAccountBaseUrl: string;
  libtvCanvasBaseUrl: string;
  libtvCanvasId: string | null;
  libtvAllowInsecureLocalHttp: boolean;
  libtvCredentialsConfigured: boolean;
}

/** V6-M5 生成扩展保存入参（严格匹配服务端白名单，不含密钥明文字段）。 */
export interface GenerationExtensionSettingsSaveInput {
  enabled?: boolean;
  provider?: GenerationPlatformId;
  dreaminaCliPath?: string | null;
  dreaminaProfile?: string | null;
  libtvAccountBaseUrl?: string | null;
  libtvCanvasBaseUrl?: string | null;
  libtvCanvasId?: string | null;
  libtvAllowInsecureLocalHttp?: boolean;
}

/** 应用设置只读视图（V6 精简壳：写入档位、外观主题、默认创作目录、外部 FFmpeg 与可选生成扩展）。 */
export interface AppSettingsView {
  writeMode: {
    value: WriteMode;
    source: SettingSource;
    envVar: string;
    envValue: string | null;
    note: string;
  };
  themeMode?: ThemeMode;
  localeMode?: LocaleMode;
  externalFfmpegPath?: string | null;
  defaultWorkspaceDir?: string | null;
  /** V6-M5 可选生成扩展设置（默认关闭；绝不回传任何明文密钥/token）。 */
  generationExtension?: GenerationExtensionSettings;
  /** 上次保存时间（ISO）；从未保存为 null。 */
  savedAt: string | null;
  /** 是否落盘（技术明细，界面折叠展示）；不含本机设置目录的绝对路径。 */
  storage: { persistent: boolean };
  /** 配置损坏、环境变量覆盖等如实说明（原文展示）。 */
  notes: string[];
}

/** PUT /api/settings 的入参（服务端 strict 校验：未知字段会被拒绝）。 */
export interface AppSettingsSaveInput {
  writeMode?: WriteMode;
  themeMode?: ThemeMode;
  localeMode?: LocaleMode;
  externalFfmpegPath?: string | null;
  defaultWorkspaceDir?: string | null;
  generationExtension?: GenerationExtensionSettingsSaveInput;
}

export interface DiagnosticRedlineCheck {
  id: "no-plaintext-secrets" | "no-local-paths" | "no-raw-creative-or-chat-text" | "no-project-file-contents" | "bounded-size";
  label: string;
  passed: boolean;
  detail?: string;
}

export interface DiagnosticPreviewEntry {
  name: string;
  sizeBytes: number;
  preview: string;
}

export interface DiagnosticPreviewResult {
  ok: boolean;
  fileName: string;
  generatedAt: string;
  entries: DiagnosticPreviewEntry[];
  checks: DiagnosticRedlineCheck[];
  error?: { code: string; message: string };
}

export interface DiagnosticExportResult {
  ok: boolean;
  fileName?: string;
  path?: string;
  directory?: string;
  sizeBytes?: number;
  generatedAt: string;
  checks: DiagnosticRedlineCheck[];
  error?: { code: string; message: string };
}

export interface AboutIsolationLayer {
  id: "app" | "settings" | "project";
  title: string;
  locationNote: string;
  description: string;
}

export interface AboutLicenseEntry {
  fileName: string;
  title: string;
  component: string;
  licenseName: string;
  summary: string;
  content: string;
  available: boolean;
}

export interface AboutFfmpegStatus {
  mode: "external-configured" | "external-env" | "bundled-lgpl" | "missing";
  available: boolean;
  source: "configured" | "env" | "bundled" | null;
  configuredPath: string | null;
  activeLabel: string | null;
  fontsAvailable: boolean;
  message: string;
}

export interface AboutInfoView {
  appName: string;
  version: string;
  ffmpegNotice: string;
  ffmpegNoticeZh: string;
  isolationLayers: readonly AboutIsolationLayer[];
  ffmpeg: AboutFfmpegStatus;
  licenses: AboutLicenseEntry[];
}

export interface FfmpegProbeResult {
  ok: boolean;
  executablePath: string;
  executableLabel?: string;
  source?: "configured" | "env" | "bundled" | "manual" | null;
  version: string | null;
  isGpl: boolean;
  isLgpl: boolean;
  summary: string;
  message: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  checkedAt: string;
  currentVersion: string;
  hasUpdate: boolean;
  latestVersion: string | null;
  downloadUrl: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  message: string;
}

export interface RecentProjectCheckItem {
  path: string;
  status:
    | "ok"
    | "project-not-found"
    | "empty-directory"
    | "not-a-project"
    | "legacy-or-incomplete-project"
    | "newer-version-project"
    | "invalid-project-config"
    | "unsupported-content-format"
    | "step-directory-missing"
    | "project-read-failed";
  projectName: string | null;
  formatVersion?: number | null;
  mode?: string;
  message?: string;
  hint?: string;
}

export type StarterMode = "idea" | "outline" | "script";

/** 支持的外部协作 IDE 标识（与 CLI SUPPORTED_IDES 对齐）。 */
export type Ide = "codex" | "cursor" | "claude-code" | "trae";

export interface CreateProjectInput {
  path: string;
  projectName?: string;
  starterMode?: StarterMode;
  initialScript?: string;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  ide?: Ide;
}
