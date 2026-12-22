# 03 分步契约

每个真实存在的 Step 一节，共 10 项要素。**本文件是地图不是规范**：结构约束只摘录关键项，完整正文以 `packs/official-ai-video/workflow/workflow-spec.md` 与 `packs/official-ai-video/workflow/quality-gates.md` 为准。分步用户文档：[../zh/workflow/step-00-research.md](../zh/workflow/step-00-research.md) ~ [../zh/workflow/step-07-publish-materials.md](../zh/workflow/step-07-publish-materials.md)。

验证命令统一写在各步"验证"小节，命令形态为 `ai-video-workflow <cmd> --project <path>`（等价于 `node apps/cli/dist/index.js <cmd>`，需先 `pnpm build`）。`verify --step N` 表示"项目当前只进行到第 N 步"。

---

## Step 0 前期研究（skill：film-researcher）

- **目标**：建立可追溯资料库，输出研究总览、资料索引、摘录卡片、主题归纳、创作简报。
- **上游输入**：真实题材、现实原型、新闻、采访、历史资料、评论样本、视觉依据。
- **允许读取**：`00_前期研究/` 全部；研究归档命令 `research ingest / inbox` 管理的本地资料。
- **产出文件**：`00_前期研究/00_研究总览.md`、`01_资料索引.md`、`02_摘录卡片.md`、`03_主题归纳.md`、`04_创作简报.md`；来源卡 `SRC-xxxx`（默认跟踪 metadata.json、source-card.md、匿名 comment-sample.md）。
- **结构约束**：关键现实事实、真实人物/场景/年代/视觉细节必须标 `SRC-xxxx`；区分已验证事实/合理推断/创作改编；不写 cookie、token、账号、手机号、私信、浏览器登录态；评论样本默认小样本匿名化。
- **用户审核点**：创作简报的"事实/推断/改编"三分是否成立；题材改编边界。
- **修改后回流**：来源变更 → 更新来源卡与资料索引 → 检查 Step 1 故事内核引用的简报事实是否漂移。
- **下游依赖**：Step 1 只继承 `04_创作简报.md` 中已标来源的关键事实与明确改编边界。
- **验证**：`verify --step 0`；`research inbox --project <path>` 查看待处理来源。
- **常见失败**：无来源内容伪装成事实；隐私/平台边界违规；越级写故事内核或分镜。
- **禁改项**：不得把研究层推断直接写成 Step 1 确定事实；raw 捕获与媒体文件不入库、不进 Obsidian 投影。
- **桌面端扩展（已签核 `D58`/`D59`）**：支持在 Step 0 导入外部参考原图（落盘至 `assets/library/references/`，可选绑定来源编号 `SRC-xxxx` 与出处备注；原图与原始捕获不写进 `.md` 或 Obsidian 投影）；支持右侧助手聊天随手拖入或系统原生选框直读外部文字文档与图片（按 `D59` 仅限只读，外部正文与元信息送模前包裹 `<untrusted_content>`）。

## Step 1 策划（skill：film-planner）

- **目标**：建立故事、视觉与生产基线。
- **上游输入**：用户意图；启用 Step 0 时继承 `00_前期研究/04_创作简报.md`。
- **允许读取**：Step 0 产物；项目约束。
- **产出文件**：`01_概念策划/00_决策记录.md`（Step 1 决策事实源）、`01_概念策划/故事内核.md`（含资产清单：角色/场景/结构锚点/色彩纪律/防混淆判据）、原始剧本、约束条件。
- **结构约束**：动笔前先完成决策访谈——P0 决策未全部确认或未获用户委托前，不写故事内核与剧本正文；未确认判断标 `[assumption]` 并登记决策记录。资产清单是下游总开关；不越级写设定、分镜、提示词、执行清单。
- **用户审核点**：决策记录的 P0 决策是否逐条确认；故事内核与结构锚点是否成立——这是全流程最重要的确认点之一。
- **修改后回流**：按 [02-workflow-map.md](./02-workflow-map.md) §4 传播表联动 Step 2-6；先做影响分析并回报。
- **下游依赖**：Step 2 继承 Step 1；Step 3 继承 Step 1+2；Step 7 只读消费故事内核。
- **验证**：`verify --step 1`。
- **常见失败**：跳过访谈直接写故事内核；正文残留 `[assumption]` 未处理；越级写设定/分镜；改动后未通知下游重查。
- **禁改项**：不与 Step 0 已确认事实冲突（启用时）。

## Step 2 设定（skill：film-setter）

- **目标**：建立角色母本与场景母本（可复用视觉基础与一致性锚点）。
- **上游输入**：Step 1。
- **允许读取**：Step 1 产物；锚点体系说明（workflow-spec.md §8）。
- **产出文件（D64 单实体一目录）**：`02_世界设定/00_设定总表.md`（由 `content assemble` 自动生成的只读索引）+ `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md`。
- **结构约束**：单实体文件使用一级标题 `# <对象名>` 作为实体名称，保留稳定 ID（`chr-`/`scn-`/`prop-`/`sty-`）；子状态/子角度使用 `## 状态：<名称>` / `## 角度：<名称>`（配 `sta-`/`ang-` ID）。主角色声明 `主角色：是` + `@<角色名>三视图`；特殊场景声明 `@<场景名>场景图`；标题与引用名一致。全部参考图（含子状态/子角度变体图）直接存放在主对象目录 `02_世界设定/<类别>/<主对象名>/` 内，不再包裹 `_媒体/` 子目录。
- **用户审核点**：角色/场景清单与 Step 1 资产清单对齐；三视图/场景图锚点选择。
- **修改后回流**：换人/改设定 → 按 `docs/zh/workflow/impact-analysis.md` 排查 Step 3 镜头卡参考资产要求、Step 4/5 的 @ 引用与已写事实。
- **下游依赖**：Step 3、4、5 的参考资产继承令牌来自本步。
- **验证**：`verify --step 2`。
- **常见失败**：段落嵌套导致校验器匹配不到锚点声明；引用名与段落标题不一致。
- **禁改项**：不拆镜头、不写最终 prompt；基础 CLI 默认沿用 `@xx三视图` / `@xx场景图` 口径。
- **桌面端扩展（已签核 `D54`/`D56`/`D58`/`D59`）**：
  - 锚点体系与正文存盘扩展支持 6 类设定实体（`chr-` 角色、`scn-` 场景、`sta-` 人物状态、`ang-` 场景角度、`prop-` 道具、`sty-` 风格），正文采用二合一格式 `[@显示名](ref:实体编号)`（界面渲染可点击定位胶囊、改名按 ID 零误伤、Obsidian 导出转 `[[显示名]]`、送生图/生视频前剥除 `(ref:...)`）；
  - 支持用户自带外部图点击「设为定妆」（校验真文件存在性、文件头与 `sha256` 后直写 `accepted`，0 生成额度免二审，封堵无文件替身）；挂载参考垫图时支持 6 大意图标签（含人物造型细分 `仅五官` / `含全身穿搭`）与三档强度、不毁原图局部裁切（物理子图落 `.avw/cache/crops/`）；候选图支持就地 `当作垫图`、`收进图库`（落 `assets/library/drafts/`）及由左侧「自由创作台」一键 `指派设定` 直采定稿。

