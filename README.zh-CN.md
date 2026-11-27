# ai-video-workflow

`ai-video-workflow` 是一个面向 AI 视频创作工作流的开源产品仓库。

它同时包含：

- 官方 workflow pack
- TypeScript CLI
- 双语 VitePress 文档站
- IDE 集成层
- checks 与校验规则

## 当前状态

这个仓库是从旧的内部母包重构出来的第一阶段产品仓库，当前默认官方 pack 是 `official-ai-video`。

版本口径说明：`package.json` 中的包版本（当前 0.1.0）与文档里的 v0.2~v0.7 是两套编号——后者是内部功能批次/计划文档编号，不是对外发布版本，请勿混读。

## 新手启动

如果你只是想开始一个 AI 视频创作项目，不要直接在这个工具仓库里写剧本。推荐做法是：先下载或克隆本仓库，再让智能体代跑 CLI 创建一个单独的创作项目目录。

先把工作位置模型说清楚：本仓库是"车间"，装的是工作流规则、CLI 和文档，只有维护这个工具本身时才在这里干活；你想做的每个视频是一道"菜"——由 CLI `init` 在仓库之外生成一个独立的创作项目目录，初始化之后 Step 0 到 Step 7 的全部创作对话和文件都发生在那个目录里。初始化完成后，把智能体的会话切到创作项目目录重新开始（规则由项目内的 `AGENTS.md` 和运行镜像接管）；`verify`、`sync` 等 CLI 命令通过全局安装的 `ai-video-workflow`（构建后执行 `npm install -g apps/cli`）以 `--project` 指向项目运行。

正式入口见 [新手：让智能体代跑 CLI](docs/zh/quickstart/beginner-agent-init.md)。关于“工具仓库和创作项目的区别”“目标目录已有文件时会发生什么”“重复初始化和 `sync` 的区别”的审计背景，见 [新手启动与初始化体验记录](docs/zh/contributors/onboarding-initialization-notes.md)。

## v0.2 主线

当前建议优先关注主干可演示闭环：非交互初始化、官方示例项目、校验诊断、adapter 边界和快速开始文档。

后续 Obsidian、LibTV、MCP 和更多智能体平台都应作为 adapter 接入，不作为第二套工作流来源。

## Seedance 视频提示词合同

- 新项目默认生视频模型为 Seedance，使用 Seedance 2.0 全能参考模式。
- Step 3/4/5 以 `镜头组-001/` 递归组织；一个镜头对应一次默认 15 秒的视频生成任务，内部最多 4 个分镜。
- Step 4 关键帧不绑定首尾，文件名使用 `镜头-001-关键帧-01.md`。
- Step 5 固定使用五区块与 LibTV 风格四段编排，所有正式提示词明确“无配乐、无字幕”。

## 跨智能体工作目录

`sync --ide codex|cursor|claude-code|trae` 会为每个项目初始化共享智能体工作目录：

- `AGENTS.md` 是跨智能体根入口。
- `文档/智能体工作区/` 记录共享边界、交接、平台矩阵和安全规则。
- 平台 runtime mirror 仍然只是 adapter 表面，不是项目事实源。
- Cherry Studio 作为工作目录型 adapter 进入文档，不生成记忆或 persona 文件。
- 如果项目已有自定义 `AGENTS.md`，`sync` 不会覆盖它；按 `文档/智能体工作区/入口协调.md` 或 `doctor` 输出合并 ai-video-workflow block。

说明见 `docs/zh/contributors/cross-agent-workspace.md` 和 `docs/zh/ide-integrations/cherry-studio.md`。

## v0.2 验证

```powershell
pnpm verify:v0.2
```

该命令会构建 CLI 与文档站、运行测试（测试会自动为官方示例同步 IDE runtime 镜像，clean clone 直接可跑），并验证官方示例项目。

支持的图片/视频生成模型：`openai`、`gpt-image-2`、`veo`、`runway`、`luma`、`minimax`、`seedance`、`midjourney`（清单沿用 `SUPPORTED_PLATFORMS` 历史命名；口径以生成模型为第一选择对象，执行渠道如 LibTV 只负责连接；`gpt-image-2` 通过 LibTV `lib-image-2` 执行；`midjourney` 仅作配置登记，出图仍在 Midjourney 官方平台执行）。

