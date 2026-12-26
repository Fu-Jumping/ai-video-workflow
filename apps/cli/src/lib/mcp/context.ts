import path from "node:path";

import {
  CONTENT_ROOT_DIRECTORY,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP6_FILES,
  STEP_DIR_BY_NUMBER,
  activeWorkflowSteps,
  effectiveKeyframeMode
} from "../constants.js";
import {
  collectLockedPromptOverrides,
  readShotOverridesForAssemble,
  type LockedShotOverrideSummary,
  type ShotOverridesForAssemble
} from "../content-assemble.js";
import { buildContentTree, resolveContentMode, type ContentTree } from "../content-tree.js";
import { assertExistingNonSymlinkDirectory } from "../fs-utils.js";
import { readState } from "../libtv/project-binding.js";
import type { LibTvState } from "../libtv/types.js";
import { readWorkflowProjectConfig } from "../project-root.js";
import {
  assembleShotGraph,
  buildContentTreeShotGraph,
  listStepMarkdownFiles,
  parseDispatchSheetSections,
  type ShotGraph
} from "../shot-graph.js";
import type { ContentMode, KeyframeMode, ProjectConfig } from "../types.js";

export interface BuildMcpContextOptions {
  projectRoot: string;
  pack: string;
}

export interface McpStoryboardContext {
  /** 稳定身份：storyboard-01。 */
  id: string;
  /** 展示名（H1 标题冒号后的文字），可改，不影响身份。 */
  title: string;
  /** 项目相对路径（正斜杠）。 */
  sourcePath: string;
  /** 本段的分镜序号，从 1 开始。 */
  number: number;
  /** 本段关键帧身份：keyframe-01。 */
  keyframes: string[];
}

export interface McpShotOverridesSummary {
  skipKeyframes?: boolean;
  deletedKeyframeIds?: string[];
  lockedKeyframeIds?: string[];
  videoPromptLocked?: boolean;
  videoSyncMode?: string;
  hasCustomReferenceOrder?: boolean;
}

export interface McpShotContext {
  id: string;
  /** 内容树模式下所属场身份（如 scene-001）；旧格式项目不出现。 */
  sceneId?: string;
  groupId: string;
  title: string;
  sourcePaths: {
    storyboard: string;
    imagePrompt: string;
    imagePrompts: string[];
    videoPrompt: string;
    executionPlan: string[];
  };
  /** 内容树模式下才有的分镜身份；旧格式项目不出现这个字段。 */
  storyboards?: McpStoryboardContext[];
  /** 当项目 keyframe_mode=skip 且无有效关键帧，或桌面端 skipKeyframes=true 时为 true。 */
  effectiveKeyframeSkipped?: boolean;
  /** 仅当该镜头存在桌面端覆写或手工锁定时输出的轻量状态摘要（不含 manualPrompt 正文）。 */
  overrides?: McpShotOverridesSummary;
}

export interface McpPathSanitizer {
  sanitizeText: (value: string) => string;
  sanitizePath: (value: string) => string;
  sanitizeUnknownDeep: <T>(value: T) => T;
}

export interface McpWorkflowStepContext {
  step: number;
  label: string;
  directory: string;
}

export interface McpLibtvContext {
  available: boolean;
  projectUuid?: string;
  anchors: Array<{
    token: string;
    nodeId?: string;
    reviewDecision?: string;
    finalNodeId?: string;
    refineRounds: number;
  }>;
  keyframes: Array<{
    id: string;
    status?: string;
    nodeId?: string;
    reviewDecision?: string;
    finalNodeId?: string;
    refineRounds: number;
    taskId?: string;
    progressPercent?: number;
    generationError?: string;
    attempts?: number;
  }>;
  videos: Array<{
    id: string;
    status?: string;
    nodeId?: string;
    taskId?: string;
    progressPercent?: number;
    generationError?: string;
    attempts?: number;
  }>;
  summary?: {
    keyframes: { total: number; approved: number; pending: number; failed: number; generating: number };
    videos: { total: number; generated: number; failed: number; generating: number };
  };
}

export interface McpCapabilitiesSummary {
  readOnlyTools: string[];
  writeTools: string[];
  staticResources: string[];
}