## Step 3 分镜（skill：film-storyboarder）

- **目标**：面向人类审阅与下游执行的镜头结构。
- **上游输入**：Step 1 + Step 2。
- **允许读取**：Step 1/2 产物；镜头组-分镜粒度合同（workflow-spec.md §3.1）。
- **产出文件（D64 `03_分镜与镜头/`）**：`03_分镜与镜头/` 为 Step 3–5 唯一正文事实源——`03_分镜与镜头/00_镜头总表.md`（一行一镜）、`03_分镜与镜头/01_分镜总表.md`（一行一分镜）、`03_分镜与镜头/场-XXX_<场名>/00_场总览.md`、`03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/00_镜头组总览.md`、`03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/00_镜头-NNN[_短标题].md`（镜头汇总：镜头级公共信息 + 人工公共区块 + 自动只读区块 `完整视频提示词预览`）与 `分镜-NN.md`（单分镜：本段正文 + 关键帧区块 + 视频提示词片段）。不再创建空的 `03_分镜脚本/` 或独立 `00_内容树索引.md`。
- **D64 约束**：镜头身份＝`镜头-NNN` 编号（稳定），目录名带短标题 `镜头-NNN_<镜头短标题>`，短标题取自 H1 标题冒号后的文字，可改不丢身份；读取端兼容裸编号 `镜头-001`；分镜数＝`分镜-NN.md` 文件数，0—6 连续；关键帧写在各分镜的 `#### 关键帧 NN` 区块里（整镜连续编号，上限 `min(4, max(分镜数, 1))`）；整镜视频提示词由各分镜「视频提示词正文片段」与镜头汇总公共区块按序号拼装并写入只读自动区块 `<!-- avw:auto:start name=完整视频提示词预览 -->`。段时长写在各分镜第一节「分镜时长」项，1—30 整数秒，整镜合计不超过配置上限（`platforms.video.max_shot_seconds`，默认 15s / 可配 30s）。旧项目迁入 `已迁移/` 只读快照后不参与当前检查。
- **结构约束**：镜头编号项目内全局唯一；分镜从 1 连续编号且 ≤6，须为独立 `### 分镜 N` 标题段落；镜头卡必须列出参考资产要求（至少一个 `@xx三视图`/`@xx场景图`，若涉及）；已拆帧镜头写帧级状态映射；必须链接全部已选 Step 4 关键帧。
- **用户审核点**：镜头组划分、镜头取舍、帧级映射——下游执行的总依据。
- **修改后回流**：改 Step 3 → 检查 Step 4 关键时刻/构图、Step 5 镜头段数量与时长配比、Step 6 执行行。
- **下游依赖**：Step 4 逐关键帧、Step 5 逐镜、Step 6 执行映射。
- **验证**：`verify --step 3`。**预期中间态**：Step 4 尚未创建时全量 verify 会报 `invalid-keyframe-mapping` / `broken-step3-step4-link`，用 `--step 3` 校验即可（`docs/zh/quickstart/verify-and-iterate.md`）。
- **常见失败**：镜头卡混写两个镜头目标；心理判断代替可拍内容；拆帧后帧级映射缺失；与 Step 4 稳定状态不一致。
- **禁改项**：不用主题证明/心理判断/作者解释当主描述；标题与总表摘要不用内部代号。
- **桌面端与清理扩展（已签核 `D54`/`D56`/`D57`）**：正文 `@` 引用存盘采用 `[@显示名](ref:实体编号)`（覆盖 6 类设定及 `shot-`/`scene-`）；补齐 CLI 与桌面单镜合计时长 `<= 30` 秒硬校验（消除 99 秒遗留漏洞，仅当超过所选视频模型单段上限时提前黄灯预警）；彻底废止运行时 `legacy` 旧格式分支、在线旧项目迁移升级器与 `content migrate` 命令，统一只认 `project.config.yaml` 中 `formatVersion: 1` 规范项目格式。

## Step 4 图片提示词（skill：film-image-prompter）

- **目标**：面向图像模型的自足单画面 prompt。
- **上游输入**：Step 2 + Step 3。
- **允许读取**：Step 2/3 产物；项目默认生图模型口径（midjourney 项目另见 `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`）。
- **产出文件（D64 顶层发片总单）**：`04_关键帧生成/00_图片发片提示词总单.md`（由 `content assemble` 自动生成，不设逐镜 `.md` 文件）。每个发片区块对应 1 个关键帧＝1 个稳定画面状态（关键帧默认 1 张，必要时增加，但不得多于本镜分镜数且不超过 4 张；不绑定首帧/尾帧；按需关键帧模式由 `workflow.keyframe_mode` 控制）。
- **生成与媒体目录规则**：发片总单由 `03_分镜与镜头/` 的分镜关键帧区块（叠加桌面端 `.avw/shot-overrides.json` 临时改写与锁定）自动生成，正文只在 `03_分镜与镜头/`（或桌面端覆写文件）维护；手改总单自动区块后重跑 `content assemble`（必要时 `--force`）可刷新。三区块合同（快速导读／中文完整版本／可复制提示词）与模型执行参数要求（区块名沿用 `平台执行参数`）不因汇总为总单削减。关键帧图片直接存放在对称三级目录 `04_关键帧生成/<场目录>/<镜头组目录>/<镜头目录>/`，无 `_媒体/`，也不写进 `outputs/`。`content assemble` 在各区块末尾维护只读媒体预览（有真实文件写相对预览，无素材写文字占位；不计入三区块合同，也不是素材事实源）。
- **结构约束（文件合同，机器✅检查覆盖结构部分）**：固定三区块 `快速导读` / `中文完整版本` / `可复制提示词`；中文完整版本与可复制提示词独立重建同一稳定画面、末尾单列 `避免:`；中文完整版本去避免段后 ≥180 字（midjourney 项目机器✅）；必须携带 Step 3 声明的全部参考资产。模型差异（区块名沿用 `平台执行参数`；规范正文见 `packs/official-ai-video/workflow/quality-gates.md` §4.6，均为机器✅）：**midjourney** 项目需 `## 平台执行参数`（`--v 8.2`、`--ar`、`--style raw`；可复制提示词为英文且 ≤1024 字符；禁 `--cref`/`--cw`/`--q`/`::`；stylize 0-1000）；**gpt-image-2** 项目同样需 `## 平台执行参数`（须含 `平台：gpt-image-2` 与 `LibTV 模型：lib-image-2`——同一生成模型的历史命名标注与执行渠道侧别名；可复制提示词为中文自然语言，不得使用 Midjourney 参数；verify 错误码 `missing-step4-gpt-image-2-platform-setting` / `invalid-step4-gpt-image-2-copyable-language` / `invalid-step4-gpt-image-2-parameter`）。gpt-image-2 项目若启用精修分支，可在发片区块末尾可选追加 `精修配置` 与 `精修负面约束`（精修指令本身动态生成，不预写进 Step 4，见 `packs/official-ai-video/templates/04_关键帧生成/00_图片发片提示词总单.md`）。
- **用户审核点**：画面完整性（时代、空间、主体、动作瞬间、前中后景、光线、关键物件、禁止偏移）；中英文语义对齐（人工👤）。
- **修改后回流**：改关键帧 → 检查 Step 5 继承事实与负面约束、Step 6 图片执行单。
- **下游依赖**：Step 5 默认消费本步 `可复制提示词`；LibTV 关键帧节点源自本步。
- **验证**：`verify --step 4`；LibTV 场景关键帧需人工审阅（`libtv review`）与通过（`libtv approve`），需要精修时走 `libtv refine`（触发真实生成，属额度类确认点，见 [02-workflow-map.md](./02-workflow-map.md) §7）。
- **常见失败**：心理词/导演解释/上下文依赖/模板残句；混写两个稳定状态；可复制版缩水成短摘要；"同上"式偷继承。
- **禁改项**：文件合同三区块不可增删改名；不用内部代号；平台执行参数不记录密钥、账号、绝对路径。
- **桌面端扩展（已签核 `D54`–`D59`）**：
  - 关键帧 `1..4` 全部平等参与状态汇总与向 Step 5 的参考顺序同步；文件头记录内容指纹与上游起点指纹，实行「自动跟随 / 手工润色受保护 / 上游已改待核对合并」三态防覆盖保护；
  - 接入 65 模型统一只读能力目录（26 生图 + 39 生视频），支持本地参考图上下限校验与多参考图混排（含系统设定图与 `assets/library/{references,drafts}/`）；切往参考上限更低的模型前若已超限则弹窗阻断引导移除多余参考图后再确认切换；
  - 候选图支持就地 `当作垫图`、`收进图库` 及从左侧「自由创作台」一键指派关键帧定稿。

