// 后台任务层与 B2-B 调度/生成防重/参考槽位类型合同。
// 兼容既有 E2/V3/V4′ 视图结构（queued | running | finished + flags），同时补齐生命周期子态、
// 失败三态分类、幂等键、补下载链接、定价日期、双对话共享配额来源追踪等合同字段。
import type { BatchTaskBinding, PlatformReceipt, GenerationCheckpoint } from "./batch-authorization.js";

export type TaskType = "health-check" | "generation" | "export";

/** 任务粗粒度状态：排队中 / 执行中 / 已完结（供既有一级筛选与 UI 兼容性使用）。 */
export type TaskState = "queued" | "running" | "finished";

export type TaskFlag = "interrupted" | "cancelled" | "abandoned";

export type StageStatus = "pending" | "running" | "done" | "failed";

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

export interface TaskStage {
  name: string;
  status: StageStatus;
}

export type TaskResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; failureClass?: GenerationFailureClass; cdnUrl?: string; idempotencyKey?: string } };

export interface TaskRecordLine {
  at: string;
  id: string;
  type: TaskType;
  state: TaskState;
  flags?: TaskFlag[];
  authorizedBy?: string;
  generation?: BatchTaskBinding;
  targetPlatform?: string;
  platformReceipt?: PlatformReceipt;
  checkpoint?: GenerationCheckpoint;
  cancelRequested?: boolean;
  recovery?: "reauthorization-required" | "accepted-interrupted" | "completed-from-checkpoint";
  stages?: TaskStage[];
  progressHint?: string;
  result?: TaskResult;
  /** B2-B：精细生命周期子态、失败三态、停顿原因、幂等键与平台产出直链。 */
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
}

export interface TaskView {
  id: string;
  type: TaskType;
  state: TaskState;
  flags: TaskFlag[];
  authorizedBy?: string;
  generation?: BatchTaskBinding;
  targetPlatform?: string;
  platformReceipt?: PlatformReceipt;
  checkpoint?: GenerationCheckpoint;
  cancelRequested?: boolean;
  recovery?: "reauthorization-required" | "accepted-interrupted" | "completed-from-checkpoint";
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
  createdAt: string;
  updatedAt: string;
}