export interface McpProjectContext {
  project: {
    pack: string;
    projectRoot: ".";
  };
  /** 脱敏后的 project.config.yaml 配置快照（不含任何本机绝对路径）。 */
  config: ProjectConfig;
  steps: McpWorkflowStepContext[];
  shots: McpShotContext[];
  verificationCommands: string[];
  editBoundaries: Record<string, string>;
  viewLayers: {
    obsidian: {
      defaultVaultPath: "_views/obsidian";
      sourceOfTruth: false;
      refreshCommand: "cranefilm export-obsidian --project <path> --in-project-view";
    };
  };
  libtv: McpLibtvContext;
  /** 开局可发现的 MCP 工具与静态只读资源清单（不含写盘副作用）。 */
  mcpCapabilities: McpCapabilitiesSummary;
  /** 正文读取模式（content-tree 或 legacy）。 */
  contentMode: ContentMode;
  /** 内容树相对路径（03_分镜与镜头）。 */
  contentRoot: string;
}

export const MCP_READONLY_TOOL_NAMES = [
  "analyze_impact",
  "check_project_freshness",
  "get_dreamina_status",
  "get_libtv_status",
  "get_project_summary",
  "get_review_queue_status",
  "get_shot_context",
  "lint_project_prompts",
  "list_media_status",
  "list_open_annotations",
  "list_shots",
  "run_project_verify"
] as const;

export const MCP_WRITE_TOOL_NAMES = ["review_push"] as const;

const step6Dir = STEP_DIR_BY_NUMBER[6];

function titleFromMarkdown(content: string, fallback: string): string {
  const heading = content.replace(/^\uFEFF/u, "").match(/^#\s+(.+)$/m);
  return heading?.[1]?.trim() || fallback;
}

const MCP_LOCAL_PATH_PATTERN =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|file:\/\/|vscode:\/\/|cursor:\/\/|(?<![A-Za-z0-9_./-])\/(?:Users|home|tmp|var|Volumes|opt|etc|private|mnt|srv|usr|root|Applications|Library|System)\/[^\s]+|(?<![\p{L}\p{N}_./-])\/(?:[^/\s]+\/){2,}|(?:^|\s)\\\\)/iu;

const MCP_SEG_TOKEN = "[^\\\\/\\s\"'`<>|:,;，。；：、！？…）】」』》”’]+";
const MCP_FINAL_TOKEN = "[^\\s\\\\/\"'`<>|:,;，。；：、！？…）】」』》”’]+";
const MCP_POSIX_ROOT_NAMES = "Users|home|tmp|var|Volumes|opt|etc|private|mnt|srv|usr|root|Applications|Library|System";

const MCP_LOCAL_PATH_SPAN_PATTERN = new RegExp(
  [
    `(?<=["'])(?:[A-Za-z]:[\\\\/]|\\\\\\\\|file:\\/\\/|vscode:\\/\\/|cursor:\\/\\/|\\/(?:${MCP_POSIX_ROOT_NAMES})\\/|\\/(?:[^/\\r\\n"'<>|]+\\/){2,})[^"'\\r\\n<>|]+`,
    `(?<![A-Za-z])[A-Za-z]:\\\\(?:${MCP_SEG_TOKEN}(?:[ ]+${MCP_SEG_TOKEN})*\\\\)*${MCP_FINAL_TOKEN}`,
    `(?<![A-Za-z])[A-Za-z]:\\/(?:${MCP_SEG_TOKEN}(?:[ ]+${MCP_SEG_TOKEN})*\\/)*${MCP_FINAL_TOKEN}`,
    `(?:file|vscode|cursor):\\/\\/[^\\s"'` + "`" + `<>|：、！？…）】」』》”’]+`,
    `\\\\\\\\(?:${MCP_SEG_TOKEN}(?:[ ]+${MCP_SEG_TOKEN})*\\\\)+${MCP_FINAL_TOKEN}`,
    `(?<![A-Za-z0-9_./\\]-])\\/(?:${MCP_POSIX_ROOT_NAMES})\\/(?:${MCP_SEG_TOKEN}(?:[ ]+${MCP_SEG_TOKEN})*\\/)*${MCP_FINAL_TOKEN}`,
    `(?<![\\p{L}\\p{N}_./\\]-])\\/(?:${MCP_SEG_TOKEN}\\/){2,}[^\\s\\\\/"'` + "`" + `<>|:,;，。；：、！？…）】」』》”’]*`
  ].join("|"),
  "giu"
);

