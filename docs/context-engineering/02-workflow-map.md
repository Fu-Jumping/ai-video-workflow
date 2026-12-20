# 02 工作流地图

创作项目的完整生命周期。职责正文以 `packs/official-ai-video/workflow/workflow-spec.md` §3-§5 为准；面向人类的系统级讲解见 `docs/zh/contributors/workflow-system-map.md`；分步用户文档见 [../zh/workflow/overview.md](../zh/workflow/overview.md)。

## 1. 两种模式 `[AVW 专用]`

- **研究模式（默认）**：Step 0 → 1 → 2 → 3 → 4 → 5 → 6 → 7。真实题材/原型类项目从 Step 0 起步。
- **剧本模式**：已有完整剧本时，`init --start-from script` 或关闭 `workflow.research_step.enabled`，从 Step 1 开始（workflow-spec.md §3）。

## 2. 步骤总表

| Step | 名称 | 目录 | 上游输入 | 正式产出 | 关键审核点 |
| --- | --- | --- | --- | --- | --- |
| 0 | 前期研究 | `00_前期研究/` | 真实题材、新闻、采访、历史资料、评论样本、视觉依据 | 研究总览、资料索引、摘录卡片、主题归纳、创作简报 | 关键现实事实必须带 `SRC-xxxx` 来源 ID；事实/推断/改编三分 |
| 1 | 策划 | `01_概念策划/` | 用户意图 + （启用时）Step 0 创作简报 | 故事内核、原始剧本、约束条件 | 不越级写设定/分镜/提示词 |
| 2 | 设定 | `02_世界设定/` | Step 1 | `00_设定总表.md`（自动只读）+ `<角色|场景|道具|风格>/<对象名>/00_<对象名>.md` | 主角色声明 `@角色名三视图`；特殊场景声明 `@场景名场景图`；参考图直放主对象目录（无 `_媒体/`）；不拆镜头不写最终 prompt |
| 3 | 分镜与镜头 | `03_分镜与镜头/` | Step 1 + Step 2 | 两张总表、场/镜头组总览、`00_镜头-NNN[_短标题].md`（含 `完整视频提示词预览`）、`分镜-NN.md` | 主描述立足可见事实；已拆帧镜头写帧级状态映射 |
| 4 | 关键帧生成 | `04_关键帧生成/` | Step 2 + Step 3 | `00_图片发片提示词总单.md`（自动只读，无逐镜 `.md`）+ 对称三级图片目录 | 纯画面事实、单画面稳定状态、保留三区块合同；图片直放三级镜头目录（无 `_媒体/`） |
| 5 | 视频生成 | `05_视频生成/` | Step 3 + Step 4（必要时回读 Step 2） | `00_视频发片提示词总单.md`（自动只读，无逐镜 `.md`）+ 对称三级视频目录 + `_衔接帧/` | 消费 Step 4 可复制提示词；保留五区块合同；整镜创作时长上限 30 秒；显式"无配乐、无字幕" |
| 6 | 成片排列与导出 / 生产清单 | `06_执行计划/`（桌面内含成片排列与导出） | 已启用上游步骤的正式完成态 | 桌面：成片排列、静态图停留段、双轨字幕与剪映/素材包导出（零画面转场，默认 24 帧）；命令行：`06_执行计划/` 生产总控表与执行单 | 执行项可追溯 Step 3/4/5；不偷改上游正文 |
| 7 | 发布物料 | `07_发布物料/` | Step 1 + Step 3（只读消费） | 发布总表、标题、简介正文、话题标签、封面文案 | 不编造成片不存在的卖点；不宣传未锁版镜头 |

每步的详细契约（允许读取范围、回流方式、验证命令、失败模式、禁改项）见 [03-step-contracts.md](./03-step-contracts.md)。

### 2.1 D64 目录契约下的目录分工 `[AVW 专用]`

项目配置 `project.config.yaml` 写了 `content.format_version: 1` 时，Step 2/3/4/5 按 D64 目录契约组织（规范正文见 `packs/official-ai-video/workflow/workflow-spec.md` §9.3）：

