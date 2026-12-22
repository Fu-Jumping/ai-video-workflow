# ai-video-workflow

`ai-video-workflow` 是一个面向 AI 视频创作工作流的开源产品仓库。

它同时包含：

- 官方 workflow pack（`packs/official-ai-video`）
- TypeScript CLI（`apps/cli`）
- Electron + React 桌面端导演工作台（`apps/desktop`）
- 双语 VitePress 文档站（`docs`）
- IDE 集成层（`codex`、`cursor`、`claude-code`、`trae` 原生运行镜像、自动同步的开放标准 `.agents/skills/` 与 4 份轻量宿主引导指针 `GEMINI.md`/`.windsurfrules`/`.clinerules`/`.github/copilot-instructions.md`、Cherry Studio 工作目录适配，以及桌面端 11 家一键 MCP 配置）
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

- 新项目默认生视频模型为 Seedance，使用 Seedance 2.0 全能参考模式（可通过 `platforms.video.model` 配置为 `Seedance 2.5`，或将平台配置为 `dreamina` 经 `dreamina-canvas` 对接 Seedance 2.5 全能参考 `m2v` 与首尾帧 `first_last_frame`）。
- D64 统一目录契约（`content.format_version: 1`）：Step 2 采用 `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md` 单实体一目录（加顶层自动只读 `00_设定总表.md`）；Step 3 以 `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` 作为唯一正文事实源（自动维护 `完整视频提示词预览`）；Step 4/5 仅在顶层自动生成只读发片总单 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`（无逐镜 `.md`），参考图、关键帧与视频直接放主对象或对称三级镜头目录（不再包裹 `_媒体/`）。一个镜头对应一次默认 15 秒的视频生成任务（由 `platforms.video.max_shot_seconds` 控制平台软上限，受整镜 30 秒创作硬上限约束），内部最多 6 个连续编号的分镜。
- Step 4 关键帧不绑定首尾，文件名使用 `镜头-001-关键帧-01.md`（在单分镜文件中使用四级标题 `#### 关键帧 NN` 且整镜连续编号）。
- Step 5 固定按 `元信息` → `可复制提示词` → `负面约束` → `平台执行设置` → `参考素材映射` 五区块顺序排版（外加自动维护的 `画布执行卡` / `媒体预览`）与四段编排，所有正式提示词明确“无配乐、无字幕”。

## 桌面端工作台与外部智能体推审闭环

- `apps/desktop` 提供面向导演的本地可视化工作台，覆盖 Step 1–7 编辑、素材选片（含暗房与素材库 `style` 分类、来源元数据留痕徽章与跨端参考文档导入）、粗剪排镜、成片交付、集中审核（`#/review`），以及「项目配置 → 外部 AI 协作」（`#/project-config?tab=collab`）11 家外部 AI 客户端一键 MCP 配置（5 枚高频快捷芯片 + 同行 6 家「更多客户端」下拉）。
- 外部 AI 智能体修改正式步骤文件（含 `02_世界设定/` 单实体目录与 `03_分镜与镜头/`）后，先运行 `content assemble` 与 `verify`（改稿前后可调用只读 MCP 工具 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 自查），再执行 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（如解决了返修工单可附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push`）将变更差异与体检结果写入 `.avw/review-queue/`。
- 导演在桌面端 `#/review` 查看字段级红绿差异与右栏双视角（改后现稿 / 改前原稿）后，可整份或按字段局部「保留」（推进 `.avw/review-baseline/`）、「撤销」或「提修改」（落盘结构化工单 `.avw/review-annotations.json` 并受管投影到 `文档/智能体工作区/待返修批注.md`，外部智能体可通过 `review annotations` 或 MCP `list_open_annotations` / `ai-video-workflow://review/annotations` 读取并携带 `--resolves` 返修核销）。

### Windows 桌面版下载与安装（v0.1.0）

