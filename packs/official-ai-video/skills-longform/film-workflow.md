# film-workflow

## 适用场景 / Use When

- 用户没有明确指明当前属于哪一步。
- 当前请求同时涉及母包维护、步骤路由、影响分析或镜像同步。
- 已完成步骤中的局部内容被修改，需要先判断是否回链到上游或扩散到下游。
- 正在维护 `ai-video-workflow/`，需要判断哪些运行入口和镜像必须同步。

## 触发条件 / Trigger Conditions

- 用户提到“工作流”“母包”“镜像”“adapter”“初始化”“运行入口”“分发包”。
- 用户的请求跨越多个步骤边界，先做路由比直接落单一步更安全。
- 用户要求修改的是已经完成的步骤内容，且可能影响 Step 3、Step 4、Step 5 的映射关系。
- 用户要求改 skill、模板、总规范或 IDE 接入方式。

## 不适用场景 / Do Not Use When

- 当前请求已经明确、单纯地落在某一个步骤，且没有路由歧义。
- 当前任务只是补充单一模板内容，不涉及步骤判断、镜像同步或影响分析。

## 输入

- 用户请求
- `packs/official-ai-video/workflow/workflow-spec.md`
- `packs/official-ai-video/workflow/quality-gates.md`
- 对应步骤的长文 skill 源
- 对应步骤的模板
- 项目映射与当前 IDE 运行入口

## 输出

- 当前应进入的步骤结论
- 是否属于母包维护还是项目执行
- 是否需要影响分析、回链修复或镜像同步
- 下一步应读取的上游输入和目标目录

## 核心规则

### 总路由职责

`film-workflow` 是总路由技能，用来判断当前请求属于：

- 工作流母包维护
- 项目级 Step 0 到 Step 7 执行
- 已完成步骤中的局部修订与影响分析

### 解析优先级

解析顺序固定为：

1. `packs/official-ai-video/workflow/workflow-spec.md`
2. `packs/official-ai-video/workflow/quality-gates.md`
3. 对应步骤的 `packs/official-ai-video/skills-longform/*.md`
4. 对应步骤的 `packs/official-ai-video/skills/<skill>/SKILL.md`
5. 对应步骤的 `packs/official-ai-video/templates/*.md`

### 路由规则

1. 先判断当前请求属于母包维护还是项目执行。
2. 若属于母包维护，只修改母包与运行镜像，不修改项目交付层。
3. 若属于项目执行，只进入一个正确步骤，不混写多个步骤。
4. 若属于已完成步骤中的局部修订，先做影响分析，再决定是否扩散修订。
5. 若请求涉及真实资料、现实原型、新闻、采访、历史或评论样本，优先路由到 Step 0，除非用户明确已有完整剧本并跳过研究。
6. 若请求涉及多平台对外发布文字物料与封面文案（标题、简介正文、话题标签、封面大字），路由到 Step 7 `film-publisher`。

### 全局口径

