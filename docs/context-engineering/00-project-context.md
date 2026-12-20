# 00 项目上下文

## 1. 这个仓库是什么

`ai-video-workflow` 是一个开源**产品仓库（工具仓库）**，把一套可复用的 AI 视频创作工作流做成产品。它由六部分组成（README.md "Product Shape"）：

- `packs/official-ai-video/` —— 官方工作流包（母版源）：规则、模板、skills、质量门槛、checks。
- `apps/cli/` —— TypeScript CLI：`init` / `sync` / `verify` / `doctor` / `impact` / `deviation` / `research` / `export-obsidian` / `verify-obsidian` / `clean-view` / `rebuild-view` / `mcp-context` / `mcp-server` / `new-pack` / `libtv` 子命令族，以及 `content`、`media`（`ingest` / `mark-generated` / `prune` / `backup` / `verify-backup` / `restore`）、`roughcut`、`review`（`baseline-init` / `push`）子命令族。
- `apps/desktop/` —— Electron + React 桌面端导演工作台（覆盖 Step 1–7 编辑、素材审阅选片、粗剪排镜、成片导出与外部智能体集中审核 `#/review`）。
- `docs/` —— 双语 VitePress 文档站（en / zh）+ 实施计划目录（plans）+ 本上下文工程目录。
- `examples/` —— 公开示例创作项目（`官方示例-云上早市` 是 CI 验证对象；另有 `official-mini-film`、`libtv`）。
- `scaffolds/workflow-pack/` —— 新 pack 脚手架。

`[AVW 专用]` 本仓库**不是创作项目**。创作项目由 CLI `init` 在工具仓库之外生成（见 `docs/zh/quickstart/beginner-agent-init.md`）。不要在工具仓库根目录创建 Step 目录或运行 `init`。

## 2. 双仓模型与事实源分层 `[AVW 专用]`

白话版：本仓库是"车间"，只有维护工作流产品本身时才在这里干活；每个视频是"一道菜"，在 `init` 生成于仓库之外的独立创作项目里完成。"双仓"指这两类仓库——**1 个工具仓库 + 每个视频各一个创作项目**，不是固定的两个仓库。下面这张表是维护者视角的精确分层（哪一层是真相、哪一层可重建）：

| 层 | 位置 | 角色 |
| --- | --- | --- |
| 母版源 | `packs/official-ai-video/` | 规则、模板、skill、质量门槛、checks 的唯一权威来源 |
| 创作项目源文件 | 创作项目内 `00_前期研究/` ~ `07_发布物料/`（Step 2 单实体目录 `02_世界设定/<类别>/<对象名>/`，Step 3 唯一正文事实源 `03_分镜与镜头/`）的 Markdown | 创作事实源（project-step-files） |
| IDE 运行镜像 | 创作项目内 `.codex/`、`.cursor/`、`.claude/`、`.trae/` | 由 `sync` 按固定映射生成的运行表面，**不是第二套规则**（`WORKFLOW_OVERVIEW.md` §2.4） |
| 桌面端与外部推审状态 | 创作项目内 `.avw/`（`review-baseline/`、`review-queue/`、`shot-overrides.json`、`sequence.json` 等）与按需写入的 `文档/智能体工作区/待返修批注.md` | gitignored 运行态与外部 AI 集中推审队列，**不是第二套正文事实源** |
| Obsidian 观看层 | 创作项目内 `_views/obsidian/` | 生成的浏览/审阅投影，**不是事实源**；Obsidian 只打开这个目录 |
| LibTV 执行面 | 创作项目内 `.libtv/` | gitignored 本地执行状态，**不是事实源** |
| 过程媒体 | 创作项目内 `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`、`04_关键帧生成/<场>/<镜头组>/<镜头>/`、`05_视频生成/<场>/<镜头组>/<镜头>/` 与 `05_视频生成/_衔接帧/`（D64 起不再包裹 `_媒体/`） | gitignored 过程图/视频，放在使用它的对象或镜头目录下，**不是事实源** |
| 成片与粗剪包 | 创作项目内 `outputs/` | 只放 Step 6 成片导出与粗剪素材包，不放过程媒体；gitignored |
| 宿主表面 | `SOUL.md`、`USER.md`、`memory/`（Cherry Studio 等） | 智能体宿主文件，保留但不当项目事实源 |

skill 双层：`packs/official-ai-video/skills-longform/*.md` 是内容源；`packs/official-ai-video/skills/<skill>/SKILL.md` 是打包层；长文源优先（`packs/official-ai-video/workflow/workflow-spec.md` §2.1）。

## 3. 生命周期一句话

工具仓库的生命周期：维护母包与 CLI → 用户（或 Agent 代跑）用 CLI 在别处创建创作项目 → 创作项目沿 Step 0-7 推进（见 [02-workflow-map.md](./02-workflow-map.md)）→ 用 verify/doctor/Obsidian/LibTV/MCP 等表面校验、审阅与执行 → 项目经验回流母包规则。

## 4. 生成产物与不应提交的内容 `[AVW 专用]`

依据仓库根 `.gitignore` 与示例项目 `.gitignore`，以下属于生成产物或本地表面，不属于规范来源：

