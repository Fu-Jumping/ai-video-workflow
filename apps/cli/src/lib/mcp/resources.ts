import {
  effectiveKeyframeMode,
  effectiveSingleFileShot,
  effectiveWorkflowProfile,
  researchStepEnabled
} from "../constants.js";
import type { KeyframeMode, WorkflowProfile } from "../types.js";
import type { McpProjectContext } from "./context.js";

export interface McpStaticResourceDescriptor {
  uri: string;
  name: string;
  mimeType: "application/json" | "text/markdown";
}

export interface McpResourceDefinition extends McpStaticResourceDescriptor {
  text: string;
}

export interface McpLibtvSummary {
  available: boolean;
  projectUuid?: string;
  anchorCount: number;
  keyframes: {
    total: number;
    approved: number;
    pending: number;
    failed: number;
    generating: number;
  };
  videos: {
    total: number;
    generated: number;
    failed: number;
    generating: number;
  };
}

export interface McpProjectSummary {
  project: McpProjectContext["project"];
  contentMode: McpProjectContext["contentMode"];
  contentRoot: McpProjectContext["contentRoot"];
  workflow: {
    profile: WorkflowProfile;
    keyframeMode: KeyframeMode;
    researchStepEnabled: boolean;
    singleFileShot: boolean;
    roughCutEnabled: boolean;
  };
  shotCount: number;
  lockedShotCount: number;
  steps: McpProjectContext["steps"];
  libtvSummary: McpLibtvSummary;
  verificationCommands: McpProjectContext["verificationCommands"];
  editBoundaries: McpProjectContext["editBoundaries"];
  viewLayers: McpProjectContext["viewLayers"];
  mcpCapabilities: McpProjectContext["mcpCapabilities"];
}

function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function listStaticMcpResourceDescriptors(pack: string): McpStaticResourceDescriptor[] {
  return [
    {
      uri: "ai-video-workflow://project/summary",
      name: "项目摘要",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://project/config",
      name: "项目配置",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://libtv/status",
      name: "LibTV 执行状态",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://review/annotations",
      name: "待返修工单",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://review/queue",
      name: "审阅队列与未推送改动",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://media/status",
      name: "媒体与参考库状态",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://dreamina/status",
      name: "即梦画布绑定状态",
      mimeType: "application/json"
    },
    {
      uri: `ai-video-workflow://pack/${pack}/overview`,
      name: "工作流包概览",
      mimeType: "text/markdown"
    },
    {
      uri: "ai-video-workflow://workflow/steps",
      name: "工作流步骤",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://shots/index",
      name: "镜头索引",
      mimeType: "application/json"
    },
    {
      uri: "ai-video-workflow://handoff/project",
      name: "项目智能体交接",
      mimeType: "text/markdown"
    },
    {
      uri: "ai-video-workflow://verification/commands",
      name: "验证命令",
      mimeType: "text/markdown"
    }
  ];
}

export function buildMcpProjectSummary(context: McpProjectContext): McpProjectSummary {
  const lockedShotCount = context.shots.filter(
    (shot) => (shot.overrides?.lockedKeyframeIds?.length ?? 0) > 0 || shot.overrides?.videoPromptLocked === true
  ).length;
  return {
    project: context.project,
    contentMode: context.contentMode,
    contentRoot: context.contentRoot,
    workflow: {
      profile: effectiveWorkflowProfile(context.config),
      keyframeMode: effectiveKeyframeMode(context.config),
      researchStepEnabled: researchStepEnabled(context.config),
      singleFileShot: effectiveSingleFileShot(context.config),
      roughCutEnabled: context.config.workflow?.rough_cut?.enabled === true
    },
    shotCount: context.shots.length,
    lockedShotCount,
    steps: context.steps,
    libtvSummary: {
      available: context.libtv.available,
      ...(context.libtv.projectUuid ? { projectUuid: context.libtv.projectUuid } : {}),
      anchorCount: context.libtv.anchors.length,
      keyframes: context.libtv.summary?.keyframes ?? {
        total: context.libtv.keyframes.length,
        approved: 0,
        pending: 0,
        failed: 0,
        generating: 0
      },
      videos: context.libtv.summary?.videos ?? {
        total: context.libtv.videos.length,
        generated: 0,
        failed: 0,
        generating: 0
      }
    },
    verificationCommands: context.verificationCommands,
    editBoundaries: context.editBoundaries,
    viewLayers: context.viewLayers,
    mcpCapabilities: context.mcpCapabilities
  };
}

