export type Ide = "codex" | "cursor" | "claude-code" | "trae";

export type AdapterId = Ide | "obsidian" | "mcp" | "cherry-studio";

export type Platform =
  | "openai"
  | "gpt-image-2"
  | "dreamina"
  | "veo"
  | "runway"
  | "luma"
  | "minimax"
  | "seedance"
  | "midjourney"
  | "libtv"
  | "nanobanana"
  | "gpt-image"
  | "none";

export type KeyframeMode = "all" | "on_demand" | "skip";

export type WorkflowProfile = "standard" | "agile";

export type LintLevel = "off" | "warn" | "error";

export type PromptLintRuleId =
  | "prompt-compass-word"
  | "prompt-meta-language"
  | "prompt-negative-in-positive"
  | "prompt-slot-overload"
  | "dialogue-coverage-check"
  | "prompt-body-drift"
  | "dialect-reminder-check";

export interface LintConfig {
  enabled?: boolean;
  slot_limit?: number;
  compass_whitelist?: string[];
  dialect_whitelist?: string[];
  rules?: Partial<Record<PromptLintRuleId, LintLevel>>;
}

export type StartFromMode = "research" | "script";

export type ResearchPlatform =
  | "auto"
  | "bilibili"
  | "douyin"
  | "xiaohongshu"
  | "weibo"
  | "kuaishou"
  | "tieba"
  | "zhihu"
  | "web"
  // 本地文件来源（非 URL）：由工具对 local-file 来源自动标注，CLI --platform 不接受该值。
  | "local";

export type ResearchRuntime = "auto" | "toolbox" | "ide-inbox";

export type IssueCode =
  | "missing-project-root"
  | "project-root-not-directory"
  | "invalid-project-config"
  | "invalid-project-config-yaml"
  | "invalid-export-project"
  | "nested-project"
  | "invalid-sync-target"
  | "missing-config"
  | "missing-step0-file"
  | "missing-image-default-platform"
  | "missing-video-default-platform"
  | "missing-step6-file"
  | "missing-step7-file"
  | "missing-step7-source-highlights"
  | "missing-step7-platform-section"
  | "missing-step7-avoid-section"
  | "invalid-step7-overview"
  | "missing-step4-section"
  | "missing-character-triview"
  | "missing-scene-reference-image"
  | "missing-storyboard-reference-assets"
  | "undeclared-reference-asset"
  | "missing-step4-reference-asset"
  | "missing-step4-platform-execution-setting"
  | "missing-step5-reference-asset"
  | "missing-step5-platform-execution-setting"
  | "missing-shot-group"
  | "duplicate-shot-id"
  | "shot-group-mismatch"
  | "invalid-storyboard-segment-count"
  | "invalid-keyframe-mapping"
  | "invalid-step4-midjourney-parameter"
  | "missing-step4-gpt-image-2-platform-setting"
  | "invalid-step4-gpt-image-2-parameter"
  | "invalid-step4-gpt-image-2-copyable-language"
  | "missing-step4-dreamina-platform-setting"
  | "invalid-step4-dreamina-parameter"
  | "invalid-step4-dreamina-copyable-language"
  | "invalid-step5-contract"
  | "invalid-research-source-id"
  | "research-sensitive-auth-material"
  | "step1-assumption-markers"
  | "step1-decision-log-missing"
  | "step1-decision-log-unconfirmed"
  | "step1-interview-log-empty"
  | "invalid-reference-asset-token"
  | "absolute-path-link"
  | "step4-forbidden-text"
  | "step4-avoid-double-prefix"
  | "step4-midjourney-prompt-too-long"
  | "invalid-step4-midjourney-style-parameter"
  | "invalid-step4-midjourney-stylize-range"
  | "invalid-step4-midjourney-chinese-length"
  | "invalid-step4-midjourney-copyable-language"
  | "step4-quick-guide-meta-language"
  | "step5-generic-negative-only"
  | "step5-forbidden-image-platform-parameter"
  | "missing-ide-runtime"
  | "missing-shared-agent-entry"
  | "shared-agent-entry-needs-merge"
  | "invalid-shared-agent-entry"
  | "missing-shared-agent-doc"
  | "invalid-shared-agent-doc"
  | "agent-runtime-conflict"
  | "missing-step3-step4-link"
  | "broken-step3-step4-link"
  | "broken-relative-link"
  | "missing-obsidian-dashboard"
  | "invalid-obsidian-dashboard"
  | "missing-obsidian-base"
  | "missing-obsidian-base-view"
  | "invalid-obsidian-base-yaml"
  | "invalid-obsidian-canvas-json"
  | "invalid-obsidian-shot-review"
  | "invalid-obsidian-agent-handoff"
  | "invalid-obsidian-ui-config"
  | "missing-obsidian-source-path"
  | "broken-obsidian-source-path"
  | "invalid-obsidian-frontmatter"
  | "obsidian-absolute-link"
  | "broken-obsidian-markdown-link"
  | "broken-obsidian-markdown-anchor"
  | "missing-obsidian-manifest"
  | "invalid-obsidian-manifest"
  | "missing-obsidian-manifest-file"
  | "obsidian-manifest-hash-mismatch"
  | "obsidian-manifest-source-mismatch"
  | "obsidian-view-stale"
  | "obsidian-vault-not-directory"
  | "unsafe-obsidian-force-target"
  | "invalid-deviations-yaml"
  | "invalid-deviation-entry"
  | "invalid-media-record"
  | "duplicate-media-record"
  | "media-record-identity-mismatch"
  | "duplicate-media-version"
  | "media-record-missing-file"
  | "media-record-empty-file"
  | "media-record-size-mismatch"
  | "media-record-hash-mismatch"
  | "media-record-unsafe-path"
  | "media-record-selection-missing"
  | "invalid-shot-duration"
  | "unsupported-content-format"
  | "content-tree-missing"
  | "content-tree-incomplete"
  | "content-tree-pending"
  | "content-block-marker-invalid"
  | "content-index-missing"
  | "content-index-stale"
  | "content-legacy-and-tree-coexist"
  | "content-identity-invalid"
  | "content-segment-prefix-mismatch"
  | "content-summary-stale"
  | "content-execution-stale"
  | "content-summary-execution-mismatch"
  | "content-summary-manual-drift"
  | "content-write-failed"
  | "media-identity-conflict"
  | "missing-setting-id"
  | "invalid-setting-id"
  | "duplicate-setting-id"
  | "wrong-setting-id-kind"
  | "roughcut-plan-mismatch"
  | "roughcut-missing-material"
  | "media-pack-conflict"
  | "jianying-draft-error"
  | "jianying-draft-skip"
  | "shot-duration-exceeded"
  | "prompt-compass-word"
  | "prompt-meta-language"
  | "prompt-negative-in-positive"
  | "prompt-slot-overload"
  | "dialogue-coverage-check"
  | "prompt-body-drift"
  | "dialect-reminder-check"
  | "stale-downstream-document";

