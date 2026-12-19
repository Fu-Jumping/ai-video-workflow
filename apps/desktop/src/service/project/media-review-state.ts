import { humanReviewStateLabels, type HumanReviewState } from "ai-video-workflow/lib/media-human-state";
import { mediaIdentityCanonicalKey, type MediaCandidateRecord, type MediaRecord } from "ai-video-workflow/lib/media-records";
import { mediaRecheckMarkerKey, type MediaReviewRead } from "../persist/media-review-store.js";

export type MediaReviewReason = "需要重看" | "文件已变化，需要重看" | "审核记录缺少哈希，需要审核" | "媒体审核文件异常，需要重看" | "结构变化，需要重看";
export interface DesktopMediaReviewState {
  humanState: HumanReviewState;
  humanStateLabel: string;
  reviewReason?: MediaReviewReason;
  markedNeedsRecheck: boolean;
  reviewFileInvalid: boolean;
}

/** D26 桌面唯一派生：CLI schema 不改，哈希和重看事实不借用 note 或伪造字段。 */
export function deriveMediaReviewState(input: {
  record: MediaRecord;
  candidate: MediaCandidateRecord;
  currentSha256?: string;
  review: MediaReviewRead;
  structurePending?: boolean;
}): DesktopMediaReviewState {
  const { record, candidate, currentSha256, review } = input;
  const key = mediaRecheckMarkerKey({ identityKey: mediaIdentityCanonicalKey(record.identity), ...candidate });
  const markedNeedsRecheck = review.needsRecheck.some((marker) => mediaRecheckMarkerKey(marker) === key);
  const base = { markedNeedsRecheck, reviewFileInvalid: review.status === "invalid" };
  const result = (humanState: HumanReviewState, reviewReason?: MediaReviewReason): DesktopMediaReviewState => ({
    ...base, humanState,
    humanStateLabel: review.status === "invalid" && humanState === "needs-recheck" ? "媒体审核文件异常，需要重看" : markedNeedsRecheck && humanState === "needs-recheck" ? "需要重看" : humanReviewStateLabels[humanState],
    ...(reviewReason === undefined ? {} : { reviewReason }),
  });
  // 拒绝和不可读优先于任何残留 marker；不能把拒绝误当成待重看试用。
  if (candidate.reviewStatus === "rejected" || currentSha256 === undefined) return result("not-ready");
  if (review.status === "invalid") return result("needs-recheck", "媒体审核文件异常，需要重看");
  if (markedNeedsRecheck) return result("needs-recheck", "需要重看");
  if (input.structurePending && candidate.reviewStatus === "accepted") return result("needs-recheck", "结构变化，需要重看");
  if (candidate.reviewStatus === "accepted") {
    if (!candidate.sha256 || !/^[a-f\d]{64}$/iu.test(candidate.sha256)) return result("waiting", "审核记录缺少哈希，需要审核");
    if (candidate.sha256.toLowerCase() !== currentSha256.toLowerCase()) return result("needs-recheck", "文件已变化，需要重看");
    return result("accepted");
  }
  return result(candidate.selected && candidate.downloadStatus === "downloaded" ? "waiting" : "not-ready");
}
