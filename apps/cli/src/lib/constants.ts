import type { Ide, KeyframeMode, Platform, ProjectConfig, WorkflowProfile } from "./types.js";

export const WORKFLOW_STEPS = [
  { step: 0, directory: "00_前期研究", label: "前期研究", sourceKind: "research" },
  { step: 1, directory: "01_概念策划", label: "概念策划", sourceKind: "concept" },
  { step: 2, directory: "02_世界设定", label: "世界设定", sourceKind: "setting" },
  { step: 3, directory: "03_分镜与镜头", label: "分镜与镜头", sourceKind: "storyboard" },
  { step: 4, directory: "04_关键帧生成", label: "关键帧生成", sourceKind: "image-prompt" },
  { step: 5, directory: "05_视频生成", label: "视频生成", sourceKind: "video-prompt" },
  { step: 6, directory: "06_执行计划", label: "执行计划", sourceKind: "execution-plan" },
  { step: 7, directory: "07_发布物料", label: "发布物料", sourceKind: "publish" }
] as const;

export const STEP_DIRS = WORKFLOW_STEPS.map((step) => step.directory);

export const STEP_DIR_BY_NUMBER = Object.fromEntries(WORKFLOW_STEPS.map((step) => [step.step, step.directory])) as Record<number, string>;

export type WorkflowStep = typeof WORKFLOW_STEPS[number];

export const STEP0_FILES = [
  "00_研究总览.md",
  "01_资料索引.md",
  "02_摘录卡片.md",
  "03_主题归纳.md",
  "04_创作简报.md"
] as const;

export const STORY_KERNEL_FILE = "故事内核.md";

/** 按场完整剧本文件名；与故事内核同在 01_概念策划 下。 */
export const SCRIPT_FILE = "剧本.md";

/** Step 1 决策记录文件名（Issue #3：动笔前访谈的答复事实源）。 */
export const DECISION_LOG_FILE = "00_决策记录.md";

export const STEP6_FILES = [
  "00_执行计划.md",
  "01_图片执行计划.md",
  "02_视频执行计划.md"
] as const;

export const STEP6_EDL_FILE = "03_剪映后期剪辑清单.md";
export const STEP6_PACKAGING_DIR = "06_执行计划/包装物料";
export const TRANSITION_FRAMES_DIR = "05_视频生成/_衔接帧";

export const STEP7_FILES = [
  "00_发布总表.md",
  "01_标题.md",
  "02_简介正文.md",
  "03_话题标签.md",
  "04_封面文案.md"
] as const;

export const SUPPORTED_IDES: Ide[] = ["codex", "cursor", "claude-code", "trae"];
export const SUPPORTED_PLATFORMS: Platform[] = [
  "openai",
  "gpt-image-2",
  "dreamina",
  "veo",
  "runway",
  "luma",
  "minimax",
  "seedance",
  "midjourney",
  "libtv",
  "nanobanana",
  "gpt-image",
  "none"
];

export const PLATFORM_DISPLAY_NAMES: Record<Platform, string> = {
  openai: "OpenAI",
  "gpt-image-2": "GPT Image 2（LibTV）",
  dreamina: "即梦（Dreamina）",
  veo: "Veo",
  runway: "Runway",
  luma: "Luma",
  minimax: "MiniMax",
  seedance: "Seedance",
  midjourney: "Midjourney",
  libtv: "LibTV",
  nanobanana: "NanoBanana",
  "gpt-image": "GPT Image",
  none: "无（跳过）"
};

export const SUPPORTED_KEYFRAME_MODES = ["all", "on_demand", "skip"] as const;
export const SUPPORTED_WORKFLOW_PROFILES = ["standard", "agile"] as const;
export const SUPPORTED_LINT_LEVELS = ["off", "warn", "error"] as const;
export const SUPPORTED_PROMPT_LINT_RULES = [
  "prompt-compass-word",
  "prompt-meta-language",
  "prompt-negative-in-positive",
  "prompt-slot-overload",
  "dialogue-coverage-check",
  "prompt-body-drift",
  "dialect-reminder-check"
] as const;

export const DEFAULT_VIDEO_PLATFORM: Platform = "seedance";
export const DEFAULT_PACK = "official-ai-video";
export const DEFAULT_ASPECT_RATIO = "16:9";
export const DEFAULT_KEYFRAME_MODE: KeyframeMode = "all";
export const DEFAULT_WORKFLOW_PROFILE: WorkflowProfile = "standard";
export const DEFAULT_MAX_SHOT_SECONDS = 15;
export const DEFAULT_LINT_SLOT_LIMIT = 8;

/** 项目配置根格式版本号，写在 project.config.yaml 顶层的 formatVersion。 */
export const PROJECT_FORMAT_VERSION = 1;
export const SUPPORTED_PROJECT_FORMAT_VERSIONS: readonly number[] = [1];

/** 当前软件向后兼容声明所需最低应用版本。 */
export const DEFAULT_MIN_APP_VERSION = "0.1.0";

/** 当前默认应用版本号（当未显式传入桌面端版本或 AVW_APP_VERSION 时使用）。 */
export const CURRENT_APP_VERSION = "0.1.0";

/** 默认项目帧率、画幅、并发与单镜头时长上限。 */
export const DEFAULT_FPS = 24;
export const DEFAULT_LIBTV_CONCURRENCY = 2;
export const MIN_LIBTV_CONCURRENCY = 1;
export const MAX_LIBTV_CONCURRENCY = 6;
export const MAX_SHOT_DURATION_SECONDS = 30;
export const DEFAULT_LIBTV_IMAGE_MODEL = "lib-image-2.6-s";
export const DEFAULT_LIBTV_VIDEO_MODEL = "star-video2.5";

