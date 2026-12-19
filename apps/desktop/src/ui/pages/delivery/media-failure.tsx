// V4 交付 —— 媒体失败分类与下一步：missing / unreadable / review-rejected / duration-unknown /
// thumbnail-failed / playback-failed 六类各自独立，互不混淆；主视图只给「下一步」引导，
// 绝对路径、原始堆栈与内部错误码只进折叠的「媒体明细」技术区（默认收起）。
import { Button } from "../../components/ui/button.js";
import { navigate } from "../../lib/router.js";

export type MediaFailureKind = "missing" | "unreadable" | "review-rejected" | "duration-unknown" | "thumbnail-failed" | "playback-failed";

interface MediaFailureCopy { title: string; next: string }

const copy: Record<MediaFailureKind, MediaFailureCopy> = {
  missing: {
    title: "文件缺失",
    next: "下一步：重试读取，或定位镜头核对素材文件",
  },
  unreadable: {
    title: "格式不可读",
    next: "下一步：重试读取，或定位镜头更换可用素材",
  },
  "review-rejected": {
    title: "素材未通过审核",
    next: "下一步：去审核查看原因或重选素材",
  },
  "duration-unknown": {
    title: "时长未知",
    next: "下一步：预演按默认时长推进，交付前核对",
  },
  "thumbnail-failed": {
    title: "缩略图失败",
    next: "下一步：重试读取，或定位镜头查看原素材",
  },
  "playback-failed": {
    title: "播放失败",
    next: "下一步：重试读取，或定位镜头检查原素材",
  },
};

/**
 * 媒体失败条：六类共用同一外壳（data-kind 区分），操作文案「重试读取」「定位镜头」保持精确；
 * 素材未通过审核时另给「去审核」（只读跳转，不改变任何事实）。
 */
export function MediaFailure({ kind, technical, onRetry, onLocate, onReview }: { kind: MediaFailureKind; technical?: string; onRetry: () => void; onLocate: () => void; /** 审核拒绝时的「去审核」：调用方给带镜头定位的跳转，缺省只回审核页。 */ onReview?: () => void }) {
  const item = copy[kind];
  return <div data-testid="media-failure" data-kind={kind} role="status" className="media-failure">
    <p className="static-preview__placeholder-title">{item.title}</p>
    <p className="delivery-next-steps" data-testid="media-failure-next-step">{item.next}</p>
    <div className="static-preview__failure-actions media-failure__actions">
      <Button size="sm" variant="outline" onClick={onRetry}>重试读取</Button>
      <Button size="sm" variant="outline" onClick={onLocate}>定位镜头</Button>
      {kind === "review-rejected" && <Button data-testid="media-failure-review-entry" size="sm" onClick={() => { if (onReview !== undefined) onReview(); else navigate("review"); }}>去审核</Button>}
    </div>
    <details className="media-failure__detail" data-testid="media-failure-detail">
      <summary>媒体明细</summary>
      <p>{technical ?? "无更多信息"}</p>
    </details>
  </div>;
}