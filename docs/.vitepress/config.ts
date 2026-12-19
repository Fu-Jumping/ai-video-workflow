import { defineConfig } from "vitepress";

export default defineConfig({
  title: "ai-video-workflow",
  description: "AI video workflow product docs",
  srcExclude: ["context-engineering/**", "local-only/**", "plans/**"],
  themeConfig: {
    nav: [
      { text: "English", link: "/en/" },
      { text: "中文", link: "/zh/" }
    ],
    sidebar: {
      "/en/": [
        { text: "For Users", items: [{ text: "Home", link: "/en/" }, { text: "Beginner Agent Start", link: "/en/quickstart/beginner-agent-init" }, { text: "Quickstart", link: "/en/quickstart/index" }, { text: "Verify and Iterate", link: "/en/quickstart/verify-and-iterate" }] },
        { text: "Workflow", items: [{ text: "Overview", link: "/en/workflow/overview" }, { text: "Step 0", link: "/en/workflow/step-00-research" }, { text: "Step 1", link: "/en/workflow/step-01-concept" }, { text: "Step 2", link: "/en/workflow/step-02-setting" }, { text: "Step 3", link: "/en/workflow/step-03-storyboard" }, { text: "Step 4", link: "/en/workflow/step-04-image-prompts" }, { text: "Step 5", link: "/en/workflow/step-05-video-prompts" }, { text: "Step 6", link: "/en/workflow/step-06-execution-plan" }, { text: "Step 7", link: "/en/workflow/step-07-publish-materials" }, { text: "Impact Analysis", link: "/en/workflow/impact-analysis" }, { text: "Rewrite Handbook", link: "/en/workflow/rewrite-handbook" }, { text: "Supported Deviations", link: "/en/workflow/supported-deviations" }] },
        { text: "IDE Integrations", items: [{ text: "Codex", link: "/en/ide-integrations/codex" }, { text: "Cursor", link: "/en/ide-integrations/cursor" }, { text: "Claude Code", link: "/en/ide-integrations/claude-code" }, { text: "Trae", link: "/en/ide-integrations/trae" }, { text: "Cherry Studio", link: "/en/ide-integrations/cherry-studio" }] },
        { text: "Platforms", items: [{ text: "By Task", link: "/en/generation-platforms/by-task" }] },
        { text: "Creators", items: [{ text: "Create a Pack", link: "/en/creators/create-a-pack" }, { text: "Write Skills", link: "/en/creators/write-skills" }, { text: "Write Rules", link: "/en/creators/write-rules" }, { text: "Write Templates", link: "/en/creators/write-templates" }] },
        { text: "Contributors", items: [{ text: "Repo Architecture", link: "/en/contributors/repo-architecture" }, { text: "Adapter Boundaries", link: "/en/contributors/adapter-boundaries" }, { text: "Agent Adapter Contract", link: "/en/contributors/agent-adapter-contract" }, { text: "Cross-Agent Workspace", link: "/en/contributors/cross-agent-workspace" }, { text: "Obsidian Vault Projection", link: "/en/contributors/obsidian-vault-projection" }, { text: "LibTV Asset Adapter", link: "/en/contributors/libtv-asset-adapter" }, { text: "MCP Adapter", link: "/en/contributors/mcp-adapter" }, { text: "Testing", link: "/en/contributors/testing" }, { text: "Release Process", link: "/en/contributors/release-process" }, { text: "v0.3 Release Notes", link: "/en/contributors/release-notes-v0.3" }, { text: "v0.2 Roadmap", link: "/en/contributors/roadmap-v0.2" }] }
      ],
      "/zh/": [
        { text: "给用户", items: [{ text: "首页", link: "/zh/" }, { text: "新手智能体启动", link: "/zh/quickstart/beginner-agent-init" }, { text: "快速开始", link: "/zh/quickstart/index" }, { text: "校验与迭代", link: "/zh/quickstart/verify-and-iterate" }] },
        { text: "工作流", items: [{ text: "总览", link: "/zh/workflow/overview" }, { text: "Step 0", link: "/zh/workflow/step-00-research" }, { text: "Step 1", link: "/zh/workflow/step-01-concept" }, { text: "Step 2", link: "/zh/workflow/step-02-setting" }, { text: "Step 3", link: "/zh/workflow/step-03-storyboard" }, { text: "Step 4", link: "/zh/workflow/step-04-image-prompts" }, { text: "Step 5", link: "/zh/workflow/step-05-video-prompts" }, { text: "Step 6", link: "/zh/workflow/step-06-execution-plan" }, { text: "Step 7", link: "/zh/workflow/step-07-publish-materials" }, { text: "影响面排查", link: "/zh/workflow/impact-analysis" }, { text: "源层重写手册", link: "/zh/workflow/rewrite-handbook" }, { text: "受支持偏离", link: "/zh/workflow/supported-deviations" }] },
        { text: "IDE 接入", items: [{ text: "Codex", link: "/zh/ide-integrations/codex" }, { text: "Cursor", link: "/zh/ide-integrations/cursor" }, { text: "Claude Code", link: "/zh/ide-integrations/claude-code" }, { text: "Trae", link: "/zh/ide-integrations/trae" }, { text: "Cherry Studio", link: "/zh/ide-integrations/cherry-studio" }] },
        { text: "平台", items: [{ text: "按任务分组", link: "/zh/generation-platforms/by-task" }] },
        { text: "创作者", items: [{ text: "创建 Pack", link: "/zh/creators/create-a-pack" }, { text: "写 Skills", link: "/zh/creators/write-skills" }, { text: "写 Rules", link: "/zh/creators/write-rules" }, { text: "写 Templates", link: "/zh/creators/write-templates" }] },
        { text: "贡献者", items: [{ text: "仓库架构", link: "/zh/contributors/repo-architecture" }, { text: "工作流系统图", link: "/zh/contributors/workflow-system-map" }, { text: "新手启动与初始化体验记录", link: "/zh/contributors/onboarding-initialization-notes" }, { text: "Adapter 边界", link: "/zh/contributors/adapter-boundaries" }, { text: "智能体 Adapter Contract", link: "/zh/contributors/agent-adapter-contract" }, { text: "跨智能体工作目录", link: "/zh/contributors/cross-agent-workspace" }, { text: "Obsidian Vault 投影", link: "/zh/contributors/obsidian-vault-projection" }, { text: "LibTV 素材 Adapter", link: "/zh/contributors/libtv-asset-adapter" }, { text: "MCP Adapter", link: "/zh/contributors/mcp-adapter" }, { text: "测试", link: "/zh/contributors/testing" }, { text: "发布流程", link: "/zh/contributors/release-process" }, { text: "v0.3 发布说明", link: "/zh/contributors/release-notes-v0.3" }, { text: "v0.2 路线图", link: "/zh/contributors/roadmap-v0.2" }] }
      ]
    }
  }
});