- Step 3 服务给人理解，允许简短叙事作用，但主描述必须立足可见事实。
- Step 4 服务给模型看，默认平台为 项目默认图片平台，默认模型为 项目默认模型配置；关键帧策略由 `workflow.keyframe_mode`（`all` / `on_demand` / `skip`）控制。
- Step 4 正式区块固定包含 `快速导读`、`中文完整版本`、`可复制提示词`（汇总于只读总单 `04_关键帧生成/00_图片发片提示词总单.md`，无逐镜 `.md` 文件）。
- Step 5 默认消费 Step 4 的 `可复制提示词`（或按 `on_demand` / `skip` 走多图参考直驱），必要时回读 `中文完整版本`（汇总于只读总单 `05_视频生成/00_视频发片提示词总单.md`，无逐镜 `.md` 文件）。
- 项目正文格式先判一次：`project.config.yaml` 有 `content.format_version: 1` 时按 D64 契约读取 `02_世界设定/`（自动总表 `00_设定总表.md` + 一实体一目录）、`03_分镜与镜头/`、`04_关键帧生成/`、`05_视频生成/`；两种新旧格式不混读，也不自动改写项目；同时读取 `workflow.profile`（`standard` / `agile`）、`workflow.keyframe_mode`（`all` / `on_demand` / `skip`）、`aspect_ratio` 与 `platforms.video.{model,max_shot_seconds}`（默认软上限 15 秒、常规创作上限 30 秒，显式配置 `platforms.video.max_shot_seconds` 最高允许 120 秒）。
- **V6 双向实体引用保护（`[@显示名](ref:实体编号)`）**：外部 AI 修改正式步骤文件（Step 1–5）时，遇到 `[@显示名](ref:实体编号)`（6 类设定前缀 `chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-` 及 3 类结构前缀 `shot-`/`scene-`/`group-`），**绝不可剥离 `(ref:...)` 稳定编号**，也不得凭空编造未声明编号。
- 敏捷模式（`workflow.profile: agile`）：允许 Step 1 使用 `01_概念策划/01_自由抽卡沙盒.md` 并列对比草稿，放宽 Step 0 下游 `SRC-xxxx` 强制溯源，并按需启用 `工作记录/修改提案/`（不阻断轻量直写）。
- 目录边界：Step 2 参考图（含子状态/子角度图）直接存放在 `02_世界设定/<类别>/<主对象名>/`（无 `_媒体/`）；Step 4 图片与 Step 5 视频直接存放在对称三级目录 `04_关键帧生成/<场>/<组>/<镜>/`、`05_视频生成/<场>/<组>/<镜>/`（无 `_媒体/`）；`05_视频生成/_衔接帧/` 专放 Step 5 视频尾帧衔接帧（`@名称衔接帧`），不混入 `02_世界设定/`；`06_执行计划/包装物料/` 专放片名标题、贴图、花字等后期物料；`06_执行计划/03_剪映后期剪辑清单.md` 由 `content assemble` 自动生成维护。
- D64 模式下：正文唯一事实源是 `03_分镜与镜头/`（不再另建空索引目录），Step 4／Step 5 各自顶层只保留只读发片提示词总单（严禁手改 3 份自动只读总单，支持 `workflow.single_file_shot: true` 可选单镜单文件模式）。
- **桌面端手工锁定边界（`.avw/shot-overrides.json`）**：桌面端手工锁定的镜头/关键帧发片提示词保存在 `.avw/shot-overrides.json`，外部 AI 严禁篡改或删除该文件；修改 `03_分镜与镜头/` 后 `content assemble` 仍会保留锁定稿，不会覆盖导演手工锁定文案，外部 AI 须留意 CLI/MCP 锁定提示并由导演在桌面端核对合并或解锁。
- D64 模式下，Step 3 默认按一镜头汇总（含 1–6 个分镜，或可选单镜一体化文件）组织在 `03_分镜与镜头/`；Step 4 与 Step 5 不再生成逐镜 `.md` 文件，分别按一关键帧发片区块、一镜头动作链发片区块汇总在顶层只读总单中。
- 若维护的是官方 pack，修改 `packs/official-ai-video/` 后必须确保双层 skill（`skills-longform/` 与 `skills/`）一致，并按需对目标创作项目运行 `ai-video-workflow sync` 同步 4 家 IDE 运行镜像（`.codex/`、`.cursor/`、`.claude/`、`.trae/`）、通用开放标准技能目录 `.agents/skills/` 以及 4 份轻量宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的用户自定义文件）；这些镜像与指针均不作为项目事实源。

### 路由映射

- Step 0 -> `film-researcher`
- Step 1 -> `film-planner`
- Step 2 -> `film-setter`
- Step 3 -> `film-storyboarder`
- Step 4 -> `film-image-prompter`
- Step 5 -> `film-video-prompter`
- Step 6 -> `film-producer`
- Step 7 -> `film-publisher`

### 何时停止继续下游

以下情况不应继续往下游写：