function projectHandoffMarkdown(context: McpProjectContext): string {
  const shotLines = context.shots.map((shot) => {
    const keyframePaths = shot.sourcePaths.imagePrompts.length > 0
      ? shot.sourcePaths.imagePrompts
      : shot.sourcePaths.imagePrompt
        ? [shot.sourcePaths.imagePrompt]
        : [];
    const paths = [
      ...new Set(
        [
          shot.sourcePaths.storyboard,
          ...keyframePaths,
          shot.sourcePaths.videoPrompt
        ].filter((item) => item.length > 0)
      )
    ];
    return `- ${shot.id}: ${paths.join(", ")}`;
  });
  return [
    "# AI 视频工作流智能体交接",
    "",
    "使用步骤源文件作为可编辑事实源。",
    "",
    "- 故事、分镜和画面修改：编辑 `03_分镜与镜头/` 下的镜头与分镜源文件（不要手改只读自动生成的 `02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md` 或 `05_视频生成/00_视频发片提示词总单.md`）。",
    "- 视觉提示词、关键帧和一致性修改：编辑 `03_分镜与镜头/` 下的对应分镜关键帧段落（及 `02_世界设定/<类别>/<对象名>/` 设定与参考图），再运行 `content assemble` 刷新只读总单 `04_关键帧生成/00_图片发片提示词总单.md`。",
    "- 运动、时长和镜头行为修改：编辑 `03_分镜与镜头/` 下的镜头与分镜视频提示词段落，再运行 `content assemble` 刷新只读总单 `05_视频生成/00_视频发片提示词总单.md`。",
    "- 执行组织：步骤六执行计划文件。",
    "- `_views/obsidian/` 是生成的 Obsidian 观看层；修改源文件后要刷新它。",
    "- `_views/obsidian/04_个人笔记/` 可以存放用户观察，但不能替代步骤文件。",
    "- 不要把 Obsidian 投影、IDE 运行镜像或 MCP 资源当作源文件编辑。",
    "- 若存在 `.avw/shot-overrides.json`（桌面端覆写），其 `skipKeyframes`、`deletedKeyframeIds`、手工锁定提示词（`syncMode` 非 `auto`）与参考序在 `content assemble` 时优先反映至 Step 4/5 只读总单。",
    "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "- 完成正式步骤文件修改并运行 `content assemble` + `verify` 后，调用 MCP `review_push({ resolves })`（或 `ai-video-workflow review push --resolves <ANN-xxx>`）推送待审批次到 `.avw/review-queue/` 并自动核销已解决工单；收到导演返修意见时优先调用 `list_open_annotations`（或读取返修工单资源 `review/annotations`、CLI `review annotations` 与 `文档/智能体工作区/待返修批注.md`）；改稿与推审前后可按需使用只读自查工具 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 及静态资源 `review/queue`、`media/status`、`dreamina/status`。",
    "",
    "刷新命令：",
    "",
    `- \`${context.viewLayers.obsidian.refreshCommand}\``,
    "",
    "## 镜头",
    "",
    ...shotLines
  ].join("\n");
}

function verificationMarkdown(context: McpProjectContext): string {
  return ["# 验证命令", "", ...context.verificationCommands.map((command) => `- \`${command}\``)].join("\n");
}

function packOverviewMarkdown(context: McpProjectContext): string {
  return [
    "# 官方 AI 视频工作流包",
    "",
    `Pack: \`${context.project.pack}\``,
    "",
    "这个工作流包定义可配置步骤流程、模板、技能和文件合同；研究模式包含步骤零到步骤七，剧本模式包含步骤一到步骤七。",
    "项目步骤文件仍是事实源。MCP 资源只是只读上下文（含只读查询工具 `list_open_annotations`、`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 与静态只读资源 `review/annotations`、`review/queue`、`media/status`、`dreamina/status`）；仅 `review_push`（支持 `resolves` 参数核销返修工单）可将外部改稿摘要推送至 `.avw/review-queue/`。",
    "凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "`_views/obsidian/` 是生成的观看层，不应反向作为源文件。"
  ].join("\n");
}