export interface LibTvGenerationTargetOverride {
  model: string;
  settings?: Record<string, unknown>;
}

export interface LibTvProjectConfig {
  image_model?: string;
  video_model?: string;
  concurrency?: number;
  image_settings?: Record<string, unknown>;
  video_settings?: Record<string, unknown>;
  /** 按稳定生成目标 ID 保存的模型与参数覆盖；项目默认值只影响未覆盖目标。 */
  targets?: Record<string, LibTvGenerationTargetOverride>;
}

export interface ProjectConfig {
  formatVersion?: number;
  minAppVersion?: string;
  projectName?: string;
  pack: string;
  ide: Ide;
  aspect_ratio?: string;
  fps?: number;
  image_avoid_words?: string | string[];
  video_style_limit?: string | string[];
  platforms: {
    image: { default: Platform; model?: string; stylize?: number };
    video: { default: Platform; model?: string; max_shot_seconds?: number };
  };
  workflow: {
    research_step?: {
      enabled: boolean;
    };
    enhanced_flow: {
      enabled: boolean;
    };
    rough_cut?: {
      enabled: boolean;
    };
    keyframe_mode?: KeyframeMode;
    profile?: WorkflowProfile;
    single_file_shot?: boolean;
  };
  content?: {
    format_version?: number;
  };
  libtv?: LibTvProjectConfig;
  lint?: LintConfig;
}

export interface MediaVariantEntry {
  fileName: string;
  subtag?: string;
  enabled: boolean;
  status: "unreviewed" | "accepted" | "rejected";
  known_defects?: string[];
}

export interface ShotNegativeConstraints {
  customBlockItems: string[];
  commonSectionItems: string[];
  assetDefectItems: string[];
  merged: string[];
}

export interface CanvasExecutionCard {
  shotId: string;
  uploadSlots: Array<{
    index: number;
    mixedPlaceholder: string;
    token: string;
    filePath?: string;
    pendingNote?: string;
    isKeyframe?: boolean;
  }>;
  copyablePrompt: string;
  negativeConstraints: string[];
  selfGenKeyframeNotes: string[];
}

export interface EdlEntry {
  watchOrder: number;
  shotId: string;
  sceneId: string;
  category: "转场/叠化" | "黑场/渐亮/切黑" | "日期/字幕/片名" | "片段拼贴复用" | "后期包装";
  description: string;
  sourcePath: string;
}

export interface CreateProjectOptions {
  targetRoot: string;
  projectName: string;
  pack: string;
  ide: Ide;
  imagePlatform: Platform;
  videoPlatform: Platform;
  startFrom?: StartFromMode;
  force?: boolean;
}

export interface SyncProjectOptions {
  repoRoot: string;
  projectRoot: string;
  pack: string;
  ide: Ide;
}

export interface VerificationIssue {
  code: IssueCode;
  message: string;
  path?: string;
}

export type WorkflowMode = "standard" | "scene-basis" | "minimal-video" | "hybrid";

/**
 * 正文读取模式。
 *
 * content-tree：声明 content.format_version=1，统一读 03_分镜与镜头/ 内容树；
 * legacy：早期 03/04/05 格式（CLI 可读取，桌面端只读拦截）。
 */
export type ContentMode = "legacy" | "content-tree";

export interface WorkflowDeviation {
  rule: string;
  scope?: string;
  reason?: string;
  confirmed_by?: string;
  confirmed_at?: string;
}

export interface WorkflowShotMode {
  id: string;
  mode: WorkflowMode;
  reason?: string;
}

export interface VerificationResult {
  ok: boolean;
  issues: VerificationIssue[];
  acceptedDeviations?: VerificationIssue[];
  /**
   * 软警告：提示但不阻塞 `ok`，也不参与偏离登记（Issue #3：Step 1 决策访谈）。
   * 为空时省略该键，保持既有 `toEqual({ ok, issues })` 断言兼容。
   */
  warnings?: VerificationIssue[];
}