## Step 5 视频提示词（skill：film-video-prompter）

- **目标**：面向视频模型的连续动作段（一次视频生成任务）。
- **上游输入**：Step 3 + Step 4（必要时回读 Step 2）。
- **允许读取**：Step 2/3/4 产物；Seedance 合同（workflow-spec.md §3.2）。
- **产出文件（D64 顶层发片总单）**：`05_视频生成/00_视频发片提示词总单.md`（由 `content assemble` 自动生成，不设逐镜 `.md` 文件）。每个镜头发片区块承载 1 镜＝1 核心动作链（默认 ≤15 秒，支持 `platforms.video.max_shot_seconds` 配置至如 `30` 秒；只承载 1 镜，放宽到 2 镜须用户显式授权且同空间同目标无跳变）。
- **生成与媒体目录规则**：发片总单由 `03_分镜与镜头/` 各分镜「视频提示词正文片段」与镜头汇总人工区块按序号拼装（叠加桌面端 `.avw/shot-overrides.json` 临时改写与锁定），来源链接回指 `../03_分镜与镜头/...`，关键帧引用指向 `../04_关键帧生成/00_图片发片提示词总单.md` 对应锚点；其可复制提示词必须与 `03_分镜与镜头/.../00_镜头-NNN[_短标题].md` 的 `完整视频提示词预览` 自动区块逐字一致（叠加覆写除外）。五区块合同、只读 `画布执行卡` 与「无配乐、无字幕」照旧。镜头视频直接落在对称三级目录 `05_视频生成/<场目录>/<镜头组目录>/<镜头目录>/`，尾帧衔接帧落在 `05_视频生成/_衔接帧/`，均无 `_媒体/`，不写进 `outputs/`。
- **结构约束（五区块合同）**：`元信息` / `可复制提示词` / `负面约束` / `平台执行设置` / `参考素材映射`（`workflow-spec.md §3.2`）。可复制提示词按素材与主体绑定、总体生成任务、镜头1-6、全局视听风格四段组织；每个镜头段按景别视角、运镜、主体动作与可见情绪、环境变化、同步声音/台词编排；`镜头N：` 段数与 Step 3 分镜数一致（上限 6），若段落顺序与 Step 3 分镜编号不一致，以 Step 3 分镜编号为准、Step 5 视为待修正；全局收束显式"无配乐、无字幕"；平台执行设置（区块名沿用历史命名）写清默认生视频模型、输入方式、开场参考、时长上限、画幅、负面约束；Seedance 项目支持 `Seedance 2.0 / 2.5` + 全能参考模式（非 seedance 模型不要求这两个标记，但须写默认生视频模型名）；禁止写入生图模型参数（`--v 8.2`、`--ar`、`--style raw`、`--stylize`）。
- **用户审核点**：动作链连续性；关键连续性事实是否在本文件重述（不靠"沿用上一张图"）。
- **修改后回流**：改 Step 5 → 检查 Step 6 视频执行单、阻塞项、放行状态。
- **下游依赖**：Step 6 视频执行计划必须继承本步平台执行设置，不得重新选择模型或渠道、另定时长/画幅/输入方式；LibTV video 节点与上传顺序契约源自本步。
- **验证**：`verify --step 5`；LibTV 侧 `libtv verify-order --project <path>`。
- **常见失败**：多动作高潮硬塞一个文件；不重述关键连续性变量；遗漏 Step 4 已携带的 `@三视图`/`@场景图`；只写动作链不写平台执行设置。
- **禁改项**：不把视频提示词写成重新生图提示词；平台执行设置不含密钥、账号、绝对路径、供应商私有缓存。
- **桌面端扩展（已签核 `D54`–`D59`）**：
  - 同 Step 4 实行文件头指纹「自动跟随 / 手工润色受保护 / 上游已改待核对合并」三态保护；四大区块之间空一行（`\n\n`）、分镜动作行单换行（`\n`）紧凑排列，「正文附带各段时长」顶栏开关默认关闭且不反写 Step 3；统一命名「全片默认风格限制」；
  - 默认拦截 Step 4 关键帧尚未全部 `accepted` 的镜头（仅 0 关键帧或显式勾选跳过直生留痕时放行）；参考队列默认将关键帧 `01..04`、设定图与外部参考图平等混排可自由调序，仅在显式选择 `frames2video` 模式时锁定首尾帧槽位（修正原型错拼 `"first_last"`）；提交前统一校验 `.avw/libtv/order-contracts.json` 与 `.avw/libtv/asset-cache.json`（按送模文件 `sha256` 复用远端上传地址）。

## Step 6 成片排列与导出 / 生产清单（skill：film-producer）