- 上游输入不存在
- 上游事实互相冲突
- 当前问题本质上是上游修订，而不是下游生成
- 当前产物同时混入多个稳定状态
- 当前请求把多镜或多关键帧强行混写进同一个分镜或关键帧发片区块（不拆分稳定状态）

### 日常制作回路

执行阶段（Step 4 之后、成片之前）的每一次真实提交都按同一回路走，不要跳步：

1. 先查参考图的具体版本与顺序。读项目 `素材记录/` 里该对象的当前选用版本，而不是按文件名猜；顺序按提示词里写明的上传顺序，不自行重排。
2. 提交前把对象、平台、数量、输入方式摆给用户看。用户看到的是"给谁生成、在哪个平台、出几张、带哪些参考图"，不是一段提示词正文。
3. 生成方案与允许生成是两件事。方案可以先出，允许生成必须有明确出处（用户当次或当任务范围的授权）；未知费用不编造，没授权就不调用平台。
4. 提交后登记到素材记录：LibTV 对成功保存、拿不到 URL、本地保存失败三种下载结果都会自动写 `素材记录/` 与 `素材记录/生成批次/`；平台状态与下载状态分开写，写清轮次与候选号，不覆盖已有文件。
5. 失败先分类再动作：远端状态未知先查原任务；远端明确失败才考虑改提示词重发；生成成功但本地保存失败只补下载，不重新生成。
6. 平台回来之后，审核状态与选用仍然只由人写（支持单选赢家与多视角素材包启用清单 `active_variants` 以及参考图已知瑕疵 `known_defects`）。平台完成不等于用户接受，自动化通过不等于内容已验收。
7. 重开对话或换电脑后，靠素材记录与批次记录恢复上下文，不靠记忆；批次记录里固定了当时的提示词、参考图顺序与平台参数。
8. 手动下载的外部素材用 `media ingest`（支持 `--platform`/`--model`/`--prompt`/`--note`/`--source-url` 来源留痕参数与 `--target reference` 直收参考库）或 `media import-batch`（支持 `--category auto|character|scene|prop|style|transition`、来源参数与 `--skip-duplicates` 按 SHA-256 跳过重复）收编，来源记为「导入」，审核与选用仍只由人填（除非显式授权标记）；视频生成进度与积分消耗可用 `media mark-generated` 轻量回写；废弃大文件用 `media prune` 先预览再清理，删后写「已清理（未本地保留）」而保留元数据与远端地址。镜头组改名时已落盘文件原地不动，按编号前缀仍能找到旧候选。
9. **非桌面即梦画布（`dreamina-canvas`）端到端闭环**：当 `platforms.image.default` 或 `platforms.video.default` 为 `dreamina` 时，参照 `workflow/indexes/platform-dreamina-canvas.md` 跑通第 2/4/5 步——① 用 `auth status` / `model ls` 核实登录态与实时模型；② 先通过纯本地零额度命令 `ai-video-workflow dreamina status|bind|unbind|lookup-upload|record-upload` 或只读 MCP `get_dreamina_status` 查/写共享 `.avw/dreamina-bindings.json`（严格遵守零凭据禁存红线），查 `素材记录/` 选用参考图并经 `resource upload` + 挂为画布图片节点（命中指纹映射直接复用，未命中上传后调用 `dreamina record-upload` 留痕），下游以 `--ref node:<id>` 与执行期 `{{node:<id>}}` 关联（节点 ID 不写回事实源）；③ 每次生成前必须走只读报价（`node quote` 或 `--run` 退出码 `10`），向用户展示预计积分与上限并获明确同意后再 `node confirm` + `node run`；④ 终态前若遇超时/状态未知，只用 `operation status` / `resource get` 查询不重发；⑤ `resource download` 到临时路径后用 `ai-video-workflow media ingest` 收编进对应对象或对称三级镜头目录（无 `_媒体/`）与 `素材记录/`（绝不堆在 `outputs/`），随后 `content assemble` 刷新预览并交用户选片回写。