- **Step 2 单实体一目录**：`02_世界设定/00_设定总表.md`（自动生成只读索引）+ `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md`；全部参考图与子变体图直接放主对象目录内，无 `_媒体/`。
- **Step 3 正文唯一事实源在 `03_分镜与镜头/`**：`00_镜头总表.md`、`01_分镜总表.md`、`场-XXX_<场名>/00_场总览.md`、`镜头组-XXX_<组名>/00_镜头组总览.md`、`镜头-NNN_<镜头短标题>/00_镜头-NNN[_短标题].md`（含自动只读区块 `完整视频提示词预览`）与 `分镜-NN.md`（单分镜：本段正文 + 关键帧区块 + 视频提示词片段）。不再创建空的 `03_分镜脚本/` 或独立 `00_内容树索引.md`。
- **Step 4/5 顶层只读发片总单**：`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 由 `03_分镜与镜头/`（叠加 `.avw/shot-overrides.json` 临时改写与三态锁定）自动生成，不设逐镜 `.md` 文件；图片与视频直接落在对称三级目录 `04_关键帧生成/<场>/<镜头组>/<镜头>/` 与 `05_视频生成/<场>/<镜头组>/<镜头>/`（尾帧衔接帧放 `05_视频生成/_衔接帧/`），均无 `_媒体/`。
- **两套正文并存**时报 `content-legacy-and-tree-coexist`，以 `03_分镜与镜头/` 为准；`已迁移/` 只读快照不参与当前检查。
- 整理与检查命令：`content assemble`（刷新设定总表、自动区块、完整视频提示词预览与 04/05 发片总单）、`content check`（比对内容树／总表／总单一致性）。

## 3. 继承链 `[AVW 专用]`

固定链条（workflow-spec.md §3）：

```text
Step 0 (SRC 来源卡) → Step 1 故事内核 → Step 2 角色/场景设定 → Step 3 分镜
→ Step 4 图片提示词 → Step 5 视频提示词 → Step 6 执行计划
Step 7 ← Step 1 + Step 3（只读）
```

- Step 1 的资产清单（角色/场景/结构锚点/色彩纪律/防混淆判据）是下游"总开关"。
- Step 2 的 `@三视图` / `@场景图` 是 Step 3→4→5 的继承令牌。
- Step 3 镜头卡链接的 Step 4 关键帧是"下游已选事实"，Step 5 必须继续消费。
- **下游不得补造与上游冲突的新事实；上游错误回上游修。**

## 4. 修改传播（谁改了要查谁）

| 修改位置 | 默认影响范围 | 典型处理 |
| --- | --- | --- |
| Step 1 | Step 2-6（7 只读消费） | 重查设定、分镜目标、提示词基线、执行清单 |
| Step 2 | Step 3-6 | 重查角色/场景/锚点、画面连续性 |
| Step 3 | Step 4-6 | 重查关键帧、视频动作链、执行映射 |
| Step 4 | Step 5-6 | 重查视频提示词、图片执行单 |
| Step 5 | Step 6 | 重查视频执行单、阻塞与放行状态 |
| Step 6 | 通常不反写上游 | 只更新执行状态；创作问题回报上游 |

规则：修改已完成步骤默认必须补影响分析，并先把检查结果回报对话（quality-gates.md §1）。结构层由 `verify` 机器检查；语义层（人物取舍、色彩纪律、动作指纹、视线落点、时长一致性、母题口径）按 `docs/zh/workflow/impact-analysis.md` 人工排查；`impact` CLI 命令提供文本命中辅助。桌面应用按四级影响分档执行：0 级（备注/排版）静默落盘不惊动下游；1 级（改名/单镜微调）与 2 级（换图/局部增删拆合）手工修改精确标出受影响镜头并支持人工消标（删镜同步清理或标废字幕），AI 修改则把 1/2 级小联动直接带齐进同批提案或直写备份；3 级（跨场次剧情/核心设定/批量删改）即便在直写模式下 AI 也必须先停下用确认卡拍板范围后再改，手工大改提供按需「AI 查全片影响」入口；排队中尚未执行的历史生成任务在上游改字或删镜后自动暂停并标过期。

## 5. 审核闭环 `[AVW 专用]`

- 增强流程默认开启：审核与通过机制、影响分析与变更传播、修复与回链、交付总控（`packs/official-ai-video/workflow/indexes/capability-index.md`）。只有项目显式关闭增强流程才可不按其执行。
- 审核两类：人审（叙事、画面、可执行性）+ 工具审（`verify` / `doctor`，结构、合同、链接、镜像同步）。
- V6 外部智能体集中推审闭环：新建项目已初始化 `.avw/review-baseline/`（无基线老项目须在改稿**前**先运行 `ai-video-workflow review baseline-init --project <path>`）；外部 AI 改稿并跑通 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（或 MCP 工具 `review_push`）写入 `.avw/review-queue/`，供桌面端 `#/review` 逐文件采用/撤销/发起返修；导演发起「提修改」时自动写入 `文档/智能体工作区/待返修批注.md`，外部 AI 读取修订后重推。
- 审核记录字段建议：意见原文 / 处理 / 理由 / 修改文件（见 [templates/step-review-record.md](./templates/step-review-record.md)）。

## 6. 偏离与例外 `[AVW 专用]`