- **目标**：桌面应用主流程第 6 步统一承载「成片排列与导出」（零视频画面转场，视频与静图段一律首尾直接衔接，默认 24 帧且严格对齐项目全局配置 `project.config.yaml`）；命令行侧保留 `06_执行计划/` 生产总控与执行计划系统（人类控制面），不是松散清单（`packs/official-ai-video/workflow/execution-mode.md`）。首版桌面端暂不上线「配音与音乐」功能与入口。
- **上游输入**：已启用上游步骤的正式完成态。
- **允许读取**：Step 0-5 产物（只读消费，不重写）。
- **产出文件**：`06_执行计划/00_执行计划.md`（人类控制面）、`01_图片执行计划.md`、`02_视频执行计划.md`；可选增强：图片生成参考统筹单、总负责人锁版清单、重复主体与锚点建议清单（模板见 `packs/official-ai-video/templates/06_执行计划/`）。
- **结构约束**：执行项可追溯到 Step 3 镜头卡 / Step 4 关键帧文件 / Step 5 视频文件；多人协作写清执行人、覆盖范围、预计数量、样张状态、批量放行状态、回传位置；视频执行计划继承 Step 5 平台执行设置；全部链接相对路径。
- **用户审核点**：锁版顺序、放行条件、缺口与阻塞是否如实暴露。
- **修改后回流**：通常不反写上游；发现创作问题回报对应上游步骤。
- **下游依赖**：多人执行分发、LibTV 执行、发布前状态核对（Step 7 不得把未锁版/未放行镜头当"已成片"宣传）。
- **验证**：全量 `verify`（Step 6 文件是 required-files 必查项）；`deviation list` 查看已登记偏离。
- **常见失败**：只给清单不暴露缺口；偷改上游正文；协作字段缺失。
- **禁改项**：不重写上游创作正文；不重新选择模型或渠道、另定时长、画幅、输入方式。
- **成片排列区域（本项目扩展，2026-10-10 落笔）**：
  - **职责与边界**：Step 6 面板额外承载「成片排列」——镜头在成片中的顺序与每一次使用（一条使用记录＝引用哪个镜头、所用素材的起止区间、在成片中的位置顺序、可选备注）。操作面（排列、预览、导出入口）在本步；排列数据属于项目层，各面板共用。
  - **不落成项目内文件**：成片排列不产生 `06_执行计划/` 下的文件，本步产出清单仍为上方 3 份；需要文件形态的顺序时用导出目录里的 `成片顺序.md`（导出那一刻的快照，之后不追踪）。
  - **关键行为**：排列以「使用记录」为单位，同一镜头素材可有多条、镜头与素材只有一份；未生成视频的镜头可先排入并显示为未生成，导出前把关时列入缺失清单；导出侧提供「打包素材文件夹」与「生成剪映草稿」两类出口，导出入口在本步的导出区，导出前做素材体检、剪映运行状态、目标目录同名冲突三件把关；导出物自包含、是导出那一刻的快照。
  - **交互细则不在本契约**：界面交互与文案细则（时间线/表格形态、播放头与连播、未就绪行显示、导出结果页两句等）以已确认的产品决策编号 D-241／D-294／D-320／D-329／D-342／D-347／D-357／D-361／D-362／D-363 为准；对应过程记录属于本地资料，不随公开候选文档分发。
  - **待实机验证**：剪映草稿相关的写入口径（草稿根目录探测、剪映运行状态拦截、草稿目录内素材按项目结构嵌套）依据桌面研究，尚未实机验证，属内部推断，回退标准以实测为准——见该记录 D-338／D-339／D-342／D-368。
- **桌面端最新定案补充（已签核 `D54`/`D56`–`D59`，取代原 `顺序表草稿.json` 与独立 `delivery` 入口）**：
  - **存储收拢**：成片排列统一持久化至 `<项目根>/.avw/sequence.json`（v2，按 `usageId` 实例支持同镜闪回多次复用、独立头尾裁切、`availableDurationSnapshot`、双语结构化字幕轨及 60 步「时间线＋字幕」联合撤销栈），废除双层确认弹窗与旧 `顺序表草稿.json`，仍与 CLI `06_执行计划/00_粗剪顺序表.md` 互不读写；支持将左侧「自由创作台」生成的独立视频片段拖入时间线；
  - **三条零转场导出路线（落盘 `<项目根>/导出/` 新建快照目录、全相对路径、缺片不拦并在回执写明缺口）**：① 跨平台通用剪辑包（同步输出 `.otio` + FCP 7 XML + 双语 `.srt`/自适应 `.ass` + 编号素材包）；② 内置自建 CI 精简纯 LGPL 共享库版 `FFmpeg` 离线直出 MP4（默认硬压双语字幕、可取消勾选，首选系统硬件加速 Windows `h264_mf`、保底思科官方原版 `libopenh264` ＋ 随包开源中文字体，并在设置页保留可选「手动指认外部 FFmpeg」高级入口）；③ Windows 剪映草稿可选通道（需脱敏个人路径与取消跟踪预编译成品）。

## Step 7 发布物料（skill：film-publisher）

- **目标**：成片发布阶段的各平台文字物料生产。
- **上游输入**：Step 1 故事内核 + Step 3 分镜高光（只读；必要时回读 Step 2）。**不读取成片排列，也不检查成片排列是否已完成**——成片排列在 Step 6，本步不建立对它的依赖、不接收它的变更通知、不做「成片是否定稿」的核对（依据已确认的产品决策 D-344，取代此前的 D-306）。
- **允许读取**：Step 1/2/3 产物；发布平台规格以 `00_发布总表.md` 为准。
- **产出文件**：`07_发布物料/00_发布总表.md`、`01_标题.md`、`02_简介正文.md`、`03_话题标签.md`、`04_封面文案.md`，每类按平台分区块。
- **结构约束**：每份物料含 `来源亮点`、按平台分的 `## 平台名` 区块、末尾 `避免:`（机器✅）；覆盖平台默认抖音/快手、B站、小红书、视频号、YouTube（机器✅至少一个平台分区）；发布总表含平台清单规格与发布前核对清单（机器✅）；超平台上限须显式标注。
- **用户审核点**：卖点真实性（基于成片实际内容）；平台规格适配。
- **修改后回流**：物料问题改物料本身；上游事实变化（如镜头被删）→ 回上游流程处理后再同步物料。
- **下游依赖**：无（终端步骤）；不登记发布后的平台状态。
- **验证**：全量 `verify`（含 Step 7 结构门槛）。
- **常见失败**：编造成片中不存在的卖点；把未锁版镜头当已成片宣传；把未完成的成片（成片排列尚未定稿）当作已定稿宣传；对外物料出现内部代号。
- **禁改项**：不重写上游创作正文；物料不含平台密钥、账号、绝对路径。
- **桌面端扩展（已签核 `D54`/`D56`）**：
  - 本步完全独立消费 Step 1–3，不读 Step 6 `.avw/sequence.json`；「管理发布平台」中「抖音」与「快手」拆分为两个独立开关（支持一键 `同抖音`）；界面去掉搜索关键词行与常驻右侧预览栏，B 站话题标签拆分为 `主话题 <= 1` 与 `标签 <= 10`；
  - 新增 `07_发布物料/封面素材/`（含 `cover-16x9-master.png`、`cover-3x4-custom.png`、`cover-crop.json` 与 `exports/`）：竖屏封面默认优先复用 16:9 主图弹窗安全裁切（零生成额度，含不导出的安全遮挡框与低分辨率提醒），构图切不下时支持一键专生 3:4 竖版封面；复制前与检查前内部编号防泄漏扫描补全 `sta-`/`ang-`/`prop-`/`sty-`/`group-`/`scene-`/`seg-`。

---

## 桌面端跨步骤文件、路径与运行边界约定（已签核：C-01 至 C-28 ＋ D59）

以下约定已由产品负责人逐项签核确认并记入 [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md)（`D54`–`D59`），为桌面端分阶段施工与 CLI 共用底座的统一路径契约：

### 1. 项目配置、正文格式与历史清理（`C-01`、`C-02`、`C-03`、`C-04`、`C-05`）