- 构建产物：`node_modules/`、`dist/`、`docs/.vitepress/cache|dist/`、`coverage/`。
- 临时目录：`tmp/`、`.tmp/`、`temp/`、`*.log`。
- 创作项目本地表面：`_views/`、`.obsidian/`、`.libtv/`、`.avw/`、`.tmp/`、`02_世界设定/` 与 `04_关键帧生成/` 与 `05_视频生成/` 下的图片/视频文件（`outputs/` 仅放成片与粗剪包）、`SOUL.md`、`USER.md`、`memory/`。模板的 `.gitignore` 忽略上述媒体后缀与 `.avw/`（保留 `**/_媒体/` 作旧数据保护）；`content assemble` 不会删除或覆盖这些媒体文件。
- 研究原始采集：raw captures、媒体文件、完整评论转储、浏览器 profile、cookie（Step 0 边界，README.md "Step 0 Research"）。
- 本地规划与过程材料统一放在 Git 忽略的本地忽略目录、`docs/plans/` 或 `docs/context-engineering/record/`（完整忽略路径见仓库根 `.gitignore`）；仅经筛选的公开候选文档继续跟踪。历史上已进入 Git 的文件不会因此从旧提交中消失。

规范来源 vs 示例：`packs/` 是规范；`examples/官方示例-云上早市` 是**受 CI 验证的示例**，既是对规范的示范也是测试夹具，修改它需走 `pnpm example:verify` 验证。

## 5. 修改边界

### 5.1 维护本仓库时的边界 `[通用规则]`

1. 改任何规则、模板、索引、生成模型口径、skill 或质量门槛后，必须同步运行镜像并保证一致性（`packs/official-ai-video/workflow/workflow-spec.md` §10）。
2. 改 skill 时长文源与技能包必须同时更新（quality-gates.md §1.1）。
3. 母包中不写死项目专属编号、场景名或阶段性统计数字（workflow-spec.md §10）。
4. 文档跳转只用相对路径，不用绝对路径、盘符、`file://`、IDE 专属 URI（quality-gates.md §7）。
5. docs/ 内文件**不得用 Markdown 链接指向 docs/ 外部**（VitePress 构建死链失败）；外部引用用反引号路径文本。`[AVW 专用]`

### 5.2 支持创作项目时的边界 `[AVW 专用]`

1. Step 3 与 Step 4 保持帧级对齐；Step 4 文件合同（快速导读 / 中文完整版本 / 可复制提示词）完整；默认增强流程；只使用相对链接（项目级 `AGENTS.md` 全局规则）。
2. 下游不得补造与上游冲突的事实；上游错误回上游修（workflow-spec.md §3）。
3. 对外交付层不用项目内部代号；不用"同上/参考前文"式偷继承（quality-gates.md §1）。
4. adapter（Obsidian/LibTV/MCP/各 IDE）不创建第二套工作流、不绕过 Step3/4 对齐、不破坏 Step 4 合同（`docs/zh/contributors/adapter-boundaries.md`）。

## 6. 必须先经用户确认的操作 `[通用规则]`

1. **消耗生成额度**的任何操作：图片/视频生成、LibTV 真实执行（仓库根 `AGENTS.md` Testing 第 8 条）。工具侧硬闸：`libtv refine` 触发真实生成，CLI 强制显式 `--allow-generation`，不传即拒绝执行。注意：LibTV 文件凭据（`~/.libtv/credentials.json`，可用 `LIBTV_CONFIG_DIR` 覆盖）为**机器全局作用域**，任意目录裸调用都会生效；真实调用前 CLI 会向 stderr 打印一行凭据来源提示（环境变量 `LIBTV_TOKEN` 或凭据文件路径 + 脱敏账户标识），`--mock` 下无提示。
2. **破坏性操作**：`export-obsidian --force`、`clean-view`（非 dry-run）、删除/重置文件、强制覆盖。
3. **修改已完成的步骤内容**：先做影响分析并把结果回报对话，确认后再动（quality-gates.md §1；流程见 `docs/zh/workflow/impact-analysis.md`）。
4. **登记偏离 / 放宽默认**：写 `deviations.yaml`、放宽 Step 5 单镜 30 秒上限或模型时长校验等。
5. **提交与推送**：未经用户明确要求不 commit / push。
6. 修复方向若与“模板与文档服从校验器合同”原则相反（要改校验器迁就模板），需先确认。

## 7. 硬门槛速查（出处：`WORKFLOW_OVERVIEW.md` §7 与 quality-gates.md）

- 对外交付层正文/标题出现项目内部代号 → 硬失败。
- Step 4 正文出现心理词、导演解释、上下文依赖、模板残句 → 硬失败。
- 单个 Step 4 文件混写两个不兼容稳定状态 → 硬失败。
- Step 3/4 四层（Step 3 总表、Step 3 镜头卡、Step 4 总表、Step 4 单文件）互相对不上 → 硬失败。
- 偷继承写法代替可见事实 → 硬失败。
- 阶段性统计数字写成母包固定规则 → 硬失败。

## 8. 支持的生成模型与执行渠道（`SUPPORTED_PLATFORMS`，共 13 项）

配置枚举 `SUPPORTED_PLATFORMS` 共 13 项：`openai`、`gpt-image-2`、`dreamina`、`veo`、`runway`、`luma`、`minimax`、`seedance`、`midjourney`、`libtv`、`nanobanana`、`gpt-image`、`none`（口径见 `packs/official-ai-video/workflow/workflow-spec.md` §5 生成侧术语口径）。其中 `gpt-image-2` 经执行渠道 LibTV（渠道侧模型别名 `lib-image-2`）执行；`dreamina`（即梦）通过即梦画布 `dreamina-canvas` 对接生图与 Seedance 视频执行（`packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`）；`midjourney` 仅配置注册，生图在其官方平台执行；`none` 表示显式跳过该阶段默认平台。默认生视频模型 Seedance（2.0 全能参考模式，可配置 `Seedance 2.5`）。不要臆造未列出的平台枚举名。`[AVW 专用]`