const MCP_EMBEDDED_HTTP_URL_PATTERN = /https?:\/\/[^\s"'`<>|（）【】「」『』《》，。；、！？…]+/giu;

function splitTrailingUrlPunctuation(matched: string): { core: string; trailing: string } {
  let end = matched.length;
  while (end > 0) {
    const ch = matched[end - 1]!;
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
      end -= 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      const open = ch === ")" ? "(" : "[";
      let balance = 0;
      for (let i = 0; i < end; i += 1) {
        if (matched[i] === open) balance += 1;
        else if (matched[i] === ch) balance -= 1;
      }
      if (balance < 0) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return {
    core: matched.slice(0, end),
    trailing: matched.slice(end)
  };
}

function redactEmbeddedUrlsForMcp(value: string): string {
  return value.replace(MCP_EMBEDDED_HTTP_URL_PATTERN, (matched) => {
    const { core, trailing } = splitTrailingUrlPunctuation(matched);
    try {
      const parsed = new URL(core);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}${trailing}`;
      }
      return `<redacted-url>${trailing}`;
    } catch {
      const stripped = core
        .replace(/^(https?:\/\/)[^/\s@]+@/iu, "$1")
        .replace(/[?#].*$/u, "");
      return `${stripped}${trailing}`;
    }
  });
}

function splitTrailingUnbalancedClosers(matched: string): { core: string; trailing: string } {
  let end = matched.length;
  while (end > 0) {
    const ch = matched[end - 1];
    if (ch !== ")" && ch !== "]") {
      break;
    }
    const open = ch === ")" ? "(" : "[";
    let balance = 0;
    for (let i = 0; i < end; i += 1) {
      if (matched[i] === open) balance += 1;
      else if (matched[i] === ch) balance -= 1;
    }
    if (balance >= 0) {
      break;
    }
    end -= 1;
  }
  return {
    core: matched.slice(0, end),
    trailing: matched.slice(end)
  };
}

export function redactLocalPathsForMcp(value: string): string {
  return value.replace(MCP_LOCAL_PATH_SPAN_PATTERN, (matched) => {
    const { trailing } = splitTrailingUnbalancedClosers(matched);
    return `<redacted-local-path>${trailing}`;
  });
}

export function createMcpPathSanitizer(projectRoot: string): McpPathSanitizer {
  const resolvedRoot = path.resolve(projectRoot);
  const normalizeCompare = (target: string): string =>
    process.platform === "win32" ? target.toLowerCase() : target;
  const trimmedRoot = resolvedRoot.replace(/[\\/]+$/u, "");
  const isBareFsRoot = trimmedRoot.length === 0 || /^[A-Za-z]:$/u.test(trimmedRoot);
  const rootVariants = isBareFsRoot
    ? []
    : [...new Set([trimmedRoot, trimmedRoot.replace(/\\/gu, "/")])].sort(
        (left, right) => right.length - left.length
      );
  const rootPatterns = rootVariants.map((variant) => {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const flags = process.platform === "win32" ? "giu" : "gu";
    return new RegExp(`${escaped}(?=$|[\\\\/\\s"'\`<>|:,;，。；：、！？…)）\\]】」』》”’])`, flags);
  });

  const replaceProjectRoot = (text: string): string => {
    let next = text;
    for (const pattern of rootPatterns) {
      next = next.replace(pattern, ".");
    }
    return next;
  };

  const sanitizeText = (value: string): string => redactLocalPathsForMcp(replaceProjectRoot(value));

  const sanitizePath = (value: string): string => {
    if (path.isAbsolute(value) && !value.includes("\n") && !value.includes("\r")) {
      const resolvedValue = path.resolve(value);
      const cmpRoot = normalizeCompare(resolvedRoot);
      const cmpValue = normalizeCompare(resolvedValue);
      if (cmpValue === cmpRoot) {
        return ".";
      }
      const cmpRel = path.relative(cmpRoot, cmpValue);
      if (cmpRel.length > 0 && cmpRel !== ".." && !cmpRel.startsWith(`..${path.sep}`) && !path.isAbsolute(cmpRel)) {
        return sanitizeText(path.relative(resolvedRoot, resolvedValue).replace(/\\/gu, "/"));
      }
    }
    return sanitizeText(value);
  };

  const sanitizeDeep = (value: unknown, ancestors: WeakSet<object>): unknown => {
    if (typeof value === "string") {
      if (path.isAbsolute(value) && !value.includes("\n") && !value.includes("\r")) {
        return sanitizePath(value);
      }
      return sanitizeText(value);
    }
    if (Array.isArray(value)) {
      if (ancestors.has(value)) return [];
      ancestors.add(value);
      try {
        return value.map((item) => sanitizeDeep(item, ancestors));
      } finally {
        ancestors.delete(value);
      }
    }
    if (value !== null && typeof value === "object") {
      if (ancestors.has(value)) return {};
      ancestors.add(value);
      try {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          if (entry !== undefined) {
            out[key] = sanitizeDeep(entry, ancestors);
          }
        }
        return out;
      } finally {
        ancestors.delete(value);
      }
    }
    return value;
  };

  return {
    sanitizeText,
    sanitizePath,
    sanitizeUnknownDeep: <T>(value: T): T => sanitizeDeep(value, new WeakSet<object>()) as T
  };
}

function sanitizeConfigValueForMcp(value: unknown): unknown {
  if (typeof value === "string") {
    if (MCP_LOCAL_PATH_PATTERN.test(value.trim())) {
      return "<redacted-local-path>";
    }
    return redactEmbeddedUrlsForMcp(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValueForMcp(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = sanitizeConfigValueForMcp(entry);
      }
    }
    return out;
  }
  return value;
}

function redactUrlsDeepForMcp<T>(value: T): T {
  if (typeof value === "string") {
    return redactEmbeddedUrlsForMcp(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUrlsDeepForMcp(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = redactUrlsDeepForMcp(entry);
      }
    }
    return out as T;
  }
  return value;
}

async function assertValidProjectShape(projectRoot: string): Promise<ProjectConfig> {
  await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
  return readWorkflowProjectConfig(projectRoot);
}

function normalizeOverrideKeyframeId(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(?:keyframe[-_ ]?|关键帧[-_ ]?)?0*(\d{1,3})$/iu);
  if (match) {
    return `keyframe-${String(Number.parseInt(match[1]!, 10)).padStart(2, "0")}`;
  }
  return trimmed;
}

interface ContentTreeShotMeta {
  sceneId: string;
  storyboards?: McpStoryboardContext[];
  skipKeyframes: boolean;
  deletedKeyframeIds: ReadonlySet<string>;
  overrides?: McpShotOverridesSummary;
}

/**
 * 从已构建的 ContentTree 一次性提取每个镜头的场编号、分镜身份、关键帧过滤结果与轻量覆写摘要。
 */
function buildStoryboardsByShotFromTree(
  tree: ContentTree,
  overrides: ShotOverridesForAssemble | null,
  keyframeMode: KeyframeMode,
  sanitizer: McpPathSanitizer
): Map<string, ContentTreeShotMeta> {
  const lockedSummaryByShot = new Map<string, LockedShotOverrideSummary>(
    collectLockedPromptOverrides(overrides, {
      existingShotIds: new Set(tree.shots.map((shot) => shot.shotId)),
      includeSkipSummary: true
    }).map((entry) => [entry.shotId, entry])
  );

  const byShot = new Map<string, ContentTreeShotMeta>();
  for (const shot of tree.shots) {
    const shotOverride = overrides?.shots?.[shot.shotId];
    const lockedSummary = lockedSummaryByShot.get(shot.shotId);
    const skipKeyframes = shotOverride?.skipKeyframes === true;
    const deletedIds = new Set(
      (shotOverride?.deletedKeyframeIds ?? [])
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        .flatMap((id) => [id.trim(), normalizeOverrideKeyframeId(id)])
    );

    const storyboards: McpStoryboardContext[] | undefined =
      shot.storyboards.length === 0
        ? undefined
        : shot.storyboards.map((storyboard) => ({
            id: storyboard.document.storyboardId,
            title: sanitizer.sanitizeText(storyboard.document.displayName?.trim() || storyboard.document.storyboardId),
            sourcePath: storyboard.relPath,
            number: storyboard.document.storyboardNumber,
            keyframes: skipKeyframes
              ? []
              : storyboard.document.keyframes
                  .filter((keyframe) => {
                    if (deletedIds.has(keyframe.id) || deletedIds.has(normalizeOverrideKeyframeId(keyframe.id))) {
                      return false;
                    }
                    if (keyframeMode === "skip") {
                      const hasPrompt = Boolean(keyframe.prompt?.trim()) || Boolean(keyframe.copyablePrompt?.trim());
                      const kfOverride = Array.isArray(shotOverride?.keyframes)
                        ? shotOverride.keyframes.find(
                            (entry) =>
                              entry &&
                              typeof entry === "object" &&
                              typeof entry.id === "string" &&
                              (entry.id.trim() === keyframe.id ||
                                normalizeOverrideKeyframeId(entry.id) === normalizeOverrideKeyframeId(keyframe.id))
                          )
                        : undefined;
                      const hasOverridePrompt =
                        typeof kfOverride?.manualPrompt === "string" && kfOverride.manualPrompt.trim().length > 0;
                      if (!hasPrompt && !hasOverridePrompt) return false;
                    }
                    return true;
                  })
                  .map((keyframe) => keyframe.id)
          }));

    const deletedKeyframeIds = [...deletedIds].sort().map((id) => sanitizer.sanitizeText(id));
    const lockedKeyframeIds = (lockedSummary?.lockedKeyframeIds ?? []).map((id) => sanitizer.sanitizeText(id));
    const videoPromptLocked = lockedSummary?.videoPromptLocked === true;
    const rawVideoSyncMode =
      typeof shotOverride?.video?.syncMode === "string" ? shotOverride.video.syncMode.trim() : "";
    const videoSyncMode = rawVideoSyncMode.length > 0 ? sanitizer.sanitizeText(rawVideoSyncMode) : undefined;
    const hasCustomVideoRefOrder =
      Array.isArray(shotOverride?.video?.referenceOrder) && shotOverride.video.referenceOrder.length > 0;
    const hasCustomKeyframeRefOrder =
      !skipKeyframes &&
      Array.isArray(shotOverride?.keyframes) &&
      shotOverride.keyframes.some(
        (kf) =>
          kf &&
          typeof kf === "object" &&
          typeof kf.id === "string" &&
          !deletedIds.has(kf.id.trim()) &&
          Array.isArray(kf.referenceOrder) &&
          kf.referenceOrder.length > 0
      );
    const hasCustomReferenceOrder = hasCustomVideoRefOrder || hasCustomKeyframeRefOrder;
    const hasNonAutoVideoSyncMode = Boolean(videoSyncMode && videoSyncMode !== "auto");

    const hasAnyOverride =
      skipKeyframes ||
      deletedKeyframeIds.length > 0 ||
      lockedKeyframeIds.length > 0 ||
      videoPromptLocked ||
      hasNonAutoVideoSyncMode ||
      hasCustomReferenceOrder;

    let overridesSummary: McpShotOverridesSummary | undefined;
    if (hasAnyOverride) {
      overridesSummary = {};
      if (skipKeyframes) overridesSummary.skipKeyframes = true;
      if (deletedKeyframeIds.length > 0) overridesSummary.deletedKeyframeIds = deletedKeyframeIds;
      if (lockedKeyframeIds.length > 0) overridesSummary.lockedKeyframeIds = lockedKeyframeIds;
      if (videoPromptLocked) overridesSummary.videoPromptLocked = true;
      if (videoSyncMode) overridesSummary.videoSyncMode = videoSyncMode;
      if (hasCustomReferenceOrder) overridesSummary.hasCustomReferenceOrder = true;
    }

    byShot.set(shot.shotId, {
      sceneId: shot.sceneId,
      ...(storyboards ? { storyboards } : {}),
      skipKeyframes,
      deletedKeyframeIds: deletedIds,
      ...(overridesSummary ? { overrides: overridesSummary } : {})
    });
  }
  return byShot;
}

function mapLibtvStateForMcp(libtvState: LibTvState | null, sanitizer: McpPathSanitizer): McpLibtvContext {
  const mapped: McpLibtvContext = {
    available: Boolean(libtvState),
    projectUuid: libtvState?.projectUuid,
    anchors: (libtvState?.anchors ?? []).map((anchor) => ({
      token: anchor.token,
      nodeId: anchor.nodeId,
      reviewDecision: anchor.reviewDecision,
      finalNodeId: anchor.finalNodeId,
      refineRounds: anchor.refineRounds?.length ?? 0
    })),
    keyframes: (libtvState?.keyframes ?? []).map((item) => ({
      id: `${item.groupId}/${item.shotId}/${item.keyframeId}`,
      status: item.status,
      nodeId: item.nodeId,
      reviewDecision: item.reviewDecision,
      finalNodeId: item.finalNodeId,
      refineRounds: item.refineRounds?.length ?? 0,
      taskId: item.taskId,
      progressPercent: item.progressPercent,
      generationError: item.generationError,
      attempts: item.attempts
    })),
    videos: (libtvState?.videos ?? []).map((item) => ({
      id: `${item.groupId}/${item.shotId}`,
      status: item.status,
      nodeId: item.nodeId,
      taskId: item.taskId,
      progressPercent: item.progressPercent,
      generationError: item.generationError,
      attempts: item.attempts
    })),
    summary: libtvState
      ? {
          keyframes: {
            total: libtvState.keyframes.length,
            approved: libtvState.keyframes.filter((item) => item.status === "approved" || item.status === "final_approved").length,
            pending: libtvState.keyframes.filter((item) => item.status === "pending-approval" || item.status === "queued").length,
            failed: libtvState.keyframes.filter((item) => item.status === "failed").length,
            generating: libtvState.keyframes.filter((item) => item.status === "generating").length
          },
          videos: {
            total: libtvState.videos.length,
            generated: libtvState.videos.filter((item) => item.status === "generated").length,
            failed: libtvState.videos.filter((item) => item.status === "failed").length,
            generating: libtvState.videos.filter((item) => item.status === "generating").length
          }
        }
      : undefined
  };
  return sanitizer.sanitizeUnknownDeep(redactUrlsDeepForMcp(mapped));
}

/**
 * 轻量读取 LibTV 执行状态（只校验项目目录并读 `.libtv/state.json` + 脱敏，不扫描分镜内容树）。
 */
export async function buildMcpLibtvContext(projectRoot: string): Promise<McpLibtvContext> {
  await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
  const sanitizer = createMcpPathSanitizer(projectRoot);
  const libtvState = await readState(projectRoot);
  return mapLibtvStateForMcp(libtvState, sanitizer);
}

export async function buildMcpContext(options: BuildMcpContextOptions): Promise<McpProjectContext> {
  const config = await assertValidProjectShape(options.projectRoot);
  const sanitizer = createMcpPathSanitizer(options.projectRoot);
  const keyframeMode = effectiveKeyframeMode(config);
  const workflowSteps: McpWorkflowStepContext[] = activeWorkflowSteps(config).map((step) => ({
    step: step.step,
    label: step.label,
    directory: step.directory
  }));

  const contentResolution = await resolveContentMode(options.projectRoot);
  const isContentTree = contentResolution.supported && contentResolution.mode === "content-tree";

  let graph: ShotGraph;
  let tree: ContentTree | null = null;
  let overrides: ShotOverridesForAssemble | null = null;

  if (!contentResolution.supported) {
    graph = buildContentTreeShotGraph(options.projectRoot, { shots: [], groups: [] }, []);
  } else if (contentResolution.mode === "content-tree") {
    if (!contentResolution.contentRootExists) {
      graph = buildContentTreeShotGraph(options.projectRoot, { shots: [], groups: [] }, []);
    } else {
      const [builtTree, dispatch4, dispatch5, loadedOverrides] = await Promise.all([
        buildContentTree(options.projectRoot),
        parseDispatchSheetSections(options.projectRoot, 4),
        parseDispatchSheetSections(options.projectRoot, 5),
        readShotOverridesForAssemble(options.projectRoot)
      ]);
      tree = builtTree;
      overrides = loadedOverrides;
      graph = buildContentTreeShotGraph(options.projectRoot, tree, [...dispatch4, ...dispatch5]);
    }
  } else {
    const stepFiles = await Promise.all(
      ([3, 4, 5] as const).map((step) => listStepMarkdownFiles(options.projectRoot, step))
    );
    graph = assembleShotGraph(stepFiles.flat());
  }

  const shotMetaByShot = tree
    ? buildStoryboardsByShotFromTree(tree, overrides, keyframeMode, sanitizer)
    : new Map<string, ContentTreeShotMeta>();

  const shots: McpShotContext[] = graph.shots
    .filter((shot) => shot.storyboard)
    .map((shot) => {
      const meta = shotMetaByShot.get(shot.id);
      const storyboards = meta?.storyboards;
      const hasActiveKeyframes = storyboards
        ? storyboards.some((sb) => sb.keyframes.length > 0)
        : false;
      const activeKeyframeIds = storyboards
        ? new Set(storyboards.flatMap((sb) => sb.keyframes))
        : undefined;
      const deletedKeyframeIds = meta?.deletedKeyframeIds;
      const filteredShotImagePrompts = isContentTree
        ? shot.imagePrompts.filter((file) => {
            if (deletedKeyframeIds && deletedKeyframeIds.size > 0) {
              if (file.keyframeId && deletedKeyframeIds.has(file.keyframeId)) {
                return false;
              }
              const hashIndex = file.relPath.indexOf("#");
              if (hashIndex !== -1) {
                const anchor = file.relPath.slice(hashIndex + 1);
                for (const deletedId of deletedKeyframeIds) {
                  if (anchor === `${shot.id}-${deletedId}` || anchor === deletedId) {
                    return false;
                  }
                }
              }
            }
            if (keyframeMode === "skip" && activeKeyframeIds && file.keyframeId && !activeKeyframeIds.has(file.keyframeId)) {
              return false;
            }
            return true;
          })
        : shot.imagePrompts;
      const legacyImagePrompts = filteredShotImagePrompts.map((file) => file.relPath);
      const effectiveKeyframeSkipped = isContentTree
        ? meta?.skipKeyframes === true || (keyframeMode === "skip" && !hasActiveKeyframes)
        : keyframeMode === "skip" && legacyImagePrompts.length === 0;
      const imagePrompts =
        isContentTree && effectiveKeyframeSkipped
          ? []
          : legacyImagePrompts.length > 0
            ? legacyImagePrompts
            : isContentTree && hasActiveKeyframes
              ? [STEP4_PROMPT_SHEET_REL_PATH]
              : [];
      const videoPrompt = shot.videoPrompt?.relPath ?? (isContentTree ? STEP5_PROMPT_SHEET_REL_PATH : "");
      const context: McpShotContext = {
        id: shot.id,
        ...(meta?.sceneId ? { sceneId: meta.sceneId } : {}),
        groupId: shot.groupId ?? "ungrouped",
        title: sanitizer.sanitizeText(titleFromMarkdown(shot.storyboard?.content ?? "", shot.id)),
        sourcePaths: {
          storyboard: shot.storyboard?.relPath ?? "",
          imagePrompt: imagePrompts[0] ?? "",
          imagePrompts,
          videoPrompt,
          executionPlan: STEP6_FILES.map((file) => `${step6Dir}/${file}`)
        }
      };
      if (storyboards) {
        context.storyboards = storyboards;
      }
      if (effectiveKeyframeSkipped) {
        context.effectiveKeyframeSkipped = true;
      }
      if (meta?.overrides) {
        context.overrides = meta.overrides;
      }
      return context;
    });

  const libtvState = await readState(options.projectRoot);
  const libtv = mapLibtvStateForMcp(libtvState, sanitizer);

  const sanitizedConfig = sanitizeConfigValueForMcp(config) as ProjectConfig;

  return {
    project: {
      pack: options.pack,
      projectRoot: "."
    },
    config: sanitizedConfig,
    steps: workflowSteps,
    shots,
    verificationCommands: [
      "cranefilm content assemble --project <path>",
      `cranefilm verify --project <path> --ide ${config.ide}`,
      "cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"",
      "cranefilm export-obsidian --project <path> --in-project-view",
      "cranefilm verify-obsidian --project <path> --in-project-view",
      "cranefilm mcp-context --project <path>"
    ],
    editBoundaries: {
      research: "真实资料、来源台账、摘录卡片、主题归纳和创作简报修改写入步骤零前期研究文件。",
      story: `故事、分镜和画面叙事修改写入步骤三分镜脚本正文唯一事实源（${CONTENT_ROOT_DIRECTORY}/ 下的镜头与分镜源文件）；修改后运行 content assemble 刷新汇总表、${STEP4_PROMPT_SHEET_REL_PATH} 与 ${STEP5_PROMPT_SHEET_REL_PATH}。`,
      image: `视觉一致性、关键帧和图片提示词修改写入 ${CONTENT_ROOT_DIRECTORY}/ 下的对应分镜源文件（必要时核对 02_世界设定/<类别>/<对象名>/ 设定与参考图，不要手改只读自动生成的 ${SETTING_OVERVIEW_REL_PATH}），再运行 content assemble 刷新只读总单 ${STEP4_PROMPT_SHEET_REL_PATH}。`,
      motion: `运动、镜头行为和视频提示词修改写入 ${CONTENT_ROOT_DIRECTORY}/ 下的镜头与分镜源文件，再运行 content assemble 刷新只读总单 ${STEP5_PROMPT_SHEET_REL_PATH}。`,
      execution: "执行组织和生产排期修改写入步骤六执行计划文件。",
      review: "完成正式步骤文件修改并跑通 content assemble 与 verify 后，调用 MCP review_push（或 CLI review push，已解决返修工单时附 resolves / --resolves <ANN-xxx>）推送待审批次；收到返修批注时优先调用 MCP list_open_annotations（或读取返修工单资源 review/annotations、CLI review annotations 与 文档/智能体工作区/待返修批注.md）；改稿与推审前后可按需调用只读自查工具 analyze_impact、check_project_freshness、lint_project_prompts、get_review_queue_status、list_media_status、get_dreamina_status 或读取静态只读资源 review/queue、media/status、dreamina/status；凡被正式采纳的外部资料须复制到项目对应目录（图片进 assets/library/references/ 或对称媒体目录，文本/研究资料进 00_前期研究/ 或项目参考目录），严禁在正式 .md 正文中写入本机绝对路径或盘符。",
      generated: `不要把只读自动生成的 ${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、_views/obsidian 下的 Obsidian 投影、IDE 运行镜像、Cherry Studio 的 SOUL/USER/memory 宿主表面或 MCP 资源当作源文件编辑。若存在 .cranefilm/shot-overrides.json（桌面端覆写），其 skipKeyframes、deletedKeyframeIds、手工锁定提示词（syncMode 非 auto）及参考序会在 content assemble 时优先反映至 Step 4/5 只读总单。`
    },
    viewLayers: {
      obsidian: {
        defaultVaultPath: "_views/obsidian",
        sourceOfTruth: false,
        refreshCommand: "cranefilm export-obsidian --project <path> --in-project-view"
      }
    },
    libtv,
    mcpCapabilities: {
      readOnlyTools: [...MCP_READONLY_TOOL_NAMES],
      writeTools: [...MCP_WRITE_TOOL_NAMES],
      staticResources: [
        "cranefilm://project/summary",
        "cranefilm://project/config",
        "cranefilm://libtv/status",
        "cranefilm://review/annotations",
        "cranefilm://review/queue",
        "cranefilm://media/status",
        "cranefilm://dreamina/status",
        `cranefilm://pack/${options.pack}/overview`,
        "cranefilm://workflow/steps",
        "cranefilm://shots/index",
        "cranefilm://handoff/project",
        "cranefilm://verification/commands"
      ]
    },
    contentMode: isContentTree ? "content-tree" : "legacy",
    contentRoot: CONTENT_ROOT_DIRECTORY
  };
}