## Obsidian vault 投影

```powershell
pnpm build
pnpm example:obsidian:in-project
```

推荐的生产布局是：AI 智能体仍以项目根目录为工作目录，Obsidian 只打开生成的观看层：

```text
project/_views/obsidian/
```

不要把项目根目录本身作为 Obsidian vault 打开。`project/_views/obsidian/` 内的 `流程/`、`镜头/`、`数据表/`、`画布/`、`00_项目首页.md` 和 `投影清单.json` 都是生成观看表面。`笔记/` 是用户手写笔记区，增量导出会保留它，但它不是 Step 事实源。研究模式下 `00_前期研究/` 到 `06_执行计划/` 文件是唯一创作事实源；已有完整剧本的 script 模式下仍从 `01_概念策划/` 到 `06_执行计划/` 开始。

该命令会把官方示例导出到项目内 Obsidian 观看层，并校验中文首页、数据表、画布、投影清单 hash 和来源路径。外部 vault 旧模式仍可用：`export-obsidian --project <path> --out <vault-path>` 与 `verify-obsidian --project <path> --vault <vault-path>`。

`export-obsidian` 默认使用安全增量导出：再次导出到同一个 vault 时，只更新投影层生成文件，保留用户在 Obsidian 中新增的笔记。`--force` 会在重建前删除输出 vault；如果该 vault 包含 `.git`，命令会拒绝删除。`--dry-run` 会只打印将创建、更新、跳过或保留的文件，不写入磁盘。

使用 `04_智能体交接.md` 和每个镜头页里的智能体交接区块，可以把源文件上下文复制到智能体对话中。智能体应修改源 Step 文件，而不是修改生成的 Obsidian 投影文件。

默认导出不会写入 `.obsidian/`。只有显式使用 `--include-obsidian-ui` 时，才会生成可选的书签和工作区建议，用于预置项目首页、智能体交接、镜头索引、审阅地图和镜头流水线打开路径。已有用户 `.obsidian` 文件不会被覆盖；建议副本会写入 `.obsidian/ai-video-workflow-suggested/`。

如果要对可选打开体验做发版 QA，可以在 `pnpm build` 后运行 `pnpm example:obsidian:ui`。它会用 `--include-obsidian-ui` 导出官方示例并验证生成的 vault，但不会自动启动 Obsidian。

v0.3 Obsidian 发布说明见 `docs/zh/contributors/release-notes-v0.3.md`。

## MCP 只读上下文

```powershell
pnpm build
pnpm example:mcp-context
```

`mcp-context` 会为官方示例打印确定性的 JSON，包含 workflow steps、镜头源文件路径、修改边界和验证命令。它是只读命令，不会写项目文件。

本地 MCP 客户端可以在构建 CLI 后使用 `ai-video-workflow mcp-server --project <project-path>`。该 server 只绑定一个项目，通过 stdio 运行，并暴露只读 resources、prompts 和 tools。不要把 `mcp-server` 放进必须退出的验证脚本；烟测使用 `mcp-context`。

MCP adapter 边界见 `docs/zh/contributors/mcp-adapter.md`。

## LibTV 素材执行

```powershell
pnpm build
node apps/cli/dist/index.js libtv plan --project <project-path>
node apps/cli/dist/index.js libtv apply --project <project-path> --only anchors --dry-run
node apps/cli/dist/index.js libtv verify-order --project <project-path>
node apps/cli/dist/index.js libtv review group-001/shot-001/keyframe-01 --decision refine --feedback "问题点" --project <project-path>
node apps/cli/dist/index.js libtv refine group-001/shot-001/keyframe-01 --instruction "修改指令" --allow-generation --project <project-path>
```

