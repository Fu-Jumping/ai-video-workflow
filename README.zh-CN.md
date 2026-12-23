<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src=".github/assets/banner-zh.png" alt="AI Video Workflow — 文件优先的 AI 短片制片系统与外部 AI 导演协作工作台" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0e7490?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/Fu-Jumping/ai-video-workflow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fu-Jumping/ai-video-workflow/ci.yml?branch=master&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node-24%2B%20%7C%20pnpm%2010%2B-10b981?style=flat-square" alt="Node 24+ and pnpm 10+" /></a>
  <a href="docs/zh/desktop/index.md"><img src="https://img.shields.io/badge/Desktop-Electron%20%E5%AF%BC%E6%BC%94%E5%B7%A5%E4%BD%9C%E5%8F%B0-00a8b5?style=flat-square" alt="Electron 导演工作台" /></a>
  <a href="docs/zh/workflow/overview.md"><img src="https://img.shields.io/badge/%E5%88%B6%E7%89%87%E6%B5%81%E7%A8%8B-0%E2%80%937%20%E6%AD%A5-3b82f6?style=flat-square" alt="0-7 步制片流程" /></a>
  <a href="docs/zh/index.md"><img src="https://img.shields.io/badge/%E6%96%87%E6%A1%A3-EN%20%7C%20%E4%B8%AD%E6%96%87-475569?style=flat-square" alt="中英双语文档" /></a>
</p>

**AI Video Workflow（AI 影视工作流）** 把零散聊天里的提示词整理成一套可版本化管理的本地制片工程 —— 将 **人类导演桌面工作台**、**CLI 与随包免安装 MCP 服务**、以及 **11 家主流外部 AI 工具** 贯通起来，陪你从灵感构想一路走到粗剪与成片交付。

---

## 为什么做 AI Video Workflow？

用 AI 做多镜头短片时，创作者几乎都会撞上三个痛点：

1. **长对话里设定越写越飘**：聊过十几轮之后，角色服装、机位、道具细节和单镜时长经常前后打架，翻记录找回原设定极其费神。
2. **外部 AI 改稿与导演精修互相覆盖**：让 AI 助手帮改剧本或提示词，一不小心就把自己辛苦调好的镜头覆写掉；改动分散在几十个文件里也难以集中验收。
3. **参考资料与成图素材散落各处**：灵感笔记、参考图、关键帧和视频片段堆在不同文件夹，回头复盘时完全记不得哪张图是用哪个模型、什么提示词生成的。

AI Video Workflow 用 **文件优先（File-First）** 的架构把这三件事一次理顺：

- **本地作品文件夹就是唯一事实源**：剧本、世界设定（单实体一目录 + 稳定编号）、分镜镜头树与发片总单全部保存为清晰可读的 Markdown 与 YAML 文件，换电脑、做备份、交接给任何工具都不受平台绑定。
- **开箱对接 11 家外部 AI 工具，安全协作不越界**：通过开放标准 `.agents/skills/` 与桌面端随包内置的免安装 MCP 服务（13 项工具：12 项只读自查 + 1 项受控推审 `review_push`，12 项静态资源 + 3 套动态模板，6 条协作提示模板），外部 AI 改稿前就能查影响面、查新鲜度、做提示词体检，严防本机路径泄露，绝不未经确认消耗生成额度。
- **像导演一样集中审片，绝不覆盖手工锁定稿**：外部 AI 改完后推送至桌面「集中审核」页，支持字段级红绿对照、单文件局部保留或撤销、签发结构化返修单（`ANN-xxx`），以及 `.avw/shot-overrides.json` 手工锁定提示词保护。
- **一站式收编素材、粗剪排镜与本地交付**：支持把外部参考图、视频和文档一键复制收编进项目并按 SHA-256 自动去重、留存来源平台/模型/提示词元数据；在桌面端完成时间线粗剪并本地直出带中文字幕的 MP4（内置纯 LGPL FFmpeg），或导出剪映原生草稿、OTIO / FCP7XML。

---

## 系统架构全景图

<p align="center">
  <img src="docs/zh/contributors/assets/ai-video-workflow-detailed-process.svg" alt="AI Video Workflow 系统架构全景图" width="100%" />
</p>

> **工作位置边界**：本仓库是工具仓库，负责维护命令行工具、桌面工作台与官方工作流包。你的真实短片创作项目均由工具独立生成在本仓库之外的目录中，彼此干净隔离。

---

## 核心能力一览

