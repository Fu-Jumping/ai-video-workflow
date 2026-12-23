import { defineConfig } from "vitepress";

const rawBase = process.env.VITEPRESS_BASE ?? "/";
const base = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;

const enSidebar = [
  {
    text: "Getting Started",
    items: [
      { text: "Home", link: "/en/" },
      { text: "Quickstart", link: "/en/quickstart/index" },
      { text: "Beginner Agent Start", link: "/en/quickstart/beginner-agent-init" },
      { text: "Verify, Review & Iterate", link: "/en/quickstart/verify-and-iterate" }
    ]
  },
  {
    text: "Desktop Workbench",
    items: [
      { text: "AVW Desktop Guide", link: "/en/desktop/" }
    ]
  },
  {
    text: "External AI & IDEs",
    items: [
      { text: "External AI Collaboration (11 Clients)", link: "/en/ide-integrations/external-ai-collaboration" },
      { text: "Cursor", link: "/en/ide-integrations/cursor" },
      { text: "Claude Code", link: "/en/ide-integrations/claude-code" },
      { text: "Codex", link: "/en/ide-integrations/codex" },
      { text: "Trae", link: "/en/ide-integrations/trae" },
      { text: "Cherry Studio", link: "/en/ide-integrations/cherry-studio" }
    ]
  },
  {
    text: "Workflow (Steps 0–7)",
    items: [
      { text: "Overview", link: "/en/workflow/overview" },
      { text: "Step 0: Research", link: "/en/workflow/step-00-research" },
      { text: "Step 1: Concept & Script", link: "/en/workflow/step-01-concept" },
      { text: "Step 2: World Settings", link: "/en/workflow/step-02-setting" },
      { text: "Step 3: Storyboard Tree", link: "/en/workflow/step-03-storyboard" },
      { text: "Step 4: Image Prompts", link: "/en/workflow/step-04-image-prompts" },
      { text: "Step 5: Video Prompts", link: "/en/workflow/step-05-video-prompts" },
      { text: "Step 6: Execution & Delivery", link: "/en/workflow/step-06-execution-plan" },
      { text: "Step 7: Publish Materials", link: "/en/workflow/step-07-publish-materials" },
      { text: "Impact Analysis", link: "/en/workflow/impact-analysis" },
      { text: "Rewrite Handbook", link: "/en/workflow/rewrite-handbook" },
      { text: "Supported Deviations", link: "/en/workflow/supported-deviations" }
    ]
  },
  {
    text: "Models & Platforms",
    items: [
      { text: "By Task", link: "/en/generation-platforms/by-task" }
    ]
  },
  {
    text: "Pack Creators",
    items: [
      { text: "Create a Pack", link: "/en/creators/create-a-pack" },
      { text: "Write Rules", link: "/en/creators/write-rules" },
      { text: "Write Skills", link: "/en/creators/write-skills" },
      { text: "Write Templates", link: "/en/creators/write-templates" }
    ]
  },
  {
    text: "Contributors",
    items: [
      { text: "Ways to Contribute", link: "/en/contributors/ways-to-contribute" },
      { text: "Workflow System Map", link: "/en/contributors/workflow-system-map" },
      { text: "Repo Architecture", link: "/en/contributors/repo-architecture" },
      { text: "Onboarding & Init Notes", link: "/en/contributors/onboarding-initialization-notes" },
      { text: "Adapter Boundaries", link: "/en/contributors/adapter-boundaries" },
      { text: "Agent Adapter Contract", link: "/en/contributors/agent-adapter-contract" },
      { text: "Cross-Agent Workspace", link: "/en/contributors/cross-agent-workspace" },
      { text: "Obsidian Vault Projection", link: "/en/contributors/obsidian-vault-projection" },
      { text: "LibTV Asset Adapter", link: "/en/contributors/libtv-asset-adapter" },
      { text: "MCP Adapter", link: "/en/contributors/mcp-adapter" },
      { text: "Testing", link: "/en/contributors/testing" },
      { text: "Release Process", link: "/en/contributors/release-process" },
      { text: "v0.3 Release Notes", link: "/en/contributors/release-notes-v0.3" },
      { text: "Milestones Archive (v0.2+)", link: "/en/contributors/roadmap-v0.2" }
    ]
  }
];

