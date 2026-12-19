// 工作台 / 审阅 / 结构修改消费的服务端合同类型汇总（全部 type-only 引用，运行时零依赖）。
import type { ProposalStatus } from "../../service/persist/proposal-store.js";

export type TargetRef =
  | { kind: "project" }
  | { kind: "shot"; shotId: string }
  | { kind: "document"; documentId: string }
  | { kind: "setting"; documentId: string };

export type { ProjectStepId, ProjectStepId as StepId } from "../../service/project/project-documents.js";
export type { StructureNode, StructureSnapshot } from "../../service/project/structure-model.js";
export type { StructureOperation, StructureImpact, StructureDeletion } from "../../service/project/structure-impact.js";
export type { PreparedStructurePreview } from "../../service/project/structure-editor.js";
export type { StructureReceipt } from "../../service/persist/structure-edit-store.js";
export type {
  ProposalDetail,
  ProposalTargetDiff,
  ProposalVersionCompare,
  ProposalVersionCompareEntry,
  ProposalConfirmSummary,
  ProposalApplySummary,
  ProposalRollbackSummary,
  ProposalIterateSummary,
} from "../../service/project/session.js";
export type {
  ProposalStatus,
  ProposalRecord,
  ProposalTarget,
  ProposalRequirements,
  ProposalConflict,
  ProposalDiscussionEntry,
  ProposalWriteResult,
  ProposalWriteFileResult,
  ProposalRefreshSummary,
} from "../../service/persist/proposal-store.js";
export type { LineDiffEntry } from "../../service/project/diff-engine.js";
export type {
  ProposalChange,
  ProposalSelectionView,
  ProposalSelectionInput,
  ProposalApplyInput,
} from "../../service/project/proposal-selection.js";
export type { ShotContext } from "../../service/project/read-types.js";
export type {
  StoryboardReviewView,
  StoryboardShotView,
  StoryboardVideoStatusView,
  StoryboardSegmentView,
  StoryboardCandidateView,
  StoryboardReferenceCategory,
  StoryboardReferenceItem,
  StoryboardSettingReference,
  StoryboardDurationView,
  StoryboardBaseline,
} from "../../service/project/storyboard-review.js";
export type { StoryboardSaveInput, StoryboardSaveRequest, StoryboardSaveResult } from "../../service/project/storyboard-write.js";
export type { MediaAssetView, MediaAssetsView, MediaStatusSummary } from "../../service/project/read-model.js";
export type { MediaReviewInput, MediaReviewSummary } from "../../service/project/media-review.js";
export type { MediaSelectInput, MediaSelectSummary } from "../../service/project/media-select.js";
export type {
  ReviewCandidateView,
  ReviewMediaRecordView,
  ReviewQueueView,
  ReviewShotEntry,
} from "../../service/project/review-queue.js";

/** 提案列表项（GET /api/proposals 的返回条目；服务端在 main.ts 内联构造，形状冻结）。 */
export interface ProposalSummaryItem {
  id: string;
  status: ProposalStatus;
  version: number;
  flags: string[];
  createdAt: string;
  updatedAt: string;
  newGoal: string;
  targetCount: number;
  shotIds?: string[];
  writeResultStatus?: "written" | "failed" | "conflict" | null;
  rolledBack?: boolean;
}

/** 拒绝回执（POST /api/proposals/:id/reject）。 */
export interface ProposalRejectSummary {
  id: string;
  status: ProposalStatus;
  handledRelPath: string;
}

/** 评论回执（POST /api/proposals/:id/comments）。 */
export interface ProposalCommentSummary {
  id: string;
  discussionCount: number;
}

/** 服务端固定拒绝文案（persist/proposal-store.ts 导出常量的界面侧副本——
 *  渲染层不运行时引用服务模块，文案冻结时两处同步改）。 */
export const PROPOSAL_REJECTED_NOTICE = "用户已拒绝该提案，文件未被修改";
