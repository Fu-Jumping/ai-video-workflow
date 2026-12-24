export interface McpPromptArgument {
  name: string;
  required: boolean;
  description: string;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: McpPromptArgument[];
  template: string;
}

const boundaryText = [
  "先读取步骤源文件（分镜与提示词正文唯一事实源在 03_分镜与镜头/，实体设定在 02_世界设定/<类别>/<对象名>/）。",
  "需要修改时只编辑步骤源文件，不要直接手改只读自动生成的 02_世界设定/00_设定总表.md、04_关键帧生成/00_图片发片提示词总单.md 或 05_视频生成/00_视频发片提示词总单.md。",
  "将 _views/obsidian 视为生成的观看层。",
  "_views/obsidian/04_个人笔记/ 可以包含用户观察，但不能替代步骤文件。",
  "不要把 _views/obsidian 下的 Obsidian 投影、IDE 运行镜像或 MCP 资源当作源文件编辑。",
  "凡正式采纳的外部资料须复制进项目对应目录，严禁在正式 `.md` 中写本机绝对路径。",
  "若项目存在 .cranefilm/shot-overrides.json（桌面端覆写），其 skipKeyframes、deletedKeyframeIds、手工锁定提示词（syncMode 非 auto）及参考序会在 content assemble 时优先反映到 Step 4/5 只读总单，排查差异时需一并核对。",
  "修改后依次运行内容拼装与验证（content assemble + verify），通过后调用 review_push（或 CLI review push）推送待审批次；收到导演返修要求时优先调用 list_open_annotations（或读取 文档/智能体工作区/待返修批注.md）查看未解决工单，返修完毕推审时通过 review_push({ resolves: [\"ANN-xxx\"] })（或 CLI review push --resolves ANN-xxx）自动核销。"
].join(" ");

export function renderMcpPrompt(prompt: McpPromptDefinition, args: Record<string, unknown> = {}): string {
  const focusValue = typeof args.focus === "string" ? args.focus.trim() : "";
  const templateHasFocus = /\{\{focus\}\}/u.test(prompt.template);
  let rendered = prompt.template.replace(/\{\{(\w+)\}\}/gu, (_match, key: string) => {
    if (key === "focus") {
      return focusValue;
    }
    const raw = args[key];
    return typeof raw === "string" && raw.trim().length > 0 ? raw : `<${key}>`;
  });
  if (!templateHasFocus && focusValue.length > 0) {
    rendered = `${rendered}\n\n本次重点关注：${focusValue}`;
  }
  return rendered;
}

export function buildMcpPrompts(): McpPromptDefinition[] {
  return [
    {
      name: "review_project",
      description: "审阅整个 AI 视频工作流项目，并识别源文件问题。",
      arguments: [{ name: "focus", required: false, description: "可选审阅重点。" }],
      template: `${boundaryText}\n\n审阅项目上下文，总结风险，并把每条建议指向当前项目已启用步骤的源文件。`
    },
    {
      name: "inspect_shot",
      description: "跨分镜、图片提示词、视频提示词和执行上下文检查单个镜头。",
      arguments: [
        { name: "shotId", required: true, description: "镜头 id，例如 shot-001。" },
        { name: "focus", required: false, description: "可选检查重点。" }
      ],
      template: `${boundaryText}\n\n跨步骤三（03_分镜与镜头/）、步骤四与步骤五只读总单（04_关键帧生成/00_图片发片提示词总单.md、05_视频生成/00_视频发片提示词总单.md）和步骤六检查 {{shotId}}。针对每个问题说明应该修改哪个源文件。`
    },
    {
      name: "revise_storyboard",
      description: "为故事或画面修改准备源文件编辑计划。",
      arguments: [
        { name: "shotId", required: true, description: "镜头 id，例如 shot-001。" },
        { name: "focus", required: false, description: "请求的故事或画面修改。" }
      ],
      template: `${boundaryText}\n\n对于 {{shotId}} 的故事、连续性或画面级修改，检查并编辑 03_分镜与镜头/ 下对应的镜头与分镜源文件（步骤三正文唯一事实源），再运行 content assemble 刷新汇总表以及只读总单 04_关键帧生成/00_图片发片提示词总单.md、05_视频生成/00_视频发片提示词总单.md。`
    },
    {
      name: "revise_image_prompt",
      description: "为步骤四视觉提示词修改准备源文件编辑计划。",
      arguments: [
        { name: "shotId", required: true, description: "镜头 id，例如 shot-001。" },
        { name: "focus", required: false, description: "请求的视觉提示词修改。" }
      ],
      template: `${boundaryText}\n\n对于 {{shotId}} 的视觉风格、主体一致性或图片提示词修改，检查并编辑 03_分镜与镜头/ 下对应分镜的关键帧段落（不要直接手改只读总单 04_关键帧生成/00_图片发片提示词总单.md），再运行 content assemble 刷新该只读总单。`
    },
    {
      name: "revise_video_prompt",
      description: "为步骤五运动和镜头修改准备源文件编辑计划。",
      arguments: [
        { name: "shotId", required: true, description: "镜头 id，例如 shot-001。" },
        { name: "focus", required: false, description: "请求的运动或镜头修改。" }
      ],
      template: `${boundaryText}\n\n对于 {{shotId}} 的运动、镜头行为、时长或动画修改，检查并编辑 03_分镜与镜头/ 下对应镜头与分镜的视频提示词段落（不要直接手改只读总单 05_视频生成/00_视频发片提示词总单.md），再运行 content assemble 刷新该只读总单。`
    },
    {
      name: "verify_project",
      description: "在源文件修改后运行或解释验证。",
      arguments: [{ name: "focus", required: false, description: "可选验证重点。" }],
      template: `${boundaryText}\n\n运行或请求 MCP 上下文中的验证命令。按源路径报告问题，不要直接修复生成的适配器表面。`
    }
  ].sort((a, b) => a.name.localeCompare(b.name));
}
