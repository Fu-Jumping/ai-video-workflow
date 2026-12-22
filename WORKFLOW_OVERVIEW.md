# ai-video-workflow 工作流总览

## 1. 目的

`ai-video-workflow` 用来把一套可复用的影视文档工作流整理成跨项目、跨 AI IDE 的母包规则。
它解决三个核心问题：

- 不同 IDE 的规则入口不同，但工作流本身不应跟着入口漂移。
- 不同项目的目录命名可以不同，但步骤边界、产物类型和质量门槛应保持稳定。
- 项目里反复修正出来的真实工作方法，需要回流成母包规则，而不是只留在单个项目里。

本包覆盖以下步骤：

- Step 0：前期研究
- Step 1：策划
- Step 2：设定
- Step 3：分镜
- Step 4：图片提示词
- Step 5：视频提示词
- Step 6：生产清单
- Step 7：发布物料

## 2. 包内结构

### 2.1 canonical

`packs/official-ai-video/` 是母版源。
它负责定义正式规则、模板、索引和质量门槛。

在 `packs/official-ai-video/` 内部，skill 再分两层：

- `packs/official-ai-video/skills-longform/*.md`
  - 长文内容源
  - 负责定义完整职责、边界、触发条件和规则说明
- `packs/official-ai-video/skills/<skill>/SKILL.md`
  - adapter-ready 技能包源
  - 负责定义可被 IDE 识别的技能入口结构

### 2.2 adapters

`packs/official-ai-video/ide-integrations/` 只负责把母包规则落到具体 AI IDE 的原生入口。
它不定义第二套工作流，但必须写清运行入口和镜像入口的区别。

### 2.3 project-binding

`scaffolds/` or project-level config 只负责把逻辑步骤绑定到当前项目目录。
它不改写 Step 0 到 Step 7 的职责。若项目已有完整剧本，可关闭 `workflow.research_step.enabled`，直接从 Step 1 开始。

### 2.4 `.codex/ai-video-workflow`

`.codex/ai-video-workflow/` 是 Codex 运行镜像（由 `ai-video-workflow sync` 同步到目标创作项目目录，不是另一套规则来源，工具仓库根目录本身不存放该镜像）。
它按固定映射同步母包中当前有效的内容：`workflow` → `workflow/`（Trae 镜像落位为 `specs/ai-video-workflow/`）、`workflow/indexes` → `indexes/`、`templates` → `templates/`、`skills-longform` → `skills/`、`skills` → `skill-bundles/`（同一套映射也用于 `.cursor/`、`.claude/`、`.trae/` 的对应镜像目录）。同步内容保持一致，但目录名不是逐字镜像，以 `sync` 命令生成的映射为准。

### 2.5 `.codex/skills`

`.codex/skills/<skill>/SKILL.md` 是 Codex 的运行时技能入口层。
它和 `.codex/ai-video-workflow/` 不是同一层：

- `.codex/skills/` 负责可识别 skill 包
- `.codex/ai-video-workflow/` 负责运行镜像（长文规则、模板与索引）

此外，`ai-video-workflow sync` 还会自动同步通用开放标准技能目录 `.agents/skills/`（镜像 9 套官方技能包）与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的用户自定义文件），使 Antigravity、Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode 等客户端共用同一套规则；这些镜像与引导指针均不作为项目事实源。

## 3. 步骤职责

### Step 0：前期研究

- 建立真实题材、现实原型、新闻、采访、历史资料、评论样本和视觉依据的可追溯资料库。
- 输出研究总览、资料索引、摘录卡片、主题归纳和创作简报。
- 关键现实事实必须标 `SRC-xxxx` 来源 ID。

### Step 1：策划

- 建立故事、视觉和生产基线。
- 输出故事内核、原始剧本和基础约束。
- 若启用 Step 0，继承 `00_前期研究/04_创作简报.md`。

### Step 2：设定