### 修改提案、只读 MCP 自查、外部推送审核与换对话交接

- 小改可以在对话里直接确认；长篇或多文件修改先写 `工作记录/修改提案/待确认/` 草稿，确认后才写正式文件。写入前重读原文并比对基线哈希；部分同意只写获准部分，其余留在待确认；多文件写入中途失败时逐项报告已写与未写。
- **只读 MCP 自查工具推荐调用时机（12 只读工具 + 12 静态资源，全部严格零写盘）**：
  - 修改上游策划、设定或关键词前：调用 `analyze_impact` 追踪下游受影响文件与镜头；
  - 改完文档或接手他人进度时：调用 `check_project_freshness` 检查上下游文档与 Obsidian 视图是否过期；
  - 编写或修改 Step 3/4/5 提示词后、推审前：调用 `lint_project_prompts` 提前扫清提示词质量红线；
  - 推审前后核对审阅队列与未推送改动：调用 `get_review_queue_status`（或读静态资源 `review/queue`）；
  - 核对 Step 2 设定图、Step 4/5 媒体与参考库齐备度：调用 `list_media_status`（或读静态资源 `media/status`）；
  - 配合即梦画布执行前核对项目画布与参考图指纹缓存：调用 `get_dreamina_status`（或读静态资源 `dreamina/status`）。
- 外部智能体直接修改正式步骤文件后：新建项目已自动建立 `.avw/review-baseline/`；若接手无基线的老项目，须在改稿**之前**先确认或初始化基线（`ai-video-workflow review baseline-init --project <path>`，严禁改稿后再建基线导致首轮漏审）。完成改稿后依次执行 `ai-video-workflow content assemble --project <path>`、`ai-video-workflow verify --project <path> --ide <id>`，最后调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（若同时处理了返修工单，可附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push`）推送审核批次到 `.avw/review-queue/`。
- 若导演在桌面端 `#/review` 发起「提修改」，外部智能体应优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations`（或返修工单资源 `review/annotations`）或 `文档/智能体工作区/待返修批注.md` 读取待办返修工单，修订后重新执行 `content assemble` + `verify` 并携带 `--resolves <ANN-xxx>` 再次推送审核批次。
- 外部资料统一收编入库规矩：凡被剧本、设定或分镜正式采纳的外部参考图片、视频或文档，统一使用 `ai-video-workflow ref ingest <来源> --project <path>`（支持 `--title`/`--platform`/`--model`/`--prompt`/`--note`/`--url`/`--tags`/`--batch-note`，只读查询用 `ai-video-workflow ref list --project <path>`）按 SHA-256 去重复制进项目并登记至跨端共享的 `.avw/references.json`——图片与视频入 `assets/library/references/`（正式步骤产物仍用 `media ingest` 入对称媒体目录），参考文档在开启 Step 0 时自动归入 `00_前期研究/_资料库/SRC-xxxx/` 并更新资料索引，未开启 Step 0 时归入 `assets/library/docs/DOC-xxxx/`；严禁在正式 `.md` 正文中写入本机绝对路径或盘符。
- 换对话交接写 `工作记录/交接/`，只留五段：本次目标、已确认结论、提案位置、实际改动、下一动作。探索想法写 `工作记录/探索/`，不直接进正式剧情，采纳走修改提案。

### 局部修订时的最小动作

1. 锁定被改的是哪个步骤、哪些文件、哪些事实。
2. 检查当前步骤是否有同层文件需要同步。
3. 回读必要上游，判断是否改写了继承事实。
4. 检查直接下游和必要的间接下游是否受影响。
5. 先对话回报，再决定是否扩散修订。

## 与总规范的关系 / 规则来源

- 本文件是 `film-workflow` 的长文规则源。
- 对应技能包位于 `packs/official-ai-video/skills/film-workflow/SKILL.md`。
- 若技能包与本文件冲突，以本文件和工作流主规范为准。