| 模块 | 核心体验 | 详细说明 |
| --- | --- | --- |
| **导演伴侣桌面工作台** | 暗房青蓝双主题 Electron 桌面端，提供剧本、世界设定、分镜、暗房选片、参考素材库、集中审核与粗剪时间线全套可视化界面。 | [桌面工作台指南](docs/zh/desktop/index.md) |
| **0–7 步结构化制片流程** | 可选前期研究（第 0 步）→ 概念策划与剧本（第 1 步）→ 世界设定（第 2 步）→ 分镜与镜头树（第 3 步）→ 自动生成图片/视频发片总单（第 4–5 步）→ 执行计划与粗剪（第 6 步）→ 多平台发布物料（第 7 步）。 | [工作流总览](docs/zh/workflow/overview.md) |
| **11 家外部 AI 与 MCP 协作** | 自动同步 `.agents/skills/`（9 套技能）+ 4 份轻量宿主引导，桌面端一键复制 11 家客户端 MCP 配置（免安装 / 全局命令行双模式），内置 13 项工具（12 项只读自查 + 1 项受控推审 `review_push`）、12 项静态资源 + 3 套动态模板与 6 条协作指令模板。 | [外部 AI 协作指南](docs/zh/ide-integrations/external-ai-collaboration.md) |
| **集中审核与手工锁定保护** | 字段级红绿差异、现稿/原稿双视角、逐处局部保留、结构化 `ANN-xxx` 返修核销、跨进程两级写锁、双屏实时文件监听，以及 `.avw/shot-overrides.json` 锁定保护。 | [校验与迭代闭环](docs/zh/quickstart/verify-and-iterate.md) |
| **素材收编与本地成片交付** | `ref ingest` / `media ingest` 自动去重收编与来源留痕、即梦画布与参考图指纹跨端本地共享、只读 Obsidian 审阅视图、内置 LGPL FFmpeg 直出 MP4 与剪映原生草稿导出。 | [执行计划与交付](docs/zh/workflow/step-06-execution-plan.md) |

---

## 支持的 11 家外部 AI 客户端

在桌面端 **「项目配置 → 外部 AI 协作」** 页签即可一键切换并复制全部 11 家客户端的官方格式配置（支持 **随包免安装 MCP** 与 **全局命令行 MCP** 双模式）：

| 客户端 | 规则与技能接入方式 | 一键复制 MCP 配置格式 |
| --- | --- | --- |
| **Cursor** | 原生 `.cursor/` + `AGENTS.md` + `.agents/skills/` | 标准 `mcpServers` JSON |
| **Claude Code** | 原生 `CLAUDE.md` / `.claude/` + `AGENTS.md` + `.agents/skills/` | `.mcp.json` + `claude mcp add` 命令 |
| **Codex** | 原生 `.codex/` + `AGENTS.md` + `.agents/skills/` | `config.toml` + `codex mcp add` 命令 |
| **Trae** | 原生 `.trae/` + `AGENTS.md` + `.agents/skills/` | 标准 `mcpServers` JSON |
| **Antigravity** | 开放标准 `AGENTS.md` + `.agents/skills/` | 标准 `mcpServers` JSON |
| **Windsurf** | `.windsurfrules` 轻量引导 + `AGENTS.md` + `.agents/skills/` | 标准 `mcpServers` JSON |
| **Cline** | `.clinerules` 轻量引导 + `AGENTS.md` + `.agents/skills/` | 标准 `mcpServers` JSON |
| **Gemini CLI** | `GEMINI.md` 轻量引导 + `AGENTS.md` + `.agents/skills/` | `.gemini/settings.json` + `gemini mcp add` |
| **VS Code (Copilot)** | `.github/copilot-instructions.md` + `AGENTS.md` + `.agents/skills/` | `.vscode/mcp.json`（`servers` + `stdio`） |
| **OpenCode** | 开放标准 `AGENTS.md` + `.agents/skills/` | `opencode.json`（`mcp.servers` + `local`） |
| **Cherry Studio** | 共享 `AGENTS.md` + `.agents/skills/`（保留 `SOUL.md`/`USER.md`/`memory/`） | 逐项一键复制 STDIO 表单字段 |

---

## 三种快速上手方式

### 1. 面向创作者 —— 直接用桌面工作台

前往 GitHub Releases 下载 Windows x64 安装包（`AVW-Desktop-0.1.0-x64-Setup.exe`，普通用户免管理员安装，内置纯 LGPL FFmpeg 7.1.1 与中文字体），或从源码本地启动：

```bash
pnpm install
pnpm --filter ./apps/cli build
pnpm desktop:dev
```

打开软件后点击 **「新建项目」**，选好画幅、默认生成模型和主用外部编辑器，再打开 **「项目配置 → 外部 AI 协作」** 一键复制免安装 MCP 配置，即可让外部 AI 协作写稿、你在桌面端集中审片和导出成片。

### 2. 面向外部 AI 与命令行用户 —— 60 秒新建一部作品

环境要求：**Node.js 24+**、**pnpm 10+**。

```bash
git clone https://github.com/Fu-Jumping/ai-video-workflow.git
cd ai-video-workflow
pnpm install
pnpm --filter ./apps/cli build

# 切换到工具仓库之外的目录并初始化你的创作项目
mkdir -p ../my-film-projects && cd ../my-film-projects
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs init \
  --name "雨夜旧书摊" \
  --ide codex \
  --image gpt-image-2 \
  --video seedance \
  --start-from script

# 自动拼装发片总单、运行结构校验并推送至桌面端审阅队列
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs content assemble --project "./雨夜旧书摊"
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs verify --project "./雨夜旧书摊" --ide codex
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs review push --project "./雨夜旧书摊" \
  --title "完成初稿分镜与发片总单" \
  --summary "已完成第 1 至第 5 步正文并验证逐镜对齐"
```