- 按 D64 现行单实体一目录结构，把策划基线展开为 `02_世界设定/<类别>/<对象名>/00_<对象名>.md`（类别为 `角色/`、`场景/`、`道具/`、`风格/`），统一使用 6 类稳定 ID（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`）。
- 角色三视图、场景图、道具图、风格图及变体参考图直接存放在对应对象目录内（无 `_媒体/` 子目录）；顶层 `02_世界设定/00_设定总表.md` 由 `content assemble` 自动汇总生成（只读，严禁手改）。
- 输出可供后续分镜和提示词复用的视觉母本与“一图一标记”引用约定。

### Step 3：分镜

- 面向人类审阅和下游执行，正文唯一事实源在项目 `03_分镜与镜头/`（按 `场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` 存放 `00_镜头-NNN[_短标题].md` 与 `分镜-NN.md`，顶层维护 `00_镜头总表.md` 与 `01_分镜总表.md`；也支持 `workflow.single_file_shot: true` 可选单镜单文件模式）。
- 允许保留简短叙事作用，但主描述必须立足可见事实；单镜默认软上限 15 秒、常规创作上限 30 秒（显式配置 `platforms.video.max_shot_seconds` 最高允许 120 秒），内含 1–6 个分镜，关键帧使用四级标题 `#### 关键帧 NN` 且整镜连续编号。
- 已拆帧镜头必须明确写出帧级稳定状态映射；正文中的 `[@显示名](ref:实体编号)` 双向实体引用在修改时须保留 `(ref:...)` 稳定编号。

### Step 4：图片提示词

- 面向图像模型，不面向项目维护者的内部脑补；正文必须是纯画面事实、单画面稳定状态、自足可生图。
- 关键帧提示词源正文写在 `03_分镜与镜头/` 对应分镜文件的关键帧区块中，由 `content assemble` 统一汇总到顶层只读总单 `04_关键帧生成/00_图片发片提示词总单.md`（不生成逐镜 `.md` 文件，严禁直接手改总单）。
- 过程关键帧图片直接存放在对称三级目录 `04_关键帧生成/<场>/<组>/<镜>/`（无 `_媒体/`）；关键帧策略由 `workflow.keyframe_mode`（`all` / `on_demand` / `skip`）控制；默认生图模型由项目初始化时记录的 `platforms.image.default` 决定。

### Step 5：视频提示词

- 面向视频模型，按动作链组织连续段落；默认消费 Step 4 的 `可复制提示词`（或在 `on_demand` / `skip` 模式下走多图参考直驱）。
- 整镜视频提示词由 `03_分镜与镜头/` 的镜头汇总人工区块与各分镜片段按序拼装，并由 `content assemble` 统一汇总到顶层只读总单 `05_视频生成/00_视频发片提示词总单.md`（不生成逐镜 `.md` 文件，严禁直接手改总单）。
- 过程镜头视频直接存放在对称三级目录 `05_视频生成/<场>/<组>/<镜>/`（无 `_媒体/`）；视频尾帧衔接帧专用槽位为 `05_视频生成/_衔接帧/`（`@名称衔接帧`）。

### Step 6：生产清单

- 汇总执行任务、缺口、锁版顺序和协作文档；后期包装物料放 `06_执行计划/包装物料/`，`06_执行计划/03_剪映后期剪辑清单.md` 由 `content assemble` 自动生成维护。
- 可选扩展重复主体治理、锚点统筹和总负责人锁版清单。
- 若进入多人图片或视频执行，优先按连续场景或连续镜头范围分配，并记录执行人、覆盖范围、总量、样张状态与批量放行状态。

### Step 7：发布物料

- 把 Step 1 故事内核与 Step 3 分镜高光转成各平台可发布的文字物料。
- 输出发布总表、标题、简介正文、话题标签与封面文案，每类按平台分区块。
- 只做物料生产，不登记发布后的平台状态。

## 4. Step 3 / Step 4 分工

Step 3 服务“给人理解”。
它可以保留简洁的叙事作用说明，但不能把主题解释、心理判断或作者辩护当成主描述。

Step 4 服务“给模型看”。
它必须把时代、空间、主体、动作瞬间、前中后景、光线、关键物件和禁止偏移直接写出来，不依赖剧情上下文、内部代号或前文继承。