const zhSidebar = [
  {
    text: "快速入门",
    items: [
      { text: "文档首页", link: "/zh/" },
      { text: "快速开始", link: "/zh/quickstart/index" },
      { text: "新手智能体启动", link: "/zh/quickstart/beginner-agent-init" },
      { text: "校验、审核与迭代", link: "/zh/quickstart/verify-and-iterate" }
    ]
  },
  {
    text: "桌面工作台",
    items: [
      { text: "AVW Desktop 桌面端指南", link: "/zh/desktop/" }
    ]
  },
  {
    text: "外部 AI 与编辑器接入",
    items: [
      { text: "外部 AI 协作全景（11 家客户端）", link: "/zh/ide-integrations/external-ai-collaboration" },
      { text: "Cursor", link: "/zh/ide-integrations/cursor" },
      { text: "Claude Code", link: "/zh/ide-integrations/claude-code" },
      { text: "Codex", link: "/zh/ide-integrations/codex" },
      { text: "Trae", link: "/zh/ide-integrations/trae" },
      { text: "Cherry Studio", link: "/zh/ide-integrations/cherry-studio" }
    ]
  },
  {
    text: "制片工作流（0–7 步）",
    items: [
      { text: "工作流总览", link: "/zh/workflow/overview" },
      { text: "Step 0：前期研究", link: "/zh/workflow/step-00-research" },
      { text: "Step 1：概念策划与剧本", link: "/zh/workflow/step-01-concept" },
      { text: "Step 2：世界设定", link: "/zh/workflow/step-02-setting" },
      { text: "Step 3：分镜与镜头树", link: "/zh/workflow/step-03-storyboard" },
      { text: "Step 4：图片提示词", link: "/zh/workflow/step-04-image-prompts" },
      { text: "Step 5：视频提示词", link: "/zh/workflow/step-05-video-prompts" },
      { text: "Step 6：执行计划与交付", link: "/zh/workflow/step-06-execution-plan" },
      { text: "Step 7：发布物料", link: "/zh/workflow/step-07-publish-materials" },
      { text: "影响面排查手册", link: "/zh/workflow/impact-analysis" },
      { text: "源层重写操作手册", link: "/zh/workflow/rewrite-handbook" },
      { text: "受支持偏离", link: "/zh/workflow/supported-deviations" }
    ]
  },
  {
    text: "模型与平台",
    items: [
      { text: "按任务分组", link: "/zh/generation-platforms/by-task" }
    ]
  },
  {
    text: "工作流包创作者",
    items: [
      { text: "创建工作流包", link: "/zh/creators/create-a-pack" },
      { text: "编写 Rules", link: "/zh/creators/write-rules" },
      { text: "编写 Skills", link: "/zh/creators/write-skills" },
      { text: "编写 Templates", link: "/zh/creators/write-templates" }
    ]
  },
  {
    text: "开源贡献者",
    items: [
      { text: "多元参与贡献指南", link: "/zh/contributors/ways-to-contribute" },
      { text: "工作流系统全景图", link: "/zh/contributors/workflow-system-map" },
      { text: "仓库架构", link: "/zh/contributors/repo-architecture" },
      { text: "新手启动与初始化体验记录", link: "/zh/contributors/onboarding-initialization-notes" },
      { text: "Adapter 边界", link: "/zh/contributors/adapter-boundaries" },
      { text: "智能体 Adapter Contract", link: "/zh/contributors/agent-adapter-contract" },
      { text: "跨智能体工作目录", link: "/zh/contributors/cross-agent-workspace" },
      { text: "Obsidian Vault 投影", link: "/zh/contributors/obsidian-vault-projection" },
      { text: "LibTV 素材 Adapter", link: "/zh/contributors/libtv-asset-adapter" },
      { text: "MCP Adapter", link: "/zh/contributors/mcp-adapter" },
      { text: "测试与质量门禁", link: "/zh/contributors/testing" },
      { text: "发布流程", link: "/zh/contributors/release-process" },
      { text: "v0.3 发布说明", link: "/zh/contributors/release-notes-v0.3" },
      { text: "历史里程碑归档（v0.2+）", link: "/zh/contributors/roadmap-v0.2" }
    ]
  }
];

