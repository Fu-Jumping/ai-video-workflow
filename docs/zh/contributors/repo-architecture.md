# 仓库架构

`ai-video-workflow` 采用 pnpm workspace 单仓结构，坚持一条清晰边界：**本仓库只维护工作流工具包本身**，用户的真实短片创作项目统一生成在本仓库之外的独立文件夹中。

## 工作区目录总览

| 目录路径 | 核心职责 |
| --- | --- |
| `packs/official-ai-video/` | 官方旗舰工作流母包（`workflow/` 主规范与质量门槛、`checks/` YAML 校验配置、`skills-longform/` + `skills/*/SKILL.md` 双层技能、`templates/` 交付模板、`starters/` 与 `workflow/indexes/` 索引）。 |
| `apps/cli/` | TypeScript CLI 与 MCP 服务，提供完整命令族：`init`、`sync`、`verify`、`doctor`、`impact`、`deviation`、`research`、`ref`（`ingest` / `list`）、`content`（`assemble` / `check`）、`media`（`ingest` / `import-batch` / `mark-generated` / `prune`）与 `media-list`、`backup-media` / `verify-media-backup` / `restore-media-backup` / `check-media-references`、`dreamina`（`status` / `bind` / `unbind` / `lookup-upload` / `record-upload`）、`review`（`baseline-init` / `push` / `annotations`）、`roughcut`（`plan` / `pack` / `draft`）、`export-obsidian` / `verify-obsidian` / `clean-view` / `rebuild-view`、`mcp-context` / `mcp-server`、`libtv` 以及 `new-pack`。 |
| `apps/desktop/` | Electron + React 导演伴侣桌面工作台（`AVW Desktop`），涵盖 Step 1–7 可视化编辑、暗房选片台（`#/generation`）、参考素材库（`#/library`）、集中审核中枢（`#/review`）、11 家外部 AI 一键协作配置（`#/project-config?tab=collab`）、随包免安装 MCP 入口、粗剪时间线与本地 LGPL FFmpeg / 剪映 / OTIO / FCP7XML 导出。 |
| `docs/` | 中英双语 VitePress 文档站（`docs/en/` 与 `docs/zh/` 保持 1:1 文件镜像对等，配合 `docs/public/` 与 `docs/.vitepress/`）。面向仓库内开发 Agent 的 `docs/context-engineering/` 仅保留在仓库中，不编入公开文档站。 |
| `scaffolds/workflow-pack/` | 供 `ai-video-workflow new-pack` 复用的最小工作流包脚手架。 |
| `examples/` | 公开可校验的官方短片示例项目（`examples/官方示例-云上早市/`），由 `pnpm example:verify` 与 Obsidian 审阅脚本持续验证。 |
| `schemas/` | 共享配置与契约 Schema。 |
| `scripts/` | 仓库维护与公开发布合规脚本，包含 `scripts/audit-public-release.mjs`（`pnpm audit:public-release:strict`）。 |

## 继续阅读

- 面向人类读者的全系统全景图：[工作流系统全景图](./workflow-system-map.md)
- 平台与工具适配边界：[Adapter 边界](./adapter-boundaries.md)
- 参与贡献赛道与验证门禁：[多元参与贡献指南](./ways-to-contribute.md) · [测试与质量门禁](./testing.md)
- 面向仓库内部开发 Agent 的任务路由与决策台账，请在仓库内查阅 `docs/context-engineering/00-project-context.md`。
