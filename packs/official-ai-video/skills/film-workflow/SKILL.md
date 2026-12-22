---
name: film-workflow
description: 用于判断当前请求属于母包维护、项目执行、局部修订还是影响分析，并路由到正确步骤。
---

# film-workflow

## 适用场景 / Use When

- 用户没有明确说明当前属于哪一步。
- 请求同时涉及母包、镜像、adapter、影响分析或多步骤联动。
- 已完成步骤中的局部内容被修改，需要先判断是否回链或扩散。

## 触发条件 / Trigger Conditions

- 提到“工作流”“母包”“镜像”“adapter”“初始化”“分发包”“运行入口”。
- 请求跨越多个步骤边界。
- 请求命中已完成步骤中的局部修订。

## 不适用场景 / Do Not Use When

- 当前请求已经明确落在单一步骤，且没有路由歧义。
- 当前任务只是在单一步骤里补充正文，不涉及影响分析或镜像同步。

## 输入

- 用户请求
- 当前 IDE 运行入口
- 工作流主规范与质量门槛
- 必要的项目映射文件

## 输出

- 当前应进入的步骤
- 是否需要影响分析
- 是否属于母包维护
- 是否需要同步运行镜像或 skill 包

## 核心规则

- 先判断当前请求属于母包维护还是项目执行。
- 若属于母包维护，只修改母包与运行镜像，不修改项目交付层。
- 若属于项目执行，只进入一个正确步骤（Step 0 `film-researcher` / Step 1 `film-planner` / Step 2 `film-setter` / Step 3 `film-storyboarder` / Step 4 `film-image-prompter` / Step 5 `film-video-prompter` / Step 6 `film-producer` / Step 7 `film-publisher`），不混写多个步骤。
- 若请求涉及真实资料、现实原型、新闻、采访、历史或评论样本，优先路由到 Step 0 `film-researcher`；若请求涉及多平台发布文案与封面（标题、简介正文、话题标签、封面文案），路由到 Step 7 `film-publisher`。
- 若命中已完成步骤中的局部修订，先做影响分析，再决定是否扩散修订。
- 对目录化 skill 的 IDE，skill 运行入口和文档镜像入口必须分开看待；`ai-video-workflow sync` 在生成 4 家原生运行镜像的同时，会自动同步开放标准 `.agents/skills/` 技能镜像与 4 份轻量宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记自定义文件），它们均不作为项目事实源。
- 先判断项目正文用哪种格式：`project.config.yaml` 有 `content.format_version: 1` 时按 D64 契约读取 `02_世界设定/`（自动总表 `00_设定总表.md` + 一实体一目录）、`03_分镜与镜头/`、`04_关键帧生成/`、`05_视频生成/`；两种新旧格式不混读；同时读取 `workflow.profile`（`standard` / `agile` 敏捷模式）、`workflow.keyframe_mode`（`all` / `on_demand` / `skip`）、`aspect_ratio` 与 `platforms.video.{model,max_shot_seconds}`（默认软上限 15 秒、常规创作上限 30 秒，显式配置 `platforms.video.max_shot_seconds` 最高允许 120 秒）。
- **V6 双向实体引用保护（`[@显示名](ref:实体编号)`）**：外部 AI 修改任意正式文档（Step 1–5）时，**绝不可剥离 `(ref:...)` 稳定编号**（覆盖 `chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-` 与 `shot-`/`scene-`/`group-`），也不得编造未声明编号。
- 敏捷模式（`workflow.profile: agile`）：允许 Step 1 在 `01_概念策划/01_自由抽卡沙盒.md` 并列对比草稿，放宽 Step 0 下游 `SRC-xxxx` 强制溯源，并按需启用 `工作记录/修改提案/`。
- 目录归属：Step 2 参考图直接放在 `02_世界设定/<类别>/<主对象名>/`（无 `_媒体/`）；Step 4 图片与 Step 5 视频直接放在对称三级目录 `04_关键帧生成/<场>/<组>/<镜>/`、`05_视频生成/<场>/<组>/<镜>/`（无 `_媒体/`），顶层只保留只读发片提示词总单（严禁手改 3 份自动只读总单）；Step 5 衔接帧放 `05_视频生成/_衔接帧/`（`@名称衔接帧`），不混入 `02_世界设定/`；后期包装物料放 `06_执行计划/包装物料/`；`06_执行计划/03_剪映后期剪辑清单.md` 由 `content assemble` 自动生成维护。
- **桌面端手工锁定边界（`.avw/shot-overrides.json`）**：桌面端手工锁定的镜头/关键帧发片提示词保存在 `.avw/shot-overrides.json`，外部 AI 严禁篡改或删除该文件；修改 `03_分镜与镜头/` 后 `content assemble` 仍保留锁定稿，须留意 CLI/MCP 锁定提示并由导演在桌面端核对合并或解锁。
- 日常制作按固定回路：先查参考图具体版本与顺序 → 提交前展示对象、平台、数量、输入 → 方案与授权分开 → LibTV 对成功保存、拿不到 URL、本地保存失败三种结果都自动写 `素材记录/` 与 `素材记录/生成批次/` → 失败先分类（远端状态未知先查、远端明确失败才重发、本地保存失败只补下载）→ 审核与选用仍由人写（支持单选赢家与多视角启用清单 `active_variants` 及 `known_defects`）。
- 手动下载的素材用 `media ingest`（支持 `--platform`/`--model`/`--prompt`/`--note`/`--source-url` 来源留痕与 `--target reference` 直收参考库）或 `media import-batch`（支持 `--category auto|character|scene|prop|style|transition`、来源参数与 `--skip-duplicates` 按 SHA-256 去重跳过）收编（来源「导入」、审核仍「未审」、选用仍「否」，除非显式授权标记）；视频生成进度与积分用 `media mark-generated` 回写；废片用 `media prune` 先看 `--dry-run` 再清理，删后下载状态写「已清理（未本地保留）」，元数据与远端地址保留。镜头组改名不搬动已落盘文件，按编号前缀仍可定位旧候选。
- 当项目配置 `dreamina`（`platforms.image.default` / `platforms.video.default`）并在非桌面模式下使用 `dreamina-canvas` 执行第 2/4/5 步时，参照当前 IDE 运行镜像的 `indexes/platform-dreamina-canvas.md`（母包源路径 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`）：用 `auth login` + `auth wait` 登录、不把凭据写入项目；参考图先挂画布节点并以 `--ref node:<id>` 与执行期 `{{node:<id>}}` 关联，跨端画布绑定与参考图上传去重通过纯本地零额度命令 `ai-video-workflow dreamina status|bind|unbind|lookup-upload|record-upload` 或只读 MCP `get_dreamina_status` 读写 `.avw/dreamina-bindings.json`；生成前必须经 `node quote`（或退出码 `10`）报价并获用户明确同意；`operation wait` + `resource download` 后用 `ai-video-workflow media ingest` 收编进对应对象或对称三级镜头目录（无 `_媒体/`）与 `素材记录/`（绝不堆在 `outputs/`），再 `content assemble` 刷新预览由用户选片回写。
- 长篇或多文件修改先写 `工作记录/修改提案/待确认/` 草稿，确认后才写正式文件；写入前重读原文并比对基线哈希，部分同意只写获准部分，多文件中途失败逐项报告已写与未写（敏捷模式下可按需启用提案）。
- 外部智能体直接修改正式文件后：新建项目已自动初始化 `.avw/review-baseline/`（若接手无基线的老项目，须在改稿**之前**先跑 `ai-video-workflow review baseline-init --project <path>`，严禁改稿后才初始化）。改稿前后推荐按需调用只读 MCP 工具辅助决策与自查：`analyze_impact`（改上游前查影响面）、`check_project_freshness`（查上下游文档过期）、`lint_project_prompts`（查 Step 3/4/5 提示词质量红线）、`get_review_queue_status`（查待审批次与未推送改动，对应静态资源 `review/queue`）、`list_media_status`（查素材/参考库/Step 2 设定图齐备度，对应静态资源 `media/status`）、`get_dreamina_status`（只读查即梦画布绑定，对应静态资源 `dreamina/status`）。改完先运行 `ai-video-workflow content assemble --project <path>` 与 `ai-video-workflow verify --project <path> --ide <id>`，再调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（如已处理返修工单可附 `--resolves <ANN-xxx>`；或调用 MCP `review_push`）推送到桌面端集中审核；若导演在桌面端点击「提修改」，优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations`（或返修工单资源 `review/annotations`）及 `文档/智能体工作区/待返修批注.md` 读取工单，完成返修后重跑 `content assemble` + `verify` 并携带 `--resolves` 再次推送。
- 外部资料统一收编入库：凡被剧本、设定或分镜正式采纳的外部参考图片、视频或文档，统一用 `ai-video-workflow ref ingest <来源> --project <path>`（支持 `--title`/`--platform`/`--model`/`--prompt`/`--note`/`--url`/`--tags`，只读查询用 `ref list`）按 SHA-256 去重复制进项目并登记至 `.avw/references.json`（图片/视频入 `assets/library/references/`，参考文档在开启 Step 0 时归入 `00_前期研究/_资料库/SRC-xxxx/`，未开启 Step 0 时归入 `assets/library/docs/DOC-xxxx/`），正式步骤产物仍用 `media ingest` 入对称媒体目录，严禁在正式 `.md` 正文中写入本机绝对路径或盘符。
- 换对话交接写 `工作记录/交接/`，只留本次目标、已确认结论、提案位置、实际改动、下一动作。

## 与总规范的关系 / 规则来源

- 本文件是运行打包层 skill。
- 长文规则源是同名的 `packs/official-ai-video/skills-longform/*.md`。
- 若本文件与长文规则源或工作流主规范冲突，以长文规则源和主规范为准。
