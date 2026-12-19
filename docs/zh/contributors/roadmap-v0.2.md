# v0.2 路线图：主干可演示闭环

> 详细执行计划属于本地工作资料，不随公开候选文档发布；本页说明公开路线图目标。

## 目标

v0.2 的目标是让新人能拉下仓库、初始化项目、查看官方示例、运行校验，并理解后续平台适配的位置。

## 必须完成

- `init` 支持非交互参数。
- 官方示例项目能展示 Step 1 到 Step 6 的最小闭环。
- `verify` 能检查关键文件合同和链接风险。
- `doctor` 能给出可执行的修复建议。
- 文档说明 adapter 边界。
- 快速开始覆盖构建、初始化、校验、诊断和同步。

## 暂不完成

- 不开发 Obsidian 插件。
- 不执行 LibTV 画布自动化。
- 不实现 MCP server。
- 不直接调用生图或生视频平台。
- 不做工作流市场。

## v0.2 之后已完成

v0.3 已经完成 Obsidian vault 投影这个单向 adapter：

- 安全增量导出
- 生成 dashboard、Bases 和 Canvas map
- 单镜头沉浸式审阅页
- 用于源文件修改上下文的智能体交接页面
- 可选 UI 建议
- 通过 `pnpm example:obsidian:ui` 进行真实 vault QA

Obsidian 投影的边界见 [Obsidian Vault 投影](./obsidian-vault-projection.md)。

## 下一阶段方向

v0.3 之后，优先级不是继续增加 Obsidian 表层功能，而是定义平台无关的智能体 adapter contract。

建议顺序：

1. v0.3 发布整理和 release notes。
2. v0.4 智能体 adapter contract，覆盖 Codex、Cursor、Claude Code、Trae、MCP 和未来 adapter。
3. v0.4.1 到 v0.4.5 完成 Codex、Cursor、Claude Code 和 Trae adapter 加固，并加入 runtime 验证。
4. v0.5：MCP 只读上下文 adapter。先提供 resources、prompts 和只读诊断；写入工具和 LibTV 执行继续暂缓。
5. v0.6：跨智能体工作目录一致性。使用 `AGENTS.md` 和 `文档/智能体工作区/` 作为 Codex、Cursor、Claude Code、Trae、Cherry Studio、Obsidian 和 MCP 表面的共享项目入口。
5. ~~等 LibTV 平台和 CLI 足够稳定后，再回到 LibTV 执行投影~~（已于 2026-08-22 完成，见下方 LibTV 完成记录）。

## v0.4 之后已完成

v0.4 定义了平台无关的 adapter contract，并给第一批 IDE adapter 加入具体 runtime mirror 检查：

- Codex runtime mirror contract 和验证。
- Cursor runtime mirror contract 和验证。
- Claude Code runtime mirror contract 和验证。
- Trae runtime mirror contract 和验证。
- `doctor` 能根据缺失 runtime 文件提示对应的 `sync --ide <id>` 命令。

## v0.5 方向

v0.5 应把 MCP 作为只读上下文 adapter 引入：

- 通过 MCP resources 暴露项目和镜头上下文
- 提供项目审阅和镜头修改的智能体交接 prompts
- 只加入项目摘要、镜头查询和验证诊断等只读 tools
- 保持 Step 文件作为事实源
- 避免写入工具、Obsidian 修改、IDE runtime sync、生成平台调用和 LibTV 执行

## v0.6 跨智能体工作目录

v0.6 应让多平台反复访问同一工作目录更安全：

- IDE sync 创建 `AGENTS.md` 和 `文档/智能体工作区/`
- 平台 runtime mirror 回指共享入口
- 把 Cherry Studio 记录为工作目录型 adapter，不写宿主记忆或 persona 文件
- 校验共享文档缺失和 runtime 入口重定义事实源的问题

## LibTV 素材执行 Adapter 已完成

LibTV 素材执行适配层已作为单向 adapter 接入：只负责锚点上传、节点/边引用、图片/视频生成与回传，不承担剧情/分镜设计，也不实现 `script storyboard`。

- `ai-video-workflow libtv ...` 命令组：plan / project / apply / status / verify / node / group / model / upload / download 等。
- 通过官方 LibTV HTTP API 读取画布并写入节点/边/顺序；素材上传回退到本地官方 `libtv` CLI。
- Step 5 `素材上传顺序` 已进入 `libtv verify-order` 校验。
- 边界与命令见 [LibTV 素材 Adapter](./libtv-asset-adapter.md)。

已完成的专项测试覆盖：锚点解析、节点/边/占位符顺序映射、verify-order 合同、apply --only anchors 幂等、node delete 连接清理。

## AVW Desktop `v0.1.0` 与 D63 进展

- 桌面端工作台 `v0.1.0`（`apps/desktop/`）：安装包与 LGPL FFmpeg 运行时构建由 `.github/workflows/build-ffmpeg-lgpl.yml` 生成草稿发行物；验证入口为 `pnpm desktop:test` 与 `pnpm audit:public-release:strict`。
- D63 敏捷直出视频与关键帧灵活性：支持 `workflow.profile`（`standard | agile`）与 `workflow.keyframe_mode`（`all | on_demand | skip`），允许 `skip` 下单镜补帧与 `all` 下单镜跳过/移除，CLI 校验、LibTV 审核放行与 Obsidian 视图已同步对齐。