LibTV 素材执行适配层只负责素材上传、引用、生成与回传，不承担剧情/分镜设计，也不实现 `script storyboard`。它会将 Step 2 锚点、Step 4 关键帧和 Step 5 视频映射到 LibTV 画布节点与引用顺序，并支持 `verify-order` 校验 Step 5 上传顺序合同。素材上传当前回退到本地官方 `libtv` CLI，未改用纯 HTTP 上传。

图片执行支持审阅与两阶段精修：`libtv review` 记录 direct/refine/regenerate 审阅决策，`libtv refine` 基于 GPT Image 2（`lib-image-2`）创建精修节点（触发真实生成，必须显式 `--allow-generation`），`libtv approve` 通过后精修版经 `finalNodeId` 并入主链。

详细边界见 [LibTV 素材 Adapter](docs/zh/contributors/libtv-asset-adapter.md)。

## 素材收编与废片清理

```powershell
node apps/cli/dist/index.js media ingest --project <项目路径> --target "镜头-001/关键帧-01" --file <下载的文件.png> --dry-run
node apps/cli/dist/index.js media prune --project <项目路径> --dry-run
node apps/cli/dist/index.js media prune --project <项目路径> --yes
```

`media ingest` 把手动下载的文件按当前短标题与递增轮次归档到对应 `_媒体/`，写素材记录与生成批次；来源记为「导入」，审核仍「未审」、选用仍「否」。`media prune` 先看预览、再显式确认，只删「已审不可用」且未选用的本地文件，删后写「已清理（未本地保留）」而保留元数据。生成的 04/05 执行文件末尾有只读的 `## 媒体预览`，Obsidian 素材总览页顶部有「待我审阅 / 新落盘未审」与「改过了需要重看」快捷队列。

## 影响面排查

```powershell
node apps/cli/dist/index.js impact "荆轲" --project <project-path>
node apps/cli/dist/index.js impact "雨中告别" --project <project-path>
```

`impact` 会在 Step 0-7 的 Markdown 文件中搜索关键词，列出直接命中的文件，并标出同镜头下游链中需要复核的 Step 4/5 文件。它是文本/结构辅助，不等同于完整语义影响分析；语义判据仍需按[影响面排查手册](docs/zh/workflow/impact-analysis.md)人工复核。


## Step 0 前期研究

从零开始的真实题材或现实原型项目默认启用 `00_前期研究/`。它用于整理新闻报道、采访、历史资料、其他视频观察、评论样本和视觉细节依据，并通过 `SRC-xxxx` 来源 ID 交接给 Step 1。

如果已经有完整剧本，可以初始化时使用：

```powershell
ai-video-workflow init --name <project-name> --start-from script
```

> `init` 会在**当前工作目录**下新建项目子目录。执行前先用 `cd` 切到你想放项目的父目录，否则项目会建在仓库根或其他当前所在的位置。

Step 0 采集归档命令：

```powershell
ai-video-workflow research ingest --project <path> --source <url-or-file> --platform auto --with-comments
ai-video-workflow research inbox --project <path>
```

资料库默认只把 `metadata.json`、`source-card.md` 和匿名化 `comment-sample.md` 纳入项目；`raw/`、`media/`、`full-comments/`、`browser-profile/` 和 `cookies/` 会被 `.gitignore` 保护。

## 快速开始

1. 新手优先看 [新手：让智能体代跑 CLI](docs/zh/quickstart/beginner-agent-init.md)。
2. 手动使用时，运行 `pnpm install` 安装依赖。
3. 运行 `pnpm build` 构建 CLI 与文档站。
4. 使用 `node apps/cli/dist/index.js init` 或 [快速开始](docs/zh/quickstart/index.md) 中的脚本化命令生成项目。
5. 想让文档与 `init` 输出中的 `ai-video-workflow` 命令形式全局可用时，构建后执行 `npm install -g apps/cli`；此后可直接运行 `ai-video-workflow <command>`，与 `node apps/cli/dist/index.js <command>` 等价。

## 仓库结构

- `apps/cli`：CLI 实现
- `packs/official-ai-video`：官方 workflow pack
- `docs`：双语文档站
- `scaffolds`：workflow pack 脚手架
- `examples`：可公开的最小示例
