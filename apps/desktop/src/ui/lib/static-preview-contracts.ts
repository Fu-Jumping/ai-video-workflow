export type StaticPreviewSource = "confirmed";

export interface StaticPreviewImage {
  status: "available" | "missing";
  fileName: string | null;
  absolutePath: string | null;
  identityKey: string | null;
  selectionStatus: "accepted" | "unreviewed" | "missing";
  humanState: "accepted" | "waiting" | "needs-recheck" | "not-ready";
  reviewStatus: string | null;
  reviewReason: string | null;
  missingReason: string | null;
}

export interface StaticPreviewSegment {
  id: string;
  order: number;
  shotId: string;
  shotName: string;
  sceneId: string | null;
  sceneName: string | null;
  groupId: string | null;
  groupName: string | null;
  storyboardIds: string[];
  storyboardNames: string[];
  image: StaticPreviewImage;
  subtitle: string | null;
  missingSubtitleReason: string | null;
  plannedDurationSeconds: number | null;
  durationKnown: boolean;
  durationBasis: "selected-media" | "explicit-trim" | "unknown";
  durationReason: string | null;
  effectiveTrim: { startSeconds: number; endSeconds: number | null };
  canPlay: boolean;
  unavailableReason: string | null;
  isUnsavedDraft: boolean;
}

export interface StaticPreviewView {
  source: StaticPreviewSource;
  sequenceFingerprint: string | null;
  sequenceUpdatedAt: string | null;
  previewFingerprint: string | null;
  segments: StaticPreviewSegment[];
  totalDurationSeconds: number | null;
  canPlay: boolean;
}
