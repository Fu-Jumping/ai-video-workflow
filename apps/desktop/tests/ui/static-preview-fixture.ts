import type { StaticPreviewView } from "../../src/ui/lib/static-preview-contracts.js";

export function previewFixture(durations: Array<number | null> = [2, 3]): StaticPreviewView {
  return {
    source: "confirmed",
    sequenceFingerprint: "a".repeat(64),
    sequenceUpdatedAt: "2026-10-31T00:00:00Z",
    previewFingerprint: "a".repeat(64),
    totalDurationSeconds: durations.includes(null) ? null : durations.reduce<number>((sum, value) => sum + value!, 0),
    canPlay: durations.length > 0,
    segments: durations.map((duration, index) => ({
      id: `${index}:shot-${index}`, order: index + 1, shotId: `shot-${index}`, shotName: `镜头${index + 1}`,
      sceneId: "scene-001", sceneName: "客厅", groupId: "group-001", groupName: "会面",
      storyboardIds: [], storyboardNames: [],
      image: { status: "missing", fileName: null, absolutePath: null, identityKey: null, selectionStatus: "missing", humanState: "not-ready", reviewStatus: null, reviewReason: null, missingReason: "没有当前选用图片" },
      subtitle: index === 0 ? "你好\n再见" : null,
      missingSubtitleReason: index === 0 ? null : "无台词",
      plannedDurationSeconds: duration, durationKnown: duration !== null,
      durationBasis: duration === null ? "unknown" : "explicit-trim",
      durationReason: duration === null ? "未知时长" : null,
      effectiveTrim: { startSeconds: 0, endSeconds: duration }, canPlay: true, unavailableReason: null, isUnsavedDraft: false,
    })),
  };
}