/** Step 2 设定总表与类别目录（D64 单实体一目录）。 */
export const SETTING_OVERVIEW_FILE = "00_设定总表.md";
export const SETTING_OVERVIEW_REL_PATH = "02_世界设定/00_设定总表.md";
export const SETTING_CATEGORY_DIRS = {
  character: "角色",
  scene: "场景",
  prop: "道具",
  style: "风格"
} as const;
export const SETTING_CATEGORY_DIR_NAMES = ["角色", "场景", "道具", "风格"] as const;

/** Step 4/5 发片提示词总单文件名与项目相对路径。 */
export const STEP4_PROMPT_SHEET_FILE = "00_图片发片提示词总单.md";
export const STEP5_PROMPT_SHEET_FILE = "00_视频发片提示词总单.md";
export const STEP4_PROMPT_SHEET_REL_PATH = "04_关键帧生成/00_图片发片提示词总单.md";
export const STEP5_PROMPT_SHEET_REL_PATH = "05_视频生成/00_视频发片提示词总单.md";

/**
 * 内容树（03_分镜与镜头/ 目录）的格式版本号，写在 project.config.yaml 的 content.format_version。
 *
 * 仅支持已明确声明受支持版本号的项目，缺失或超出支持范围时只读拒绝。
 */
export const CONTENT_FORMAT_VERSION = 1;
export const SUPPORTED_CONTENT_FORMAT_VERSIONS: readonly number[] = [1];

/** 内容树根目录名。 */
export const CONTENT_ROOT_DIRECTORY = "03_分镜与镜头";

/** 迁移快照目录名：迁移后的旧文件在此保留为只读快照，不参与当前内容检查与投影。 */
export const MIGRATED_SNAPSHOT_DIRECTORY = "已迁移";

/** 内容树顶层两张总表。 */
export const CONTENT_SHOT_OVERVIEW_FILE = "00_镜头总表.md";
export const CONTENT_STORYBOARD_OVERVIEW_FILE = "01_分镜总表.md";

/** 场／镜头组的总览文件名（各自目录内固定同名）。 */
export const SCENE_OVERVIEW_FILE = "00_场总览.md";
export const SHOT_GROUP_OVERVIEW_FILE = "00_镜头组总览.md";

/** 目录名前缀：场-001 / 镜头组-001 / 镜头-001。 */
export const SCENE_DIRECTORY_PREFIX = "场-";
export const SHOT_GROUP_DIRECTORY_PREFIX = "镜头组-";
export const SHOT_DIRECTORY_PREFIX = "镜头-";

/** 单分镜文件名前缀：分镜-01.md（两位补零）。 */
export const STORYBOARD_FILE_PREFIX = "分镜-";

/** @deprecated D64 起不再生成独立内容树索引文件；暂保留导出供后续桌面端清理。 */
export const CONTENT_INDEX_FILE = "00_内容树索引.md";

/** 单镜头内分镜数量上限（与 Step 3 门槛一致：1—6）。 */
export const MAX_STORYBOARD_SEGMENTS = 6;

/** 单镜头内关键帧数量上限（与 Step 4 门槛一致：不超过 4，也不超过分镜数）。 */
export const MAX_KEYFRAMES_PER_SHOT = 4;

/**
 * 自动区块与人工区块的标记名。
 *
 * 自动区块由工具刷新时整块替换，人工区块永不覆盖；区块以外的正文一律视为人工内容。
 */
export const CONTENT_BLOCK_NAMES = {
  shotOverview: "镜头总表",
  storyboardOverview: "分镜总表",
  sceneGroups: "场镜头组表",
  groupShots: "组镜头表",
  shotSegmentDigest: "分镜速览",
  shotImagePrompts: "图片提示词",
  shotSegments: "镜头段拼装",
  shotPromptBefore: "视频提示词前段",
  shotIntroduction: "整镜介绍",
  shotPromptAfter: "视频提示词后段",
  shotVideoPromptPreview: "完整视频提示词预览",
  customNegatives: "自定义负面约束",
  canvasCard: "画布执行卡",
  manualSummary: "人工摘要"
} as const;

export function effectiveAspectRatio(config: ProjectConfig | null | undefined): string {
  return config?.aspect_ratio?.trim() || DEFAULT_ASPECT_RATIO;
}

export function effectiveKeyframeMode(config: ProjectConfig | null | undefined): KeyframeMode {
  return config?.workflow?.keyframe_mode ?? DEFAULT_KEYFRAME_MODE;
}

export function effectiveWorkflowProfile(config: ProjectConfig | null | undefined): WorkflowProfile {
  return config?.workflow?.profile ?? DEFAULT_WORKFLOW_PROFILE;
}

export function effectiveMaxShotSeconds(config: ProjectConfig | null | undefined): number {
  return config?.platforms?.video?.max_shot_seconds ?? DEFAULT_MAX_SHOT_SECONDS;
}

export function effectiveSingleFileShot(config: ProjectConfig | null | undefined): boolean {
  return config?.workflow?.single_file_shot === true;
}

export function researchStepEnabled(config: ProjectConfig): boolean {
  return config.workflow.research_step?.enabled === true;
}

export function activeWorkflowSteps(config: ProjectConfig): WorkflowStep[] {
  return researchStepEnabled(config) ? [...WORKFLOW_STEPS] : WORKFLOW_STEPS.filter((step) => step.step !== 0);
}

export function activeStepDirs(config: ProjectConfig): string[] {
  return activeWorkflowSteps(config).map((step) => step.directory);
}
