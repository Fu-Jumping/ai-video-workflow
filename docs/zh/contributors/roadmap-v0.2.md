# 历史里程碑归档（v0.2 → 现行架构）

> **归档说明**：本页归档项目从早期 v0.2 主干演示闭环演进至当前 **桌面工作台 + 11 家外部 AI 协作生态** 的全部公开里程碑。**早期列为「暂不完成 / 后续方向 / v0.5 / v0.6」的能力（Obsidian 投影、IDE 适配、MCP 服务、跨智能体工作区、LibTV 素材适配与 AVW Desktop 桌面端）现已全部落地。** 查看当前系统全貌请读 [工作流系统全景图](./workflow-system-map.md) 与 [AVW Desktop 桌面端指南](../desktop/index.md)。

## 里程碑落地总览

| 阶段里程碑 | 核心范围 | 当前状态 |
| --- | --- | --- |
| **v0.2 —— 主干可演示闭环** | 非交互 `init`、官方示例项目、`verify`、`doctor`、Adapter 边界与双语快速开始 | **已落地** |
| **v0.3 —— Obsidian Vault 投影** | 安全增量单向导出、Dashboard / Bases / Canvas、单镜沉浸审阅页、智能体交接页、`--in-project-view`、`clean-view` / `rebuild-view` | **已落地**（见 [v0.3 发布说明](./release-notes-v0.3.md)） |
| **v0.4 —— 智能体 Adapter 契约与 IDE 加固** | 平台无关 Adapter Contract，以及 Codex、Cursor、Claude Code、Trae 运行镜像同步与校验 | **已落地**（见 [智能体 Adapter Contract](./agent-adapter-contract.md)） |
| **v0.5 —— MCP 服务与只读诊断体系** | 项目级 stdio MCP 服务：12 项静态只读资源（+ 3 动态模板）、6 条 Prompt、12 件只读自查工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 等）+ 唯一受控 `review_push` 推审工具，支持启动零扫盘坏配置容错 | **已落地**（见 [MCP Adapter](./mcp-adapter.md)） |
| **v0.6 —— 跨智能体工作区与 11 家客户端生态** | 共享 `AGENTS.md` + `文档/智能体工作区/`、开放标准 `.agents/skills/`（9 套技能）、4 份托管轻量宿主引导（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`）、Cherry Studio 宿主文件保护，以及桌面端 11 家客户端一键 MCP 配置 | **已落地**（见 [外部 AI 协作全景](../ide-integrations/external-ai-collaboration.md)） |
| **LibTV 与即梦（Dreamina）素材桥接** | 单向 `ai-video-workflow libtv ...` 执行适配层（强制 `--allow-generation` 门禁、`libtv verify-order`、两阶段精修）、`media ingest` / `import-batch` / `prune`，以及纯本地离线 `.avw/dreamina-bindings.json` 共享 | **已落地**（见 [LibTV 素材 Adapter](./libtv-asset-adapter.md)） |
| **0–7 步全流程、D63 敏捷直出与 D64 目录契约** | 可选 Step 0 前期研究（`SRC-xxxx`）、Step 2 单实体一目录与 6 类稳定 ID、Step 3 `03_分镜与镜头/` 唯一正文源、自动汇总 Step 4/5 只读发片总单、Step 7 发布物料、`workflow.profile: standard \| agile` 与 `workflow.keyframe_mode: all \| on_demand \| skip` | **已落地**（见 [工作流总览](../workflow/overview.md)） |
| **AVW Desktop（`v0.1.0`）与集中审核闭环** | Electron + React 暗房导演工作台、Windows x64 免提权 NSIS 安装包（内置纯 LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK）、`#/review` 字段级局部保留与 `ANN-xxx` 返修单、`.avw/shot-overrides.json` 手工锁定保护、参考素材库（`#/library`）、暗房选片台（`#/generation`）与离线 MP4 / 剪映 / OTIO / FCP7XML 交付 | **已落地**（见 [AVW Desktop 桌面端指南](../desktop/index.md)） |

## 早期 v0.2 起步基线记录

项目在 v0.2 起步阶段刻意先克制外围功能，只集中验证「文件优先」的核心地基：

- 确定性的非交互 `init` 项目生成能力
- 可运行的官方短片示例，验证最小端到端结构闭环
- `verify` 自动检查文件合同与链接安全
- `doctor` 把报错翻译为可执行的下一步修复动作
- 清晰的 Adapter 边界，避免任何后续工具制造第二套事实源

正是因为守住了这条早期边界，Obsidian 投影、11 家外部 AI 客户端、MCP 只读自查、LibTV/即梦桥接与 AVW Desktop 桌面工作台才得以干净地叠加在同一套本地 Markdown 作品目录之上。

## 下一步参与方向

想参与更多自定义工作流包、新生成模型适配、macOS/Linux 桌面端构建或社区公开示例短片？欢迎阅读 [多元参与贡献指南](./ways-to-contribute.md)。