export default defineConfig({
  base,
  title: "AI Video Workflow",
  description:
    "File-first AI film production workflow uniting the Director Desktop Workbench, CLI, zero-install MCP server, and 11 external AI clients.",
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: `${base}logo.svg` }],
    ["meta", { name: "theme-color", content: "#00d0dc" }]
  ],
  srcExclude: ["context-engineering/**", "local-only/**", "plans/**"],
  themeConfig: {
    logo: "/logo.svg",
    siteTitle: "AI Video Workflow",
    search: {
      provider: "local",
      options: {
        locales: {
          zh: {
            translations: {
              button: {
                buttonText: "搜索文档",
                buttonAriaLabel: "搜索文档"
              },
              modal: {
                noResultsText: "无法找到相关结果",
                resetButtonTitle: "清除查询条件",
                footer: {
                  selectText: "选择",
                  navigateText: "切换",
                  closeText: "关闭"
                }
              }
            }
          }
        }
      }
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/Fu-Jumping/ai-video-workflow" }
    ],
    nav: [
      { text: "English", link: "/en/" },
      { text: "简体中文", link: "/zh/" },
      { text: "Desktop", link: "/en/desktop/" },
      { text: "External AI", link: "/en/ide-integrations/external-ai-collaboration" },
      { text: "Workflow", link: "/en/workflow/overview" }
    ]
  },
  locales: {
    en: {
      label: "English",
      lang: "en-US",
      link: "/en/",
      themeConfig: {
        nav: [
          { text: "Desktop", link: "/en/desktop/" },
          { text: "External AI", link: "/en/ide-integrations/external-ai-collaboration" },
          { text: "Workflow", link: "/en/workflow/overview" }
        ],
        sidebar: {
          "/en/": enSidebar
        },
        editLink: {
          pattern: "https://github.com/Fu-Jumping/ai-video-workflow/edit/master/docs/:path",
          text: "Edit this page on GitHub"
        },
        docFooter: {
          prev: "Previous page",
          next: "Next page"
        },
        outline: {
          label: "On this page"
        },
        langMenuLabel: "Change language"
      }
    },
    zh: {
      label: "简体中文",
      lang: "zh-CN",
      link: "/zh/",
      description:
        "文件优先的 AI 影视工作流，贯通导演伴侣桌面工作台、命令行工具、随包免安装 MCP 服务与 11 家外部 AI 客户端。",
      themeConfig: {
        nav: [
          { text: "桌面工作台", link: "/zh/desktop/" },
          { text: "外部 AI 协作", link: "/zh/ide-integrations/external-ai-collaboration" },
          { text: "工作流", link: "/zh/workflow/overview" }
        ],
        sidebar: {
          "/zh/": zhSidebar
        },
        editLink: {
          pattern: "https://github.com/Fu-Jumping/ai-video-workflow/edit/master/docs/:path",
          text: "在 GitHub 上编辑此页"
        },
        docFooter: {
          prev: "上一页",
          next: "下一页"
        },
        outline: {
          label: "本页目录"
        },
        returnToTopLabel: "返回顶部",
        sidebarMenuLabel: "菜单",
        darkModeSwitchLabel: "主题",
        langMenuLabel: "切换语言",
        lightModeSwitchTitle: "切换到浅色模式",
        darkModeSwitchTitle: "切换到深色模式"
      }
    }
  }
});