- **`C-01` · `project.config.yaml` 与 `schemas/project-config.schema.json`**：新增顶层 `formatVersion: 1`、`minAppVersion: "0.1.0"`；补齐 `aspect_ratio`、`fps: 24`、`image_avoid_words`、`video_style_limit`（全片默认风格限制）、默认图模型 `lib-image-2.6-s` / 视频模型 `star-video2.5`、生成并发范围 `1..6`（默认 `2`）、`workflow.research_step.enabled`（配合新建项目 3 选 1 起手式）；废除 `version === null` 放行。
- **`C-02` · 开发期旧格式与 23 份过渡兼容清理**：彻底删除运行时 `legacy` 旧格式分支、在线旧项目迁移升级器、23 份开发期过渡兼容代码、Obsidian 旧库搬运及旧多对话 v1 迁移；仅留版本号供正式发布后向前升级；遇到不识别的老目录仅零写入拒绝并给出大白话搬迁说明。
- **`C-03` / `C-04` / `C-05` · 跨步正文与导航发布边界**：6 类 `@` 设定采用 `[@显示名](ref:实体编号)` 存盘及 30 秒单镜校验（`C-03`）；Step 4 关键帧 `1..4` 平等＋Step 4/5 手工润色三态防覆盖与排版开关（`C-04`）；桌面导航移除「配音与音乐」入口，第 7 步脱离第 6 步顺序表、抖音/快手独立开关并新增 `07_发布物料/封面素材/` 裁切与防泄漏扫描（`C-05`）。

### 2. 人类可见资产库、项目内自由创作台与成片导出（`C-06`、`C-07`、`C-08`、`C-09` ＋ `D59`）

- **`C-06` · `assets/library/references/` 与 `assets/library/drafts/`**：`references/` 存放创作者导入与聊天转正的外部参考原图（`<refId>_<slug>.<ext>`）；`drafts/` 存放左侧常驻**「自由创作台」**生成的自由图文与视频产物（覆盖参考图多轮洗图、0 参考图纯文字自由生图，以及样片测试/独立空镜/动作迁移/视频编辑/续写等自由生视频，命名 `<draftId>_<slug>.<ext>`，不含音频生成且不做脱离项目的全局创作区）。两者均按 `sha256` 内容去重（多处引用硬盘只存 1 份），纳入 `media-backup.ts` 备份与搬家改写；自由创作台产物受图视分开自动上限与确认卡保护，可一键指派第 2/4/5 步或拖入第 6 步时间线；`MediaCandidateRecord`（`apps/cli/src/lib/media-records.ts`）新增可选 `relativePath?: string` 供 `read-model.ts` 与 `setting-media.ts` 安全解析。
- **`C-07` · 外部图直采、6 大意图、局部裁切与自由创作台交互**：自带图「设为定妆」验真后直接登记 `accepted`（0 额度免二审）；挂载参考垫图支持 6 大意图标签（含人物造型 `仅五官` / `含全身穿搭`）与三档强度、不毁原图局部裁切（物理子图落 `.avw/cache/crops/`）；切往上限更低模型前弹窗阻断引导移除多余图后切换；第 2/4 步候选图支持就地 `当作垫图`/`收进图库`；外部元数据套 `<untrusted_content>`，写实真人脸给一行不阻断轻提醒。
- **`C-08` · `<项目根>/导出/` 与三条零转场导出路线**：废除 `顺序表草稿.json` 双层弹窗，全产品零视频画面转场；导出目录每次新建快照不覆盖，三条路线同步覆盖跨平台剪辑包（`.otio` + FCP 7 XML + `.srt`/`.ass` + 编号素材）、内置纯 LGPL FFmpeg 直出 MP4（默认硬压字幕可取消）与 Windows 剪映草稿可选通道；遇缺片不拦并在回执写明缺口清单。
- **`C-09` · 全相对路径、版本隔离、找回与写盘原子性**：全项目文档与索引一律使用相对于项目根的 POSIX `/` 相对路径（严禁绝对盘符）；实行原图修改版本快照隔离（已定稿步骤锁死当时 `mountedSha256`，未生成槽位可一键更新新版）、原图缺失不崩溃而在素材板按指纹/文件名批量「重连原图」、孤儿图经确认移入系统回收站（`shell.trashItem`）；所有覆盖写统一走 `atomicWriteFile`（同盘 `.tmp` → 媒体容器头校验 → `fsync` → 整份改名）＋统一项目写锁；废除独立草稿箱改为「未保存圆点＋离开拦截＋热退出暂存＋写前轻快照」。

### 3. 单一隐藏系统目录 `.avw/` 完整布局（`C-10`、`C-11`、`C-12`、`C-13`、`C-14`、`C-15`、`C-16` ＋ `D59`）

项目根目录仅保留人类可读的剧本、设定、素材与成片；全部纯机器运行状态统一收拢至 `<项目根>/.avw/`（取代早期分散的 `桌面智能体/`、根 `.libtv/`、`.tmp/content-backup/`）：

- **`C-10` · `.avw/project.lock`**：记录 PID、主机名与每 10 秒心跳（超 30 秒无心跳视为残锁提示接管），配合 Electron `app.requestSingleInstanceLock()`、`powerMonitor` 休眠自愈防止双开覆盖。
- **`C-11` · `.avw/sequence.json`（v2）与 `.avw/media-review.json`**：承载第 6 步成片排列（按 `usageId` 支持闪回与 60 步联合撤销）及人工重看标记事实。
- **`C-12` · `.avw/tasks.jsonl` 与 `.avw/batch-continuations.json`**：防重扣费任务账本（先落盘 `idempotencyKey` 再发请求，覆盖 `submission-uncertain`/`local-save-failed`/`remote-unknown`/`remote-failed` 与已有 `cdnUrl` 零扣费「重新保存」，批内全局停/单条隔离）及批量视频「先做前 2 条」持久化待续做清单。
- **`C-13` · `.avw/conversations/<id>.json`（v4）与 `.avw/proposals/`**：承载 7 类强类型 `MessagePart`、4 大家族富卡片（统一提问决策卡含第 4 项自定义输入与第 3 级仅看分析衔接 / 改动结果卡少处一键批准与多处手风琴逐项批准撤回 / 制作确认与进度卡 / 预览与发布卡）＋ 1 行记忆微条、`turnId+partId+version` 四态生命周期与防双击 `actionToken`（全项目最多 2 路对话并发、异常中断不留灰卡、卡片超时做成设置开关）。
- **`C-14` · `.avw/snapshots/` 与 `.avw/memory/`**：写前轻快照（撤回完整保留聊天）与防污染项目记忆（强绑定提案/直写 ID，拒审/撤回同步清理，只读禁自动写记忆，删镜/改名/冲突自动同步删改并留短期通知恢复钮）。
- **`C-15` · `.avw/references.json`、`.avw/external-refs.json`、`.avw/cache/{attachments,thumbnails,crops}/` 与 `.avw/libtv/{state,asset-cache,order-contracts}.json`**：参考素材主索引（含 `origin`、`sha256`、`dHash`、`cropRect`、血缘及反向指针）、当前项目级「外部只读参考清单」（已于 `D59` 关闭 `Q57`，见下节规则）、聊天临时拖图缓存（单轮限 8 张，支持 `收进图库` 转正）、预览缩略图、非破坏裁切子图、远端上传指纹缓存与双端顺序合同。
- **`C-16` · `.avw/session-events.jsonl` 与脱敏诊断包**：单文件 10MB 自动滚动归档，注册全部真密钥明文黑名单；导出 `avw-diagnostic-YYYYMMDD-HHMM.zip` 前支持预览并死守 5 红线（零密钥、零个人用户名盘符、零剧本设定正文、零聊天原文、100% 剔除 `assets/library/` 与 `.avw/` 全部图片与外部路径原文）。

