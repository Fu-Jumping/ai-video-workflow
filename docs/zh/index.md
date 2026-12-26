# CraneFilm

**CraneFilm（AI 影视工作流）** 把零散聊天里的提示词沉淀为一套可验证、可版本化管理的本地制片工程 —— 将 **CraneFilm 导演伴侣桌面工作台**、**确定性 CLI 与随包免安装 MCP 服务**、以及 **11 家外部 AI 客户端** 贯通起来，陪你从灵感构想一路走到粗剪与成片交付。

> **工作位置边界**：`cranefilm` 仓库本身只用于维护工具与工作流包（`apps/cli`、`apps/desktop`、`packs/official-ai-video`）。你的真实短片创作项目由工具独立生成在仓库之外的目录中，彼此干净隔离。

## 选择你的上手路径

| 你的角色 | 推荐第一站 | 你将获得 |
| --- | --- | --- |
| **短片创作者 / 导演** | [CraneFilm 桌面端指南](./desktop/index.md) | 6 语言暗房青蓝可视化工作台：剧本、世界设定、分镜、暗房选片、参考素材库、集中审核，以及三轨音频本地 MP4 / 剪映粗剪交付。 |
| **外部 AI 协作用户（Cursor / Claude / Codex 等）** | [外部 AI 协作全景（11 家客户端）](./ide-integrations/external-ai-collaboration.md) | 桌面端一键复制随包免安装或全局 CLI MCP 配置、`.agents/skills/`（9 套技能）、13 项工具（12 项只读自查 + 1 项受控推审 `review_push`）、12 项静态资源 + 3 套动态模板、6 条提示模板与 `#/review` 集中审核交接。 |
| **零代码新手** | [新手：让智能体代跑 CLI](./quickstart/beginner-agent-init.md) | 复制一段引导词，让 AI 助手代你检查工具仓库、运行 `init` 建项，并先完成 Step 1 决策访谈。 |
| **命令行与脚本化用户** | [快速开始](./quickstart/index.md) | 完整 CLI 命令速查：`init`、`sync`、`content assemble`、`verify`、`review push`、`ref ingest`、`media ingest`、`roughcut` 与 Obsidian 审阅视图。 |

## 核心能力一览

- **官方旗舰工作流包（`official-ai-video`）**：0–7 步结构化制片流程（默认含 Step 0 前期研究，已有剧本可用 `--start-from script`），支持敏捷直出视频与单镜关键帧灵活切换（`workflow.profile: standard | agile`、`workflow.keyframe_mode: all | on_demand | skip`）与 D64 统一目录契约。
- **导演伴侣桌面工作台（`CraneFilm v0.1.0`）**：暗房四区 6 语言 Electron 桌面端（简体中文 / 繁體中文 / English / 日本語 / Français / Español），提供 Windows x64 免管理员安装包（内置纯 LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK）、字段级集中审核、`ANN-xxx` 结构化返修单、`.cranefilm/shot-overrides.json` 手工锁定保护与离线三轨音频（配音 / 配乐 / 音效）粗剪交付。
- **模型优先、渠道解耦**：生成效果由具体生图/生视频模型决定，LibTV、即梦或网页手动出图 + `media ingest` 等执行渠道只负责连接，绝不锁死你的本地创作事实源。

## 文档导航

### 快速入门与桌面端

- [快速开始](./quickstart/index.md)
- [新手：让智能体代跑 CLI](./quickstart/beginner-agent-init.md)
- [校验、审核与迭代](./quickstart/verify-and-iterate.md)
- [CraneFilm 桌面端指南](./desktop/index.md)

### 外部 AI、制片流程与模型

- [外部 AI 协作全景（11 家客户端）](./ide-integrations/external-ai-collaboration.md)
- [工作流总览（0–7 步）](./workflow/overview.md)
- [影响面排查手册](./workflow/impact-analysis.md)
- [源层重写操作手册](./workflow/rewrite-handbook.md)
- [受支持偏离（`deviations.yaml`）](./workflow/supported-deviations.md)
- [按任务选择生成模型](./generation-platforms/by-task.md)

### 自定义工作流包与开源贡献

- [创建工作流包](./creators/create-a-pack.md) · [编写 Rules](./creators/write-rules.md) · [编写 Skills](./creators/write-skills.md) · [编写 Templates](./creators/write-templates.md)
- [多元参与贡献指南](./contributors/ways-to-contribute.md)
- [工作流系统全景图](./contributors/workflow-system-map.md)
- [仓库架构](./contributors/repo-architecture.md)
- [新手启动与初始化体验记录](./contributors/onboarding-initialization-notes.md)
- [Adapter 边界](./contributors/adapter-boundaries.md) · [智能体 Adapter Contract](./contributors/agent-adapter-contract.md) · [跨智能体工作目录](./contributors/cross-agent-workspace.md)
- [MCP Adapter](./contributors/mcp-adapter.md) · [Obsidian Vault 投影](./contributors/obsidian-vault-projection.md) · [LibTV 素材 Adapter](./contributors/libtv-asset-adapter.md)
- [测试与质量门禁](./contributors/testing.md) · [发布流程](./contributors/release-process.md) · [历史里程碑归档（v0.2+）](./contributors/roadmap-v0.2.md)