- 下载入口：[GitHub Releases](https://github.com/Fu-Jumping/ai-video-workflow/releases)（下载 `AVW-Desktop-0.1.0-x64-Setup.exe` 与校验文件 `SHA256SUMS.txt`；随发布同步附带匹配源码包 `ffmpeg-7.1.1.tar.xz` 与许可证说明）。
- 免管理员安装：仅安装到当前用户目录，卸载或升级均不会修改个人配置、本地加密密钥与创作者项目目录（三层目录隔离）。
- 开箱本地导出：内置精简纯 LGPL FFmpeg 7.1.1 与中文字幕字体 `NotoSansCJKsc-Regular.otf`，无需额外安装即可在粗剪交付页直出带中文字幕的 MP4 成片。
- 敏捷直出视频：支持新建或进行中项目按需跳过画面参考图直接进入视频生成，也可逐镜自由切换是否先画参考图。
- 首次启动提示：当前版本暂未配置代码签名证书，如 Windows SmartScreen 弹出提示，核对下载来源与 `SHA256SUMS.txt` 校验值无误后点击「更多信息 → 仍要运行」。

## 跨智能体工作目录

`sync --ide codex|cursor|claude-code|trae` 会为每个项目初始化共享智能体工作目录：

- `AGENTS.md` 是跨智能体根入口。
- `文档/智能体工作区/` 默认包含 2 份核心共享文档（`入口说明.md` 与 `边界与交接.md`，导演发起返修时另生成 `待返修批注.md`；既有 6 文件旧布局继续兼容）。
- `sync` 会同时自动同步通用开放标准技能目录 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的用户自定义文件绝不覆盖），它们均不作为项目事实源。
- 平台 runtime mirror 仍然只是 adapter 表面，不是项目事实源。
- Cherry Studio 作为工作目录型 adapter 进入文档，不生成记忆或 persona 文件。
- 如果项目已有自定义 `AGENTS.md`，`sync` 不会覆盖它；按 `文档/智能体工作区/边界与交接.md` 或 `doctor` 输出合并 ai-video-workflow block。

说明见 [跨智能体工作目录](docs/zh/contributors/cross-agent-workspace.md) 和 [Cherry Studio](docs/zh/ide-integrations/cherry-studio.md)。

## v0.2 验证

```powershell
pnpm verify:v0.2
```

该命令会构建 CLI 与文档站、运行测试（测试会自动为官方示例同步 IDE runtime 镜像，clean clone 直接可跑），并验证官方示例项目。

支持的图片/视频生成模型与渠道（`SUPPORTED_PLATFORMS`，沿用历史命名）：`openai`、`gpt-image-2`、`dreamina`、`veo`、`runway`、`luma`、`minimax`、`seedance`、`midjourney`、`libtv`、`nanobanana`、`gpt-image`、`none`。口径以生成模型为第一选择对象，执行渠道（如 LibTV、即梦 `dreamina-canvas`）只负责连接；`gpt-image-2` 通过 LibTV `lib-image-2` 执行，`dreamina` 通过 `dreamina-canvas` 对接（须先走只读报价确认并经 `media ingest` 入库），`midjourney` 仅作配置登记（出图仍在 Midjourney 官方平台执行）。

## Obsidian vault 投影

```powershell
pnpm build
pnpm example:obsidian:in-project
```

推荐的生产布局是：AI 智能体仍以项目根目录为工作目录，Obsidian 只打开生成的观看层：

```text
project/_views/obsidian/
```

不要把项目根目录本身作为 Obsidian vault 打开。`project/_views/obsidian/` 内的 `00_开始审阅/`、`01_阶段审核/`、`02_按镜头联查/`、`03_审阅工具/`、`05_素材审阅/` 和 `投影清单.json` 都是生成观看表面。`04_个人笔记/` 是用户手写笔记区，增量导出会保留它，但它不是 Step 事实源。研究模式下 `00_前期研究/` 到 `07_发布物料/`（其中 `03_分镜与镜头/` 是 Step 3–5 唯一正文事实源）是创作事实源；已有完整剧本的 script 模式下从 `01_概念策划/` 到 `07_发布物料/` 开始。

该命令会把官方示例导出到项目内 Obsidian 观看层，并校验中文首页、数据表、画布、投影清单 hash 和来源路径。外部 vault 旧模式仍可用：`export-obsidian --project <path> --out <vault-path>` 与 `verify-obsidian --project <path> --vault <vault-path>`。

`export-obsidian` 默认使用安全增量导出：再次导出到同一个 vault 时，只更新投影层生成文件，保留用户在 Obsidian 中新增的笔记。`--force` 会在重建前删除输出 vault；如果该 vault 包含 `.git`，命令会拒绝删除。`--dry-run` 会只打印将创建、更新、跳过或保留的文件，不写入磁盘。

使用 `03_审阅工具/01_智能体交接.md` 和每个镜头页（`02_按镜头联查/单镜头/<shotId>.md`）里的智能体交接区块，可以把源文件上下文复制到智能体对话中。智能体应修改源 Step 文件（含 `02_世界设定/` 单实体目录与 `03_分镜与镜头/`），而不是修改生成的 Obsidian 投影文件。

默认导出不会写入 `.obsidian/`。只有显式使用 `--include-obsidian-ui` 时，才会生成可选的书签和工作区建议，用于预置 `00_开始审阅/00_项目首页.md`、`01_阶段审核/00_阶段总览.md`、`02_按镜头联查/`、`03_审阅工具/01_智能体交接.md` 及 `03_审阅工具/全局画布/` 打开路径。已有用户 `.obsidian` 文件不会被覆盖；建议副本会写入 `.obsidian/ai-video-workflow-suggested/`。

如果要对可选打开体验做发版 QA，可以在 `pnpm build` 后运行 `pnpm example:obsidian:ui`。它会用 `--include-obsidian-ui` 导出官方示例并验证生成的 vault，但不会自动启动 Obsidian。

说明见 [Obsidian Vault 投影](docs/zh/contributors/obsidian-vault-projection.md) 与 [v0.3 Obsidian 发布说明](docs/zh/contributors/release-notes-v0.3.md)。

## MCP 上下文与受控推审

```powershell
pnpm build
pnpm example:mcp-context
```

`mcp-context` 会为官方示例打印确定性的 JSON，包含 workflow steps、镜头源文件路径、修改边界和验证命令。它是只读命令，不会写项目文件。

本地 MCP 客户端可在桌面端「项目配置 → 外部 AI 协作」（`#/project-config?tab=collab`，支持 11 家客户端的随包免安装 / 全局命令行双模式）一键复制配置，或在构建 CLI 后使用 `ai-video-workflow mcp-server --project <project-path>`。该 server 只绑定一个项目，通过 stdio 运行，暴露 12 项静态只读 resources（含 `ai-video-workflow://review/annotations`、`ai-video-workflow://review/queue`、`ai-video-workflow://media/status`、`ai-video-workflow://dreamina/status`）、6 条 prompts 和 13 件 tools——12 件只读查询与诊断工具（`get_project_summary`、`get_libtv_status`、`list_shots`、`get_shot_context`、`list_open_annotations`、`run_project_verify`、`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`）外加唯一受控写工具 `review_push`（`readOnly: false`，支持 `resolves` 自动核销工单，不编辑步骤源文件）。不要把 `mcp-server` 放进必须退出的验证脚本；烟测使用 `mcp-context`。

MCP adapter 边界见 [MCP Adapter](docs/zh/contributors/mcp-adapter.md)。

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
node apps/cli/dist/index.js ref ingest <外部文件或目录> --project <项目路径> --platform <来源平台> --note "<备注>"
node apps/cli/dist/index.js ref list --project <项目路径>
node apps/cli/dist/index.js media ingest --project <项目路径> --target "镜头-001/关键帧-01" --file <下载的文件.png> --platform <平台> --model <模型> --dry-run
node apps/cli/dist/index.js media import-batch <目录> --project <项目路径> --category auto --skip-duplicates --dry-run
node apps/cli/dist/index.js dreamina status --project <项目路径>
node apps/cli/dist/index.js media prune --project <项目路径> --dry-run
node apps/cli/dist/index.js media prune --project <项目路径> --yes
```

`ref ingest` / `ref list` 通过跨端共享的 `.avw/references.json` 与 SHA-256 去重统一收编外部参考素材与参考文档：图片与视频归入 `assets/library/references/`，参考文档在开启 Step 0 时自动归入 `00_前期研究/_资料库/SRC-xxxx/`（并同步资料索引），未开启 Step 0 时归入 `assets/library/docs/DOC-xxxx/`。`media ingest` 把手动下载的文件按当前短标题与递增轮次直接归档到对应对象或对称三级镜头目录（`02_世界设定/<类别>/<主对象名>/`、`04_关键帧生成/<场>/<镜头组>/<镜头>/` 或 `05_视频生成/<场>/<镜头组>/<镜头>/`，不再包裹 `_媒体/`；`--target reference` 可直收参考库），支持 `--platform`/`--model`/`--prompt`/`--note`/`--source-url` 来源留痕参数，写素材记录与生成批次（来源记为「导入」，审核仍「未审」、选用仍「否」）；`media import-batch` 同步支持 `--category style`、来源参数与 `--skip-duplicates`。即梦跨端绑定与参考图上传指纹映射可通过纯本地离线零额度命令 `dreamina status|bind|unbind|lookup-upload|record-upload` 读写 `.avw/dreamina-bindings.json`（严格零凭据禁存）。`media prune` 先看预览、再显式确认，只删「已审不可用」且未选用的本地文件，删后写「已清理（未本地保留）」而保留元数据。生成的 04/05 发片总单各区块末尾带只读媒体预览，Obsidian 素材总览页顶部有「待我审阅 / 新落盘未审」与「改过了需要重看」快捷队列。

## 粗剪交付（Rough-Cut Delivery）

```powershell
node apps/cli/dist/index.js roughcut plan --project <project-path>
node apps/cli/dist/index.js roughcut pack --project <project-path> --out <pack-directory>
node apps/cli/dist/index.js roughcut draft --project <project-path> --name <draft-name>
```

`roughcut` 在不改写上游创作正文的前提下，把已选用素材转为可剪辑的粗剪交付物：

- `roughcut plan`：根据内容树与素材记录生成或刷新 `06_执行计划/00_粗剪顺序表.md`，支持手工调整成片顺序列，`--check` 只做校验。
- `roughcut pack`：导出只读粗剪素材包（按成片顺序分片段目录 + 顶层清单，记录来源镜头/分镜、文件版本、台词/字幕标记与缺项状态），只复制原件，不覆盖或移动项目文件。
- `roughcut draft`：离线生成原生剪映草稿（经内置 `jycrypto` 调用剪映本机 `videoeditor.dll` 加密，要求剪映未运行、校验 DLL 指纹、不覆盖已有草稿目录并在注册前备份草稿索引，生成后需在剪映内人工复核）。

粗剪产出属于剪辑交付层，发布步骤（Step 7）既不读取也不依赖粗剪时间线顺序。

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

- `apps/cli`：CLI 实现（`init` / `sync` / `verify` / `doctor` / `impact` / `deviation` / `research` / `ref` / `content` / `media` / `dreamina` / `review` / `roughcut` / `obsidian` / `mcp` / `libtv`）
- `apps/desktop`：Electron + React 桌面端导演工作台
- `packs/official-ai-video`：官方 workflow pack
- `docs`：双语 VitePress 文档站
- `scaffolds`：workflow pack 脚手架
- `schemas`：配置与契约 schema
- `examples`：可公开的最小示例