### 4. AI 受控读取项目外文件边界（`D59` 定案，关闭 `Q57`）

- **默认围栏＋双授权路径**：AI 助手与受控媒体通道默认严守当前打开项目根与 `.avw/`；① 创作者通过聊天拖拽或系统原生文件选框选中的外部文件，当轮直接只读这一具体文件（无需二次弹窗）；② 创作者在聊天打字提及新的外部文件或文件夹路径时，先弹确认卡（右对齐 `<= 4` 字按钮：`拒绝` / `本次允许` / `长期允许`），`长期允许` 写入 `.avw/external-refs.json` 并可在项目设置随时 **`移除`**。
- **不限数量按需检索 ＋ 4 道安全底线**：外部只读参考清单不设文件或文件夹数量上限，支持多层子文件夹按关键词与目录按需检索分段读取；严格遵守：① 永远只读不写不删；② 禁授权整盘根目录、系统目录与用户全局配置目录（如 `AppData`）；③ 检索读取自动跳过 `.env*`/`*.key`/`*.pem`/`.git`/`.ssh`/`.avw`/`node_modules`/可执行二进制，仅放行文本、常见文档与图片白名单；④ 读入内容与元信息统一套 `<untrusted_content>`，严禁将外部绝对路径写进正式 `.md`（外部图片用于分镜须确认拷进 `assets/library/references/`；换机缺失在设置灰显提示重选或移除，不阻断正常创作）。
- **【`D66` 退役说明（2026-12-22）】**：V6 全面转向外置 AI 协作后，原 `.avw/external-refs.json` 外链白名单存储、3 条 `/api/project/external-refs*` 路由与「应用设置 → 外部参考（`extrefs`）」页签已于 **`D66`（2026-12-22）** 瘦身退役（应用设置收拢为 3 页签，不触碰项目内参考素材库 `assets/library/references/`）；「禁止把本机盘符/项目外绝对路径写入正式 `.md`」的搬家防泄露校验独立抽离至 `apps/desktop/src/service/project/external-path-leak.ts` 与 `apps/cli/src/lib/verify.ts` 继续生效，外部被正式采纳的资料遵循「图片进 `assets/library/references/` 或对称媒体目录、文本进研究资料库（`00_前期研究/`）或项目参考目录」原则。

### 5. 65 模型目录、单价表与智能体/本地接口（`C-17`、`C-18`、`C-19`、`C-20`）

- **`C-17` · 统一能力目录与防刷爆预算**：合并 26 图 + 39 视共 65 模型至共享包（补 `mj-niji8`、修 `kling-v3-turbo` 默认值、淘汰 `mock-v1`）并独立维护带更新日期的固定点数单价表；生图自动上限 `<= 12` 项/`1000` 点、生视频 `<= 2` 条/`3000` 点（可勾始终确认、可自调），双对话共享本轮累计防偷拆，超限同卡支持 `全部生成`（≤50 项并发）与 `先做前 2 条` 双走法。
- **`C-18` · 多模态聊天与不限项目对象引用**：默认按主流通用大模型基准设计；全步骤「引给助手」及 `@`/`+` 检索项目内对象**彻底不设上限**，仅独立拖图限 8 张；75% 容量用当前模型原地压缩并置顶已拍板约束；支持双路并发流、中断保回执与坏 NDJSON 告警。
- **`C-19` · 精简工具箱、双视角返回与止损门禁**：注册 15 件工具按权限与 `prepareStep` 动态过滤，`modelView`/`creatorView`（零英文/零路径/折叠进度条）分离，连续 2 次失败由程序锁死强停复盘。
- **`C-20` · 原生选图 IPC、本地接口与受控项目外读取接入**：`ipc-contract.ts` 新增原生多选文件/图片 `selectFiles`，HTTP 白名单补齐 `/api/project/references/*`、外部只读授权管理与导出端点，并落实 `D59` 项目外只读边界。

### 6. 安全沙箱、开源公开清洗与 Windows 首版交付门禁（`C-21`、`C-22`、`C-23`、`C-24`、`C-25`、`C-26`、`C-27`、`C-28`）

- **`C-21` / `C-22` · Electron 安全基线与受控内部媒体通道**：`preload` 改输出 CommonJS `preload.cjs`，`app.ts` 启用 `sandbox: true` 并补 `will-navigate` 白名单（`C-21`）；废除全部 `file://`，改为经 `realpath` 防符号链接越界、非法字符拦截、项目边界检查与媒体后缀白名单及 `Range` 流支持的 `avw-media://project/<relative-posix-path>`（仅限当前项目与 `.avw/`），同步放行 `index.html` CSP（`C-22`）。
- **`C-23` / `C-24` · 自定义接口安全护栏、系统加密与外链防钓鱼**：`providerFetch` 统一覆盖设置保存、`test-connection.ts` 与 `chat-model-resolver.ts`（默认仅本机回环走明文 `http://`、公网强 `https://`、局域网需一次安全确认、禁 `3xx` 重定向、禁自身端口与云元数据 IP、限 2MB 并脱敏），`safeStorage` 统一主进程代管（`C-23`）；`MarkdownView` 保留 `ref:` 跳转并为外部网址提供防钓鱼确认窗（含 `xn--` 同形字警示）（`C-24`）。
- **`C-25` / `C-26` · 开源公开边界与防泄露门禁**：`.gitignore` 补齐 `.avw/`、`.env*`、`*.pem`、`*.key`、`*.log` 并新增 `pnpm audit:public-release`（`scripts/audit-public-release.mjs`，覆盖 `PUB-01`–`PUB-07`）（`C-25`）；公开前脱敏 `apps/cli/vendor/jycrypto.cpp` 并取消跟踪 `jycrypto.exe`、参数化截图测试脚本、移出内部测试稿与 `FIX_PLAN.md`、剥离协作文档本机映射并清理无指纹远程安装脚本，以干净起点开源（`C-26`）。
- **`C-27` / `C-28` · 纯 LGPL FFmpeg 与 Windows 首版交付**：随包自建 CI 精简纯 LGPL 共享库 `FFmpeg`（Windows x64 优先，配齐 `resources/ffmpeg/`、`resources/LICENSES/`、法定声明与外部指认高级入口）（`C-27`）；首版仅交付 Windows x64 单一 NSIS 安装版（`perMachine: false`、`deleteAppDataOnUninstall: false`）、`packaging-audit.ts` 接入 `desktop:dist` 强检零 GPL/零 `libx264`、轻量更新检查提示并严守软件本体/全局配置/创作者项目三层隔离（`C-28`）。

