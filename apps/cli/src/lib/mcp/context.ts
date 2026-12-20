import {
  CONTENT_ROOT_DIRECTORY,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP6_FILES,
  STEP_DIR_BY_NUMBER,
  activeWorkflowSteps
} from "../constants.js";
import { readShotOverridesForAssemble, type ShotOverridesForAssemble } from "../content-assemble.js";
import { buildContentTree, resolveContentMode } from "../content-tree.js";
import { readState } from "../libtv/project-binding.js";
import { readWorkflowProjectConfig } from "../project-root.js";
import { buildShotGraph } from "../shot-graph.js";
import type { ContentMode, ProjectConfig } from "../types.js";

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

export interface McpShotContext {
  id: string;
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
      refreshCommand: "ai-video-workflow export-obsidian --project <path> --in-project-view";
    };
  };
  libtv: McpLibtvContext;
  /** 正文读取模式（content-tree 或 legacy）。 */
  contentMode: ContentMode;
  /** 内容树相对路径（03_分镜与镜头）。 */
  contentRoot: string;
}

const step6Dir = STEP_DIR_BY_NUMBER[6];

function titleFromMarkdown(content: string, fallback: string): string {
  const heading = content.replace(/^\uFEFF/u, "").match(/^#\s+(.+)$/m);
  return heading?.[1]?.trim() || fallback;
}

const MCP_LOCAL_PATH_PATTERN =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|file:\/\/|vscode:\/\/|(?<![A-Za-z0-9_./-])\/(?:Users|home|tmp|var|Volumes|opt|etc|private)\/[^\s]+|(?<![A-Za-z0-9_./-])\/(?:[^/\s]+\/){2,}|(?:^|\s)\\\\)/iu;