Step 3 与 Step 4/5 必须帧级对齐：

- Step 3 总表（`03_分镜与镜头/00_镜头总表.md`、`01_分镜总表.md`）
- Step 3 镜头汇总与分镜源文件（`03_分镜与镜头/.../00_镜头-NNN[_短标题].md`、`分镜-NN.md`）
- Step 4 发片总单中的关键帧区块（`04_关键帧生成/00_图片发片提示词总单.md`，无逐镜 `.md`）
- Step 5 发片总单中的整镜动作链区块与参考继承（`05_视频生成/00_视频发片提示词总单.md`，无逐镜 `.md`）

这四层都必须指向同一个稳定状态，改画面事实须回到 `03_分镜与镜头/` 修改并重跑 `content assemble`，不允许互相漂移。

## 5. Step 4 / Step 5 固定交付合同

Step 4 与 Step 5 的正式维护对象默认是 Markdown 交付层，以 `03_分镜与镜头/` 为唯一正文事实源，经 `content assemble` 投影至两份顶层只读发片提示词总单。
除非某个项目另行显式设计，否则母包不默认引入额外中间格式或自定义脚本流水线。

`04_关键帧生成/00_图片发片提示词总单.md` 中的每个正式关键帧发片区块固定包含：

- `快速导读`
- `中文完整版本`
- `可复制提示词`

`05_视频生成/00_视频发片提示词总单.md` 中的每个正式镜头发片区块固定依次包含 `元信息`、`可复制提示词`、`负面约束`、`平台执行设置`、`参考素材映射`。

`content assemble` 另行在发片区块末尾维护只读的 `媒体预览`（以及 Step 5 的 `画布执行卡`、`自检`）：有真实文件时写相对路径预览，没有时写文字占位；它们不是新的事实源，也不计入上述合同区块。严禁直接手改自动只读总单。

正文写法固定为：

- `快速导读` 只写纯视觉事实。
- 中文正文写成 1 到 2 段连续自然语言，末尾单列 `避免:`
- 可复制提示词与中文完整版本保持同一画面事实，末尾单列 `避免:`

Step 5 继续默认消费 Step 4 的 `可复制提示词`（`on_demand` / `skip` 模式下允许无独立关键帧的多图参考直驱），不直接消费任何中间格式。

## 6. 通用锚点能力

锚点体系上升为母包通用能力，但不带项目专属编号。
推荐按以下层次组织：

- 主人物锚点
- 主空间锚点
- 三视图人物标准板
- 二级一致性锚点
- 器物、手部或组合动作锚点
- 实拍标准图优先对象

通用生产策略：

- 现代高几何精度对象优先使用实拍标准图。
- 历史线或风格化对象，可按需要扩展 AI 锚点。
- 锚点只服务一致性，不替代单张关键帧 prompt 的自足描述。

## 7. 全局硬门槛

以下问题在母包中视为硬失败：

- 对外交付层正文或标题出现项目内部代号。
- Step 4 正文出现心理词、导演解释、上下文依赖或模板残句。
- 单个 Step 4 关键帧提示词区块同时混写两个不可兼容的稳定状态。
- Step 3 总表、镜头/分镜源文件与 Step 4/5 汇总发片区块互相对不上。
- 直接手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），或在修改正文时剥离 `[@显示名](ref:实体编号)` 稳定编号。
- 用“同上”“参考前文”“模型应自行理解剧情”之类偷继承写法代替可见事实。
- 把阶段性统计数字误写成母包固定规则。

## 8. 桌面端协作、集中推审与手工锁定边界