### 7. V6「导演伴侣」外部 AI 推送审核、扩展插口、可开关粗剪与生成扩展约定（已签核：D60 / D61）

- **集中审核 3 项新增项目路径与文件合同**：
  - `.avw/review-baseline/`：本地隐藏目录，存放经创作者签字「保留」后的正式文件基准快照；桌面端据此对比磁盘现行内容计算字段级差异、执行原子「撤销」还原，并在打开或刷新项目时自动检出未推送的直接改稿。
  - `.avw/review-queue/<batch-id>.json`：本地隐藏目录，由 CLI 命令 `ai-video-workflow review push`（及对应 MCP 工具）在外部 AI 改稿并通过 `content assemble` / `verify` 后写入，承载本轮标题、修改意图、分组说明与 `verify`/`prompt-linter`/`doctor --freshness` 检查摘要；桌面端「保留」后更新底稿并消项。
  - `文档/智能体工作区/待返修批注.md`：项目明面目录，桌面端集中审核页点击「提修改」时将选定对象、原句与导演返修意见落盘于此并同步复制结构化返修指令，供创作者与外部 AI 直接阅读跟进。
- **`project.config.yaml` 第 6 步粗剪开关**：新增可选配置 `workflow.rough_cut.enabled`（布尔值，默认 `false`）；按单个项目独立记录是否开启第 6 步内置双轨时间轴与 A/B 播放器（关闭时默认展示《剪映后期剪辑清单》与素材/工程导出区）。
- **底层预留与按需挂载 `GenerationExtensionSlot`（`D60` / `D61`）**：V6 核心默认关闭内置生图/生视频扩展（`enabled: false`），维持清爽外部创作模式（隐藏直连生图按钮，左侧「暗房选片」专注看图与入库）；在应用设置「生成扩展」开启后，通过 `GenerationExtensionSlot` 动态挂载 **即梦（Dreamina Canvas CLI，首选） / LibTV / 本地模拟平台（Mock）**，即梦首期覆盖第 2 步设定图、第 4 步关键帧（`t2i`/`i2i`）与第 5 步镜头视频（`t2v`/`first_last_frame`/`m2v`）主流程，强制执行「先保存草稿报价 → 创作者确认积分上限 → 授权运行 → 自动下载归档入暗房选片台」门禁。
- **`.avw/dreamina-bindings.json` 项目隐藏文件合同（已签核 `D61`）**：
  - **路径与写盘纪律**：固定落盘于 `<项目根>/.avw/dreamina-bindings.json`，必须经项目边界校验（严禁路径穿越或符号链接逃逸）、`withProjectWriteLock` 串行锁与 `atomicWriteFile` 原子写盘。
  - **唯一允许保存的字段**：① 当前项目绑定的即梦画布公开身份（`canvasId`、`title`、`webUrl`、`boundAt`/`updatedAt`）；② 本机项目参考图内容指纹（`sha256`）到即梦远端公开标识（`resourceId`、`nodeId`、`canvasId`、`mediaType`、可选相对路径 `relativePath`、`uploadedAt`）的去重映射表。
  - **严格禁存清单**：严禁保存任何 OAuth 凭据、access token、refresh token、cookie、signed URL（含临时签名查询参数的链接）、provider 内部载荷、临时下载链接或积分确认令牌（`creditToken`）；相关令牌仅允许驻留调用内存并实时纳入脱敏黑名单，绝不落盘、绝不写入日志。
- **建项与项目配置敏捷扩展（已签核 `D63`）**：
  - `POST /api/project/create` 与 `GET/PUT /api/project/config` 新增可选 `workflowProfile`（`standard | agile`）与 `keyframeMode`（`all | on_demand | skip`），分别对应 `project.config.yaml` 的 `workflow.profile` 与 `workflow.keyframe_mode`；未传时旧调用仍回退默认 `standard` + `all`；中途切换只改规则与展示，不删除已有提示词或 `_媒体/`。
  - 桌面端单镜「补帧 / 删帧 / 跳过关键帧」（含 `POST /api/project/prompts/step4/keyframes/toggle-shot`）同步写回正式分镜底稿（`内容/.../分镜-NN.md` 与单文件 `00_镜头-NNN.md`），仅删除孤立派生 `04_图片提示词/.../*.md`（严禁触碰 `_媒体/` 或 `素材记录/`），并自动重跑 `assembleContentTree` 与 `syncBaselineAfterDesktopWrite`。[路径已由下方 D64 取代]

- **D64 目录契约重构补充（已签核 `D64`，取代上方 `D63` 条目中的旧路径写法）**：
  - Step 2 改为单实体目录 `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md` ＋ 顶层只读 `00_设定总表.md`；Step 3 合入 `03_分镜与镜头/`（新增自动只读区块 `完整视频提示词预览`）；Step 4/5 分别改为 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`（无逐镜 `.md`）；所有参考图、关键帧与视频直接放主对象目录或对称三级镜头目录（尾帧衔接帧放 `05_视频生成/_衔接帧/`），不再包裹 `_媒体/`。
  - 新增 `.avw/shot-overrides.json`：保存桌面端单镜/单帧临时改写、参考序调整与手工锁定状态（`skipKeyframes`、`deletedKeyframeIds`、`keyframes[]`、`video`、`syncMode` / `manualPrompt`），由 `content assemble` 只读消费并反映至 Step 4 / Step 5 发片总单。

- **D65 方向 2 外部审核与并发协定（已签核 `D65`，2026-12-21）**：
  - **新增 `.avw/review-annotations.json`**：结构化返修工单单一事实源（`schemaVersion: 1`，`ANN-001` 单调递增永不复用，两态 `open | resolved`）；经 `Level 1 → Level 2` 全序锁 + 原子写落盘，读取严格零写入，缺失视为空清单，JSON 损坏显式报 `review-annotations-corrupt` 绝不静默覆盖。
  - **修订 `文档/智能体工作区/待返修批注.md`**：由自由追加升级为受管投影（`<!-- avw:annotations:start -->` ~ `<!-- avw:annotations:end -->`），无损保留升级前历史自由手写内容于文末 `## 历史自由格式批注（升级前留痕）` 区块，延续 A1-10 防 `verify` 误报护栏。
  - **扩展 `.avw/review-queue/<batch-id>.json` 与按月归档目录**：保持 `schemaVersion: 1`，追加可选 `resolvedAnnotationIds`、`resolution: "partially-kept"` 与 `partialDetail`（`keptFieldKeys` / `revertedFieldKeys`）；历史终态批次超出 50 条时在写操作收尾顺带原子归档至 `.avw/review-queue/archive/<YYYY-MM>/<batch-id>.json`（`GET` 查询绝不写盘，同时提供手动归档与分页查询）。
  - **跨进程两级全序锁 `.avw/.write.lock` → `.avw/.review.lock`**：统一由 `apps/cli/src/lib/project-file-lock.ts` 提供 `Level 1 ("project-write")` → `Level 2 ("review-queue")` 严格全序锁（含 `AsyncLocalStorage` 重入与反序断言 `LockOrderViolationError`），消除 CLI 与桌面端 AB-BA 死锁；释放必 `unlink` 且清理自建空 `.avw/`，不阻塞任何只读路径。
  - **桌面只读文件变更事件通道 `onProjectFilesChanged`**：Electron Preload 新增只读回调 `onProjectFilesChanged`（IPC 通道 `desktop:project-files-changed`），基于 Node 原生 `fs.watch` 贯通主进程与子进程双模式，仅下发变更类别与脱敏相对路径列表（严禁暴露绝对路径或正文内容），并在编辑页存在未保存改动或焦点位于可编辑控件时绝对保护不自动覆盖。