export function buildStaticMcpResources(context: McpProjectContext): McpResourceDefinition[] {
  const descriptors = listStaticMcpResourceDescriptors(context.project.pack);
  const textByUri: Record<string, string> = {
    "ai-video-workflow://project/summary": asJson(buildMcpProjectSummary(context)),
    "ai-video-workflow://project/config": asJson({
      ...context.project,
      config: context.config
    }),
    "ai-video-workflow://libtv/status": asJson(context.libtv),
    "ai-video-workflow://review/annotations": asJson({
      openCount: 0,
      resolvedCount: 0,
      totalCount: 0,
      hasLegacyNotes: false,
      annotations: []
    }),
    "ai-video-workflow://review/queue": asJson({
      ok: true,
      baselineStatus: "missing",
      pendingCount: 0,
      resolvedTotalCount: 0,
      resolvedHasMore: false,
      archivedCount: 0,
      unpushedFileCount: 0,
      hasUnpushedChanges: false,
      includeChecks: false,
      includeDiffs: false,
      pendingBatches: [],
      resolvedBatches: [],
      unpushedBatch: null
    }),
    "ai-video-workflow://media/status": asJson({
      ok: true,
      records: {
        totalRecords: 0,
        totalCandidates: 0,
        selectedRecords: 0,
        enabledCount: 0,
        byCategory: {
          keyframe: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          video: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          transition: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          setting: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          character: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          scene: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          prop: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 },
          style: { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 }
        },
        items: []
      }
    }),
    "ai-video-workflow://dreamina/status": asJson({
      ok: true,
      exists: false,
      corrupt: false,
      bindingsPath: ".avw/dreamina-bindings.json",
      bound: false,
      canvas: null,
      referenceCount: 0,
      references: [],
      updatedAt: null
    }),
    [`ai-video-workflow://pack/${context.project.pack}/overview`]: packOverviewMarkdown(context),
    "ai-video-workflow://workflow/steps": asJson(context.steps),
    "ai-video-workflow://shots/index": asJson(
      context.shots.map((shot) => ({
        id: shot.id,
        ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
        groupId: shot.groupId,
        title: shot.title,
        sourcePaths: shot.sourcePaths,
        ...(shot.effectiveKeyframeSkipped ? { effectiveKeyframeSkipped: shot.effectiveKeyframeSkipped } : {}),
        ...(shot.overrides ? { overrides: shot.overrides } : {})
      }))
    ),
    "ai-video-workflow://handoff/project": projectHandoffMarkdown(context),
    "ai-video-workflow://verification/commands": verificationMarkdown(context)
  };
  return descriptors.map((descriptor) => ({
    ...descriptor,
    text: textByUri[descriptor.uri] ?? ""
  }));
}

export function buildWorkflowStepMcpResources(context: McpProjectContext): McpResourceDefinition[] {
  const resources: McpResourceDefinition[] = [];
  const usedStepUris = new Set<string>();
  for (const step of context.steps) {
    // 若某项目配置出现同编号多目录，给后续条目追加目录编码以保证每个 MCP 资源 URI 唯一。
    let uri = `ai-video-workflow://workflow/step/${step.step}`;
    if (usedStepUris.has(uri)) {
      uri = `ai-video-workflow://workflow/step/${step.step}/${encodeURIComponent(step.directory)}`;
    }
    usedStepUris.add(uri);
    resources.push({
      uri,
      name: `工作流步骤 ${step.step}: ${step.label}`,
      mimeType: "application/json",
      text: asJson(step)
    });
  }
  return resources;
}

export function buildMcpResources(context: McpProjectContext): McpResourceDefinition[] {
  const resources: McpResourceDefinition[] = [
    ...buildStaticMcpResources(context),
    ...buildWorkflowStepMcpResources(context)
  ];

  for (const shot of context.shots) {
    resources.push({
      uri: `ai-video-workflow://shots/${shot.id}`,
      name: `镜头上下文: ${shot.id}`,
      mimeType: "application/json",
      text: asJson(shot)
    });
  }

  return resources.sort((a, b) => a.uri.localeCompare(b.uri));
}