- **集中推审与结构化返修回路（D60 / D65 / D67）**：新建项目已自动建立 `.avw/review-baseline/`；若接手尚无基线的老项目，须在改稿**之前**先执行 `ai-video-workflow review baseline-init --project <path>`（严禁改稿后再建基线导致首轮漏审）。外部智能体在改稿与推审前后可按需调用 12 项只读 MCP 工具（含 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）与 12 项静态只读资源辅助自查；修改正式步骤源文件后，依次执行 `ai-video-workflow content assemble --project <path>` → `ai-video-workflow verify --project <path> --ide <id>` → `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（若同时处理了返修工单，可附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push`）将待审批次推送至 `.avw/review-queue/`；若导演在桌面端发起「提修改」，外部智能体应通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / `ai-video-workflow://review/annotations` 或受管投影 `文档/智能体工作区/待返修批注.md` 读取工单，按批注修订后携带 `--resolves` 重推核销。
- **桌面端手工锁定边界（`.avw/shot-overrides.json`）**：导演在桌面端提示词工作台手工修改并锁定的关键帧/视频发片提示词（以及跳过关键帧、参考顺序等工作台覆写）保存在 `.avw/shot-overrides.json`。该文件属桌面端状态文件，外部智能体**严禁直接修改、覆写或删除**。当外部智能体修改 `03_分镜与镜头/` 后，重跑 `content assemble` 仍会保留桌面端已锁定的发片提示词（不会静默覆盖导演锁定稿），外部智能体须留意 CLI 与 MCP 返回的锁定提示，并在推审摘要中如实说明，由导演在桌面端核对合并或解锁。
- **外部参考收编、素材留痕与即梦跨端共享**：外部参考图片、视频与文档通过 `ai-video-workflow ref ingest` / `ref list` 按 SHA-256 去重收编并同步至 `.avw/references.json`（图片/视频入 `assets/library/references/`，参考文档开启 Step 0 入 `00_前期研究/_资料库/SRC-xxxx/`、未开启入 `assets/library/docs/DOC-xxxx/`）；外部生成或手动下载的正式图片/视频通过 `ai-video-workflow media ingest`（支持 `--platform`/`--model`/`--prompt`/`--note`/`--source-url` 与 `--target reference`）或 `media import-batch`（支持 `--category style` 与 `--skip-duplicates`）收编进对应对象目录或对称三级镜头目录（无 `_媒体/`）与 `素材记录/`，不要直接堆放在 `outputs/`；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `ai-video-workflow dreamina status|bind|unbind|lookup-upload|record-upload` 或只读 MCP `get_dreamina_status` 跨端共享。

## 9. Step 6 可选协作文档

Step 6 的核心执行文档默认包括：

- 生产总控表
- 图片生成执行单
- 视频生成执行单

以下模板属于推荐增强能力，不是每个项目必填：

- 图片生成参考统筹单
- 总负责人锁版清单
- 重复主体与锚点建议清单

它们用于处理高复用主体、锚点分发、锁版顺序和执行协同问题。

## 10. 维护规则

- `packs/official-ai-video/` 是母版源。
- 创作项目中的 `.codex/ai-video-workflow/` 是按固定映射同步的运行镜像（见 2.4）。
- 创作项目中的 `.codex/skills/` 是 Codex 的 skill 运行入口。
- 任何规则、模板、索引、生成模型口径、skill 打包接口或质量门槛改动后，相关项目都应运行 `ai-video-workflow sync` 同步镜像。
- 若某项目确需引入结构化中间层，必须在项目级另行设计，不能作为母包默认。
- 包内和项目内文档之间的跳转、链接与相互引用，统一使用相对路径。

## 11. 文档链接规则

- 只要文档里需要跳转到另一份文档，必须写成相对路径。
- 若使用 Markdown 链接，链接目标必须是相对路径。
- 不使用绝对路径、盘符路径、`file://`、`vscode://` 或其他 IDE 专属 URI。
- 不把“见某文档”“见上一份文件”当成可追踪引用；应附上明确的相对路径。

## 12. 推荐阅读顺序

1. 先读本文件。
2. 再读 `packs/official-ai-video/workflow/workflow-spec.md`。
3. 再读 `packs/official-ai-video/workflow/quality-gates.md`。
4. 然后按任务进入对应 `packs/official-ai-video/skills-longform/` 长文源。
5. 若要对接具体 IDE 的 skill 入口，再读对应 `packs/official-ai-video/skills/`。
6. 需要新建文档时再读 `packs/official-ai-video/templates/` 与模板索引。
