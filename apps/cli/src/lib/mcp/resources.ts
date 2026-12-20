import type { McpProjectContext } from "./context.js";

export interface McpResourceDefinition {
  uri: string;
  name: string;
  mimeType: "application/json" | "text/markdown";
  text: string;
}

function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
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
    "- 完成正式步骤文件修改并运行 `content assemble` + `verify` 后，调用 MCP `review_push`（或 `ai-video-workflow review push`）推送待审批次到 `.avw/review-queue/`；收到导演返修意见时先读取 `文档/智能体工作区/待返修批注.md`。",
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
    "项目步骤文件仍是事实源。MCP 资源只是只读上下文；仅 `review_push` 工具可将外部改稿摘要推送至 `.avw/review-queue/`。",
    "`_views/obsidian/` 是生成的观看层，不应反向作为源文件。"
  ].join("\n");
}

export function buildStaticMcpResources(context: McpProjectContext): McpResourceDefinition[] {
  return [
    {
      uri: "ai-video-workflow://project/summary",
      name: "项目摘要",
      mimeType: "application/json",
      text: asJson({
        project: context.project,
        shotCount: context.shots.length,
        steps: context.steps,
        viewLayers: context.viewLayers
      })
    },
    {
      uri: "ai-video-workflow://project/config",
      name: "项目配置",
      mimeType: "application/json",
      text: asJson({
        ...context.project,
        config: context.config
      })
    },
    {
      uri: "ai-video-workflow://libtv/status",
      name: "LibTV 执行状态",
      mimeType: "application/json",
      text: asJson(context.libtv)
    },
    {
      uri: `ai-video-workflow://pack/${context.project.pack}/overview`,
      name: "工作流包概览",
      mimeType: "text/markdown",
      text: packOverviewMarkdown(context)
    },
    {
      uri: "ai-video-workflow://workflow/steps",
      name: "工作流步骤",
      mimeType: "application/json",
      text: asJson(context.steps)
    },
    {
      uri: "ai-video-workflow://shots/index",
      name: "镜头索引",
      mimeType: "application/json",
      text: asJson(context.shots.map((shot) => ({ id: shot.id, title: shot.title, sourcePaths: shot.sourcePaths })))
    },
    {
      uri: "ai-video-workflow://handoff/project",
      name: "项目智能体交接",
      mimeType: "text/markdown",
      text: projectHandoffMarkdown(context)
    },
    {
      uri: "ai-video-workflow://verification/commands",
      name: "验证命令",
      mimeType: "text/markdown",
      text: verificationMarkdown(context)
    }
  ];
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