const MCP_LOCAL_PATH_SPAN_PATTERN =
  /(?:(?<=["'])(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|vscode:\/\/|\/(?:Users|home|tmp|var|Volumes|opt|etc|private)\/|\/(?:[^/\r\n"'<>|]+\/){2,})[^"'\r\n<>|]+|(?<![A-Za-z])[A-Za-z]:\\(?:[^\\/\s"'<>|:,;，。；]+(?:[ ]+(?!and\b|or\b|in\b|at\b|from\b|to\b|with\b|for\b|is\b|was\b)[^\\/\s"'<>|:,;，。；]+){0,3}\\)*[^\s\\/"'<>|:,;，。；]+|(?<![A-Za-z])[A-Za-z]:\/(?:[^\\/\s"'<>|:,;，。；]+\/)*[^\s\\/"'<>|:,;，。；]+|(?:file|vscode):\/\/[^\s"'<>|]+|\\\\(?:[^\\/\s"'<>|:,;，。；]+(?:[ ]+(?!and\b|or\b|in\b|at\b|from\b|to\b|with\b|for\b|is\b|was\b)[^\\/\s"'<>|:,;，。；]+){0,3}\\)+[^\s\\/"'<>|:,;，。；]+|(?<![A-Za-z0-9_./\]-])\/(?:Users|home|tmp|var|Volumes|opt|etc|private)\/(?:[^\\/\s"'<>|:,;，。；]+(?:[ ]+(?!and\b|or\b|in\b|at\b|from\b|to\b|with\b|for\b|is\b|was\b)[^\\/\s"'<>|:,;，。；]+){0,3}\/)*[^\s\\/"'<>|:,;，。；]+|(?<![A-Za-z0-9_./\]-])\/(?:[^\\/\s"'<>|:,;，。；]+\/){2,}[^\s\\/"'<>|:,;，。；]*)/giu;

export function redactLocalPathsForMcp(value: string): string {
  return value.replace(MCP_LOCAL_PATH_SPAN_PATTERN, "<redacted-local-path>");
}

function sanitizeConfigValueForMcp(value: unknown): unknown {
  if (typeof value === "string") {
    return MCP_LOCAL_PATH_PATTERN.test(value.trim()) ? "<redacted-local-path>" : value;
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

async function assertValidProjectShape(projectRoot: string): Promise<ProjectConfig> {
  return readWorkflowProjectConfig(projectRoot);
}

/**
 * 内容树模式下的分镜身份：一个镜头下可能有 1—6 个分镜。
 */
async function readStoryboardsByShot(
  projectRoot: string,
  overrides: ShotOverridesForAssemble | null
): Promise<Map<string, McpStoryboardContext[]>> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree" || !resolution.contentRootExists) {
    return new Map();
  }
  const tree = await buildContentTree(projectRoot);
  const byShot = new Map<string, McpStoryboardContext[]>();
  for (const shot of tree.shots) {
    if (shot.storyboards.length === 0) {
      continue;
    }
    const shotOverride = overrides?.shots?.[shot.shotId];
    const skipKeyframes = shotOverride?.skipKeyframes === true;
    const deletedIds = new Set(shotOverride?.deletedKeyframeIds ?? []);
    byShot.set(
      shot.shotId,
      shot.storyboards.map((storyboard) => ({
        id: storyboard.document.storyboardId,
        title: storyboard.document.displayName?.trim() || storyboard.document.storyboardId,
        sourcePath: storyboard.relPath,
        number: storyboard.document.storyboardNumber,
        keyframes: skipKeyframes
          ? []
          : storyboard.document.keyframes
              .filter((keyframe) => !deletedIds.has(keyframe.id))
              .map((keyframe) => keyframe.id)
      }))
    );
  }
  return byShot;
}

export async function buildMcpContext(options: BuildMcpContextOptions): Promise<McpProjectContext> {
  const config = await assertValidProjectShape(options.projectRoot);
  const workflowSteps: McpWorkflowStepContext[] = activeWorkflowSteps(config).map((step) => ({
    step: step.step,
    label: step.label,
    directory: step.directory
  }));

  const contentResolution = await resolveContentMode(options.projectRoot);
  const isContentTree = contentResolution.supported && contentResolution.mode === "content-tree";
  const graph = await buildShotGraph(options.projectRoot);
  const overrides = isContentTree ? await readShotOverridesForAssemble(options.projectRoot) : null;
  const storyboardsByShot = await readStoryboardsByShot(options.projectRoot, overrides);
  const shots: McpShotContext[] = graph.shots
    .filter((shot) => shot.storyboard)
    .map((shot) => {
      const storyboards = storyboardsByShot.get(shot.id);
      const hasActiveKeyframes = storyboards
        ? storyboards.some((sb) => sb.keyframes.length > 0)
        : false;
      const legacyImagePrompts = shot.imagePrompts.map((file) => file.relPath);
      const imagePrompts = legacyImagePrompts.length > 0
        ? legacyImagePrompts
        : isContentTree && hasActiveKeyframes
          ? [STEP4_PROMPT_SHEET_REL_PATH]
          : [];
      const videoPrompt = shot.videoPrompt?.relPath ?? (isContentTree ? STEP5_PROMPT_SHEET_REL_PATH : "");
      const context: McpShotContext = {
        id: shot.id,
        groupId: shot.groupId ?? "ungrouped",
        title: titleFromMarkdown(shot.storyboard?.content ?? "", shot.id),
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
      return context;
    });

  const libtvState = await readState(options.projectRoot);
  const libtv: McpLibtvContext = {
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
      generationError: item.generationError === undefined ? undefined : redactLocalPathsForMcp(item.generationError),
      attempts: item.attempts
    })),
    videos: (libtvState?.videos ?? []).map((item) => ({
      id: `${item.groupId}/${item.shotId}`,
      status: item.status,
      nodeId: item.nodeId,
      taskId: item.taskId,
      progressPercent: item.progressPercent,
      generationError: item.generationError === undefined ? undefined : redactLocalPathsForMcp(item.generationError),
      attempts: item.attempts
    })),
    summary: libtvState ? {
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
    } : undefined
  };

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
      "ai-video-workflow content assemble --project <path>",
      `ai-video-workflow verify --project <path> --ide ${config.ide}`,
      "ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"",
      "ai-video-workflow export-obsidian --project <path> --in-project-view",
      "ai-video-workflow verify-obsidian --project <path> --in-project-view",
      "ai-video-workflow mcp-context --project <path>"
    ],
    editBoundaries: {
      research: "真实资料、来源台账、摘录卡片、主题归纳和创作简报修改写入步骤零前期研究文件。",
      story: `故事、分镜和画面叙事修改写入步骤三分镜脚本正文唯一事实源（${CONTENT_ROOT_DIRECTORY}/ 下的镜头与分镜源文件）；修改后运行 content assemble 刷新汇总表、${STEP4_PROMPT_SHEET_REL_PATH} 与 ${STEP5_PROMPT_SHEET_REL_PATH}。`,
      image: `视觉一致性、关键帧和图片提示词修改写入 ${CONTENT_ROOT_DIRECTORY}/ 下的对应分镜源文件（必要时核对 02_世界设定/<类别>/<对象名>/ 设定与参考图，不要手改只读自动生成的 ${SETTING_OVERVIEW_REL_PATH}），再运行 content assemble 刷新只读总单 ${STEP4_PROMPT_SHEET_REL_PATH}。`,
      motion: `运动、镜头行为和视频提示词修改写入 ${CONTENT_ROOT_DIRECTORY}/ 下的镜头与分镜源文件，再运行 content assemble 刷新只读总单 ${STEP5_PROMPT_SHEET_REL_PATH}。`,
      execution: "执行组织和生产排期修改写入步骤六执行计划文件。",
      review: "完成正式步骤文件修改并跑通 content assemble 与 verify 后，调用 MCP review_push（或 CLI review push）推送待审批次；收到返修批注时读取 文档/智能体工作区/待返修批注.md。",
      generated: `不要把只读自动生成的 ${SETTING_OVERVIEW_REL_PATH}、${STEP4_PROMPT_SHEET_REL_PATH}、${STEP5_PROMPT_SHEET_REL_PATH}、_views/obsidian 下的 Obsidian 投影、IDE 运行镜像、Cherry Studio 的 SOUL/USER/memory 宿主表面或 MCP 资源当作源文件编辑。若存在 .avw/shot-overrides.json（桌面端覆写），其 skipKeyframes、deletedKeyframeIds、手工锁定提示词（syncMode 非 auto）及参考序会在 content assemble 时优先反映至 Step 4/5 只读总单。`
    },
    viewLayers: {
      obsidian: {
        defaultVaultPath: "_views/obsidian",
        sourceOfTruth: false,
        refreshCommand: "ai-video-workflow export-obsidian --project <path> --in-project-view"
      }
    },
    libtv,
    contentMode: isContentTree ? "content-tree" : "legacy",
    contentRoot: CONTENT_ROOT_DIRECTORY
  };
}
