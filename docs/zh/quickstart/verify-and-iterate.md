# 校验、审核与迭代

本页说明如何把 `verify` 用在「每步审核通过再推进」的日常节奏里、如何在 **AVW Desktop `#/review`** 完成外部 AI 改稿的集中审核，以及中途修改或整体重写时的注意事项。

## 分步校验（`--step`）

`verify` 默认校验全项目。若只想确认「当前已完成的步骤」是否合格（跳过依赖后续步骤产物的检查），加 `--step`：

```powershell
ai-video-workflow verify --project <project-path> --ide <ide> --step 3
```

- `--step N`（`0..7`）表示只校验 Step `0..N` 的合同，跳过需要 Step `N+1` 之后产物才能成立的检查。
- **D64 现行结构（`content.format_version: 1`）**：分镜正文与关键帧统一写在 `03_分镜与镜头/`，顶层 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 由 `content assemble` 自动生成，不存在旧版 Step 3 到 Step 4 断链中间态；主要检查目录树完整度（缺总表或镜头汇总会报 `content-tree-incomplete`）。
- **历史旧布局项目**：Step 3 刚完成、旧 Step 4 文件尚未创建时，全量 `verify` 会报 `invalid-keyframe-mapping` / `broken-step3-step4-link`，用 `--step 3` 校验即可，待 Step 4 文件补齐后全量自动通过。
- 最终交付前务必运行不带 `--step` 的全量校验。

## 内容审核预期（重要）

`verify` 的机器检查覆盖 **结构合同**（段落存在性、跨步链接、`@` 参考资产继承、编号唯一与镜头段连续性）以及规则化内容体检（Prompt Linter 警告、Step 4 重复 `避免:` 前缀、快速导读元语言词、Step 5 负面约束底线）。

**`verify` 通过 ≠ 创作质量达标。** 心理词、导演解释、上下文依赖、偷继承、可复制版缩水等质量门槛（见 `packs/official-ai-video/workflow/quality-gates.md` §4.5）仍需导演与智能体共同审核把关。

## 桌面端集中审核操作流程（`#/review`）

当外部 AI 完成正式步骤文稿修改并推送审核时，推荐按以下闭环在桌面端 `#/review` 验收：

1. **外部 AI 整理并推审**：改完规范 Markdown 源文件后，依次运行 `content assemble` + `verify`（可配合只读 MCP 工具 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 自检），随后调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（或 MCP `review_push`）。
2. **打开桌面端「集中审核」（`#/review`）**：左侧导航栏会显示待审徽标；进入后可按分类芯片（剧本 / 设定 / 分镜 / 提示词 / 发布）筛选改动文件。
3. **审阅字段级红绿 Diff 与双视角速览**：
   - 中栏基于 `.avw/review-baseline/` 按业务字段展示红绿增删改差异，并附带 `verify`、Prompt Linter 与新鲜度检查摘要。
   - 右栏速览面板支持随时在 **「现稿」**（磁盘当前稿）与 **「原稿」**（外部 AI 改动前的基线稿）之间切换对照。
4. **整批采用、局部保留或处理锁定冲突**：
   - **全部采用**：确认整批改动并推进 `.avw/review-baseline/` 基线。
   - **逐处局部保留 / 撤销**：同一文件内可只保留满意的字段、撤销不想要的字段——桌面端会准确合并写盘并同步推进基线。
   - **核对 `.avw/shot-overrides.json` 手工锁定冲突**：若外部 AI 改动了你已在桌面端手工锁定提示词的镜头，`#/review` 会明确标出锁定冲突，由你决定维持锁定还是解锁采纳新稿。
5. **签发 `ANN-xxx` 返修工单**：点击「提修改」可针对具体文件或字段写入结构化返修单至 `.avw/review-annotations.json`（并同步镜像至 `文档/智能体工作区/待返修批注.md`）。
6. **外部 AI 返修并核销**：外部 AI 通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / `ai-video-workflow://review/annotations` 读取工单，修订后重跑 `content assemble` + `verify`，再用 `review push --resolves ANN-001`（或 MCP `review_push({ resolves: ["ANN-001"] })`）自动核销对应工单。

> 尚无 `.avw/review-baseline/` 的老项目，务必在外部 AI **首次改稿之前** 先运行 `ai-video-workflow review baseline-init --project <path>` 建立基线，切勿改稿后再建基线。

## `init` 播种范围

`init` 会播种：Step 0 五份研究文件（research 模式）、`01_概念策划/` 四份文件（`00_决策记录.md`、`01_自由抽卡沙盒.md`、`故事内核.md`、`剧本.md`）、`02_世界设定/`（`00_设定总表.md` 及 `角色/`、`场景/`、`道具/`、`风格/` 单实体目录示例）、`03_分镜与镜头/` 两张总表（`00_镜头总表.md`、`01_分镜总表.md`）、顶层只读发片总单 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`（外加 `05_视频生成/_衔接帧/`）、Step 6 执行计划（`00_执行计划.md`、`01_图片执行计划.md`、`02_视频执行计划.md`、自动汇总的 `03_剪映后期剪辑清单.md` 与 `包装物料/`）、Step 7 五份发布物料模板（`07_发布物料/`）、`素材记录/00_素材记录说明.md`、`工作记录/` 模板、`.agents/skills/` + 4 份托管宿主轻量引导，以及初始审阅基线 `.avw/review-baseline/`。

新建项目统一采用 D64 布局：不再创建空的 `03_分镜脚本/` 或独立 `00_内容树索引.md`，镜头组描述的唯一来源是 `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/00_镜头组总览.md`。

## 影响面排查、源层重写与受支持偏离

- 修改已完成步骤时，按 [影响面排查手册](../workflow/impact-analysis.md) 结合 CLI `impact` 与 MCP `analyze_impact` 做完整影响面核对。
- 需要整体推翻重写时，阅读 [源层重写操作手册](../workflow/rewrite-handbook.md)。
- 若某些镜头或项目确实需要跳过特定默认约束，请通过 [受支持偏离：`deviations.yaml`](../workflow/supported-deviations.md) 显式登记，不要静默绕过校验。
