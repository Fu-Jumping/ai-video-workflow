import type { MediaCandidateRecord, MediaRecord } from "./media-records.js";
import type { MediaVariantEntry } from "./types.js";

/**
 * 人工审核四态（C5）。
 *
 * 存储层仍只有三态（未审／已审可用／已审不可用）；这里把它和「当前文件是否还和
 * 审核时一致」合起来，派生出人一眼能懂的四句话。四态不写回素材记录，
 * 每次都从记录与文件哈希重新算出来。
 */
export type HumanReviewState = "not-ready" | "waiting" | "accepted" | "needs-recheck";

export const humanReviewStateLabels: Record<HumanReviewState, string> = {
  "not-ready": "还没准备好",
  waiting: "等你看",
  accepted: "你已接受",
  "needs-recheck": "改过了需要重看"
};

/**
 * 单条候选的四态。
 *
 * `currentSha256` 为 undefined 表示文件不存在或读不到：此时即使记录写着已审可用，
 * 也不能说「你已接受」，因为页面里根本没有可看的文件。
 */
export function deriveCandidateHumanState(input: {
  candidate: MediaCandidateRecord;
  currentSha256?: string;
}): HumanReviewState {
  const { candidate, currentSha256 } = input;
  if (candidate.reviewStatus === "accepted") {
    if (currentSha256 === undefined) {
      return "not-ready";
    }
    if (!candidate.sha256 || candidate.sha256 === currentSha256) {
      return "accepted";
    }
    return "needs-recheck";
  }
  if (candidate.reviewStatus === "rejected") {
    return "not-ready";
  }
  if (
    candidate.reviewStatus === "unreviewed" &&
    candidate.selected &&
    candidate.downloadStatus === "downloaded" &&
    currentSha256 !== undefined
  ) {
    return "waiting";
  }
  return "not-ready";
}

/** 汇总优先级固定为：需要重看 > 等你看 > 还没准备好 > 你已接受。 */
const humanStatePriority: readonly HumanReviewState[] = ["needs-recheck", "waiting", "not-ready", "accepted"];

export function summarizeHumanReviewStates(states: HumanReviewState[]): HumanReviewState {
  if (states.length === 0) {
    return "not-ready";
  }
  for (const state of humanStatePriority) {
    if (states.includes(state)) {
      return state;
    }
  }
  return "not-ready";
}

function pickEnabledVariantCandidate(
  record: MediaRecord,
  enabledVariants: readonly MediaVariantEntry[]
): MediaCandidateRecord | undefined {
  if (enabledVariants.length === 0) return undefined;
  const acceptedVariant = enabledVariants.find((variant) => variant.status === "accepted");
  const preferred = acceptedVariant ?? enabledVariants[0]!;
  const matched = record.candidates.find((candidate) => candidate.fileName === preferred.fileName);
  if (matched) return matched;
  for (const variant of enabledVariants) {
    const candidate = record.candidates.find((item) => item.fileName === variant.fileName);
    if (candidate) return candidate;
  }
  return undefined;
}

/**
 * 一条素材记录的「主候选」：当前选用命中的那个；多视角包模式（已定义 `active_variants`）
 * 下以启用的变体为准，避免停用后残留 `selected: true` 的旧候选仍被视为主候选；
 * 否则退回标记为选用的那个。历史候选（旧版本、未选用）不参与镜头页汇总，避免旧图把状态拖成「等你看」。
 */
export function primaryMediaCandidate(record: MediaRecord): MediaCandidateRecord | undefined {
  const bySelection = record.currentSelection
    ? record.candidates.find((candidate) => candidate.fileName === record.currentSelection)
    : undefined;
  if (bySelection) return bySelection;
  if (record.active_variants !== undefined) {
    return pickEnabledVariantCandidate(record, activeMediaVariants(record));
  }
  const bySelected = record.candidates.find((candidate) => candidate.selected);
  if (bySelected) return bySelected;
  return pickEnabledVariantCandidate(record, activeMediaVariants(record));
}

/** 返回多视角包中所有处于启用状态的变体条目。 */
export function activeMediaVariants(record: MediaRecord): MediaVariantEntry[] {
  if (record.active_variants !== undefined) {
    return record.active_variants.filter((variant) => variant.enabled);
  }
  return record.candidates
    .filter((candidate) => candidate.selected && Boolean(candidate.subtag))
    .map((candidate) => ({
      fileName: candidate.fileName,
      subtag: candidate.subtag,
      enabled: true,
      status: candidate.reviewStatus,
      ...(candidate.known_defects ? { known_defects: candidate.known_defects } : {})
    }));
}

/** 返回多视角包中所有已启用的候选记录。 */
export function activeMediaCandidates(record: MediaRecord): MediaCandidateRecord[] {
  const activeNames = new Set(activeMediaVariants(record).map((variant) => variant.fileName));
  if (activeNames.size > 0) {
    return record.candidates.filter((candidate) => activeNames.has(candidate.fileName));
  }
  const primary = primaryMediaCandidate(record);
  return primary ? [primary] : [];
}
