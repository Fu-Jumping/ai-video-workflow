import type { KeyframeMode, WorkflowProfile } from "ai-video-workflow/lib/types";

/** 项目概览附加盘：结构性问题。 */
export interface ProjectOverviewIssue {
  code: string;
  message: string;
  path?: string;
}

/** LibTV 绑定与生成状态。 */
export type ProjectLibTvState =
  | {
      available: true;
      keyframes: { total: number; approved: number; pending: number; failed: number; generating: number };
      videos: { total: number; generated: number; failed: number; generating: number };
    }
  | { available: false };

/** 项目概览。 */
export interface ProjectOverview {
  projectName: string;
  logline: string;
  currentStep: string;
  shotCount: number;
  issues?: ProjectOverviewIssue[];
  warnings?: string[];
  pendingProposals?: string[];
  pendingProposalSummaries?: Array<{ id: string; status: string; summary: string }>;
  libtv?: ProjectLibTvState;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  step4Skipped?: boolean;
}

/** 单镜头上下文。 */
export interface ShotContext {
  shotId: string;
  scene: string;
  description: string;
  storyboard: string;
  prevShotId?: string;
  nextShotId?: string;
  manualProtection?: "none" | "manual-locked" | "manual-upstream-changed";
}

/** 批量镜头上下文。 */
export interface BatchShotContext {
  shots: ShotContext[];
  missingShotIds: string[];
}

/** 媒体资产状态汇总。 */
export interface MediaStatus {
  shotId?: string;
  totalAssets: number;
  readyAssets: number;
  pending: string[];
  byShot?: Array<{ shotId: string; totalAssets: number; readyAssets: number; pending: string[] }>;
}

/** 项目上下文数据源接口。 */
export interface ProjectDataSource {
  getOverview(): ProjectOverview;
  getShotContext(shotId: string): ShotContext;
  getMediaStatus(query: { shotId?: string }): MediaStatus;
}

/** 工作区/审查目标引用类型（从旧 project-context.ts 保留最小无 Zod 形状）。 */
export type TargetRef =
  | { kind: "project" }
  | { kind: "shot"; shotId: string }
  | { kind: "document"; documentId: string }
  | { kind: "setting"; documentId: string };

export class ShotNotFoundError extends Error {
  constructor(shotId: string) {
    super(`镜头不存在：${shotId}`);
    this.name = "ShotNotFoundError";
  }
}

export type StructuredToolResult<T> =
  | { ok: true; data: T; modelView?: string; creatorView?: string }
  | { ok: false; error: { code: string; message: string }; modelView?: string; creatorView?: string };

export async function foldDataSourceError<T>(
  run: () => T,
  formatViews?: (data: T) => { modelView: string; creatorView: string },
): Promise<StructuredToolResult<T>> {
  try {
    const data = run();
    const views = formatViews?.(data);
    return { ok: true, data, ...(views ?? {}) };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ShotNotFoundError) {
      return {
        ok: false,
        error: { code: "not_found", message },
        modelView: message,
        creatorView: "没有找到对应的镜头信息。",
      };
    }
    return {
      ok: false,
      error: { code: "source_error", message },
      modelView: message,
      creatorView: "读取项目资料时遇到一点问题。",
    };
  }
}