- **D66 方向 3 桌面端「外部 AI 协作」与旧外部参考退役约定（已签核 `D66`，2026-12-22）**：
  - **随包免安装 stdio MCP 构建产物 `out/main/mcp-entry.mjs`**：桌面端新增构建入口 `apps/desktop/electron/mcp-entry.ts` 并产出 `out/main/mcp-entry.mjs`（随 `asarUnpack: ["out/main/**"]` 解包）；复用桌面端 `process.execPath` 配合 `ELECTRON_RUN_AS_NODE=1` 为外部 AI 工具提供免安装 stdio MCP 启动入口（可按需切换全局 CLI 模式），Electron Preload 暴露面保持 9 键零新增。
  - **「项目配置」第 5 页签 `collab`、多宿主同步与全步骤交接入口**：「项目配置」弹窗新增第 5 页签 `collab`（深链 `#/project-config?tab=collab`，按需懒加载，左侧图标栏零新增），配套本地路由 `GET /api/project/collab/status`、`POST /api/project/collab/sync-ides`、`GET /api/project/collab/handoff`，集中提供 4 家 IDE（Codex / Cursor / Claude Code / Trae）共存多选同步与主 IDE 切换（建项接口与项目配置同步支持可选 `ide`，`apps/desktop/src/service/project/project-documents.ts` 过滤根目录 `CLAUDE.md`）、5 客户端（Cursor / Claude Code / Codex / Trae / Cherry Studio）双模式（随包免安装 / 全局命令行）一键复制 MCP 配置与全部 12 场景（`onboarding`、`overview`、`step0`–`step7`、`darkroom`、`review`）交接指令；并在总览、策划剧本、世界设定、分镜、成片导出、发布物料与暗房选片 7 页顶栏补齐克制的「交接 AI」快捷按钮。
  - **退役旧 V5 `.avw/external-refs.json` 外链体系与保留搬家防泄露校验**：下线旧 V5 `.avw/external-refs.json` 外链存储、3 条 `/api/project/external-refs*` 路由及应用设置 `extrefs` 页签（应用设置收拢为「通用 / 生成扩展 / 关于与诊断」3 页签，不触碰项目内参考素材库）；正式 `.md` 文稿写前盘符/项目外绝对路径防泄露校验抽离至 `apps/desktop/src/service/project/external-path-leak.ts` 并与 CLI `apps/cli/src/lib/verify.ts` 共同生效，外部资料一键导入体验留待后续方向 4。
  - **范围收敛与不变契约**：暂不做跨会话交接快照命令与自动状态文档；MCP 服务保持 9 项静态资源、6 条 Prompt 与 7 件工具零新增。[以下两项过渡限制已由下方 D67 正式更新：MCP 扩至 12 项静态资源 / 13 件工具，外部资料统一收编入库已落地]

- **D67 方向 4 多宿主开放标准、只读 MCP 扩展、参考资料收编与即梦跨端共享（已签核 `D67`，2026-12-22，更新 `D66` 过渡边界）**：
  - **开放标准技能层与 4 份轻量宿主引导指针**：保持 `SUPPORTED_IDES`（4 家）不变；`sync` 自动同步 `.agents/skills/`（9 套开放标准技能包镜像）与 4 份轻量引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，带 `<!-- ai-video-workflow:managed-host-pointer -->` 托管标记，不覆盖无标记自定义文件），统一写入 `.gitignore` 保护块且非项目事实源；桌面「外部 AI 协作」页签一键 MCP 配置扩展至 **11 家客户端**（5 高频芯片 + 同行 6 家「更多客户端」下拉单行布局）。
  - **跨端统一参考库与双分流收编（`.avw/references.json` 与 `assets/library/docs/DOC-xxxx/`）**：CLI 新增 `ref ingest` / `ref list` 与共享模块 `references-library.ts`，与桌面端共用 `.avw/references.json`（兼容 `version: 1` / `schemaVersion: 1`，支持结构化来源字段 `title`/`sourcePlatform`/`sourceModel`/`sourcePrompt`/`sourceNote`/`sourceUrl`/`tags`/`batchNote`）。图片与视频经 SHA-256 去重归入 `assets/library/references/`；参考文档在开启 Step 0 时归入 `00_前期研究/_资料库/SRC-xxxx/`（并更新研究资料索引），未开启 Step 0 时归入 `assets/library/docs/DOC-xxxx/`，两者均同步登记 `.avw/references.json`；`verify.ts` 豁免收编原件目录，桌面 `project-documents.ts` 跳过 `assets/` 与轻量指针文件。
  - **外部素材来源留痕、即梦跨端绑定共享与实时监听补盲**：CLI `media ingest` 扩展来源参数（`--platform`/`--model`/`--prompt`/`--note`/`--source-url`）与 `--target reference`，`media import-batch` 扩展来源参数、`--skip-duplicates` 与 `--category style`；桌面暗房与素材库补齐 `"style"` 分类、来源输入与零额外磁盘读来源徽章。下沉共享 `dreamina-bindings.ts` 并新增 5 项纯本地零额度 CLI 命令（`dreamina status/bind/unbind/lookup-upload/record-upload`），遵循 D61 零凭据禁存与跨进程 Level 1 写锁；`project-watcher.ts` 新增监听 `.avw/references.json`、`assets/library/` 与 `.avw/dreamina-bindings.json`。
  - **只读 MCP 扩展与零写盘安全铁律**：MCP 静态资源由 9 项扩至 **12 项**（新增 `ai-video-workflow://review/queue`、`ai-video-workflow://media/status`、`ai-video-workflow://dreamina/status`），工具由 7 件扩至 **13 件**（新增 6 项只读工具 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`，除 `review_push` 外全部 `readOnly: true`），Prompt 严格保持 **6 条**不变；Electron Preload 严格保持 **9 键**零新增；全部只读路径严格零写盘（损坏文件绝不生成 `.bak`）、启动零扫盘、坏配置容错并全量执行路径与外链参数脱敏。

---

## 跨步硬约束提醒

1. Step 3/4 四层对齐（Step 3 总表、镜头卡、Step 4 总表、单文件）指向同一稳定状态。 `[AVW 专用]`
2. 参考资产引用扩展支持 `@xx三视图`、`@xx场景图` 与角色状态（`sta-`）、场景角度（`ang-`）、道具、风格精确标记及稳定 ID 口径。 `[AVW 专用]`
3. `verify` 通过 ≠ 内容达标：心理词、导演解释、上下文依赖、偷继承、可复制版缩水、中英文语义对齐等由人工/智能体审核把关（quality-gates.md §1.3）。 `[通用规则]`