真实项目确需不走标准流程时，用项目级 `deviations.yaml` 显式登记（`docs/zh/workflow/supported-deviations.md`）：mode（standard/scene-basis/minimal-video/hybrid）、逐条 deviations、按镜头 shots。只有登记在案的偏离被 `verify` 接受；未登记的照常失败。禁止静默跳过或手工绕过校验。

## 7. 执行与投放表面（Step 6 之后） `[AVW 专用]`

- LibTV adapter：Step 2 锚点上传、Step 4 关键帧节点、Step 5 视频节点与引用边；关键帧须 `libtv approve` 人工通过后才能执行视频生成；结果写 `.libtv/state.json`，媒体直接下载到对象或对称三级镜头目录（Step 2 进 `02_世界设定/<类别>/<主对象名>/`，Step 4 关键帧进 `04_关键帧生成/<场>/<镜头组>/<镜头>/`，Step 5 视频进 `05_视频生成/<场>/<镜头组>/<镜头>/`，无 `_媒体/`），并对成功保存、拿不到 URL、本地保存失败三种结果自动写 `素材记录/` 与 `素材记录/生成批次/`；`outputs/` 只放 Step 6 成片与粗剪包。边界见 `docs/zh/contributors/libtv-asset-adapter.md` 与 `docs/zh/contributors/adapter-boundaries.md`。
- **图片审阅与两阶段精修（gpt-image-2 执行链）**：关键帧/锚点首版生成后进入人工审阅——`libtv review <id> --decision direct|refine|regenerate [--feedback]`（直接可用 / 需要精修 / 需要重生成）；决策为 refine 时 `libtv refine <id> --instruction <中文修改指令> [--base first|current]` 基于 GPT Image 2（LibTV 模型 `lib-image-2`）创建精修节点，精修提示词由 CLI 按"只改指定问题点、其余保持不变"模板动态生成；`libtv approve` 通过时 `finalNodeId` 指向最近精修节点（无精修轮则指回首版），关键帧状态置 `final_approved`——精修版由此进入主链，供 Step 5 视频生成引用。`libtv refine` 触发真实生成，CLI 强制显式 `--allow-generation`（对应 [00-project-context.md](./00-project-context.md) §6 额度确认点）。
- **图片节点影响追溯**：`impact --image <node> --project <path>` 从 `.libtv/state.json` 把某个 LibTV 图片节点（首版 / finalNodeId / 任一精修轮节点）反查到对应关键帧/锚点，列出会受影响的 Step 4/5 源文件作为待复核清单（`reviewCandidates`）；关键词模式 `impact <keyword>` 也输出同镜头下游链待复核候选。
- **即梦画布执行渠道（`dreamina` / `dreamina-canvas`）**：`platforms.image.default` / `platforms.video.default` 配置为 `dreamina` 时，非桌面通过 `dreamina-canvas` 完成生图、Seedance 全能参考（`m2v`）与首尾帧（`first_last_frame`）生成，经只读报价与用户确认后执行，结果用 `media ingest` 收编进对应对象/镜头目录与 `素材记录/`（公开口径见 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`）。
- 桌面端导演工作台（`apps/desktop/`）：本地 Electron + React 应用，覆盖 Step 1–7 编辑、设定与关键帧/视频选片、粗剪排镜、交付导出与外部智能体集中审阅 `#/review`；所有落盘仍以项目 Markdown 源文件与 `03_分镜与镜头/` 为唯一事实源（临时改写与锁定存 `.avw/shot-overrides.json`）。
- 素材收编、进度标记、备份与瘦身：`media ingest` 把手动下载的本地文件按当前短标题与递增轮次归档到对应对象或对称三级镜头目录并写素材记录（来源「导入」、审核「未审」、选用「否」）；`media mark-generated` 支持轻量登记生成进度与积分；`media backup` / `verify-backup` / `restore` 负责媒体与记录离线备份恢复；`media prune` 先 `--dry-run` 再确认删除「已审不可用且未选用」的大文件，删后写「已清理（未本地保留）」而保留元数据与远端地址。镜头组改名不搬动已落盘文件，凭候选冻结目录与组编号前缀仍能定位旧候选。
- Obsidian 观看层：`export-obsidian`（增量）/ `verify-obsidian` / `clean-view` / `rebuild-view`；只打开 `_views/obsidian/`；仪表盘展示关键帧/锚点的精修轮数与最近精修节点；`05_素材审阅/` 总览页顶部有「待我审阅 / 新落盘未审」与「改过了需要重看」两个只读快捷队列。
- MCP：`mcp-context`（只读 JSON，含关键帧/锚点精修轮数）/ `mcp-server`（单项目 stdio，暴露动态刷新只读 resources、prompts、只读 tools，以及受控 `review_push` 推审工具——仅写入 `.avw/review-queue/`，绝不直接编辑步骤源文件）。
- 这些都是**执行与观看表面**，不反向成为创作事实源。