> 想先看一部完整作品长什么样？可以直接浏览仓库内置的官方示例 [`examples/官方示例-云上早市/`](examples/官方示例-云上早市/README.md)，或运行 `pnpm run example:verify`。

### 3. 面向开源贡献者 —— 本地完整验证命令

```bash
pnpm audit:public-release:strict   # 零豁免公开安全、隐私路径、死链与资产登记严查
pnpm docs:check-bilingual          # 中英文档 1:1 对等与零符号链接检查
pnpm verify:v0.2                   # CLI 构建 + 文档站构建 + CLI 全量测试 + 官方示例校验
pnpm desktop:build                 # 构建桌面端主进程、预加载、随包 MCP 与界面
pnpm desktop:test                  # 桌面端全量自动化测试
```

---

## 生成的作品目录结构

```text
<你的作品目录>/
├── project.config.yaml                  # 作品规格、默认模型与工作流模式配置
├── AGENTS.md                            # 面向全部外部 AI 工具的共享入场说明
├── .agents/skills/                      # 9 套开放标准影视工作流技能（自动同步）
├── 00_前期研究/                          # 第 0 步（可选）：外部考据资料库（SRC-xxxx）与简报
├── 01_概念策划/                          # 第 1 步：决策记录、故事内核与按场完整剧本
├── 02_世界设定/                          # 第 2 步：单实体一目录 + 自动生成 00_设定总表.md
├── 03_分镜与镜头/                        # 第 3 步：场 / 镜头组 / 镜头 / 分镜四层源稿树
├── 04_关键帧生成/                        # 第 4 步：自动只读图片发片总单 + 关键帧图片
├── 05_视频生成/                          # 第 5 步：自动只读视频发片总单 + 视频片段
├── 06_执行计划/                          # 第 6 步：执行计划、粗剪顺序表与剪映剪辑清单
├── 07_发布物料/                          # 第 7 步：多平台标题、简介、话题标签与封面文案
├── assets/library/                      # 一键复制收编的参考图片、视频与参考文档
├── 素材记录/ & 工作记录/                 # 素材来源台账、生成批次记录与交接记录
└── _views/obsidian/                     # 可选只读 Obsidian 双向链接审阅视图
```

---

## 文档导航

| 主题 | 简体中文 | English |
| --- | --- | --- |
| 文档首页与快速开始 | [快速开始](docs/zh/quickstart/index.md) · [新手智能体建项](docs/zh/quickstart/beginner-agent-init.md) | [Quickstart](docs/en/quickstart/index.md) · [Beginner Init](docs/en/quickstart/beginner-agent-init.md) |
| 导演伴侣桌面端 | [桌面工作台指南](docs/zh/desktop/index.md) | [AVW Desktop Guide](docs/en/desktop/index.md) |
| 外部 AI 协作与 MCP | [11 家客户端与审核闭环](docs/zh/ide-integrations/external-ai-collaboration.md) · [MCP 适配说明](docs/zh/contributors/mcp-adapter.md) | [11 Clients & Review Loop](docs/en/ide-integrations/external-ai-collaboration.md) · [MCP Adapter](docs/en/contributors/mcp-adapter.md) |
| 0–7 步工作流手册 | [工作流总览](docs/zh/workflow/overview.md) · [改前影响分析](docs/zh/workflow/impact-analysis.md) | [Workflow Overview](docs/en/workflow/overview.md) · [Impact Analysis](docs/en/workflow/impact-analysis.md) |
| 生成模型与渠道选型 | [按任务选择生成模型](docs/zh/generation-platforms/by-task.md) | [By-Task Model Guide](docs/en/generation-platforms/by-task.md) |
| 自定义工作流包 | [创建工作流包](docs/zh/creators/create-a-pack.md) | [Create a Pack](docs/en/creators/create-a-pack.md) |
| 仓库架构与参与贡献 | [系统全景图](docs/zh/contributors/workflow-system-map.md) · [参与贡献方式](docs/zh/contributors/ways-to-contribute.md) | [System Map](docs/en/contributors/workflow-system-map.md) · [Ways to Contribute](docs/en/contributors/ways-to-contribute.md) |

---

## 开源社区、协作规则与安全声明

欢迎提交缺陷反馈、功能建议、自定义工作流包、生成模型适配、双语文档改进与代码 Pull Request：

- **贡献指南**：[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md) | [CONTRIBUTING.md](CONTRIBUTING.md)
- **项目内开源协作 Skill（供在本仓库协作的 AI 编程工具直接调用）**：[`.github/skills/README.md`](.github/skills/README.md)
- **社区行为准则**：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **安全与隐私边界**：[SECURITY.md](SECURITY.md)
- **第三方开源组件与 FFmpeg LGPL 声明**：[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)

## Star History

<a href="https://www.star-history.com/#Fu-Jumping/ai-video-workflow&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date" width="100%" />
 </picture>
</a>

## 开源协议

本项目基于 [MIT License](LICENSE) 开源发布。随桌面包分发的第三方组件（如 LGPL FFmpeg、OpenH264 等）遵循各自原有开源许可，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
