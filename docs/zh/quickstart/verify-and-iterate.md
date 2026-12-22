# 校验、审核与迭代

本页说明如何把 `verify` 用在"每步审核通过再推进"的日常节奏里，以及中途修改、完成后修改、整体重写时需要注意的口径。

## 分步校验（--step）

`verify` 默认校验全项目。若只想确认"已经完成的步骤"是否合格（跳过依赖后续步骤产物的检查），加 `--step`：

```powershell
ai-video-workflow verify --project <project-path> --ide <ide> --step 3
```

- `--step N`（`0..7`）表示"项目当前只进行到第 N 步"：只校验 Step 0~N 的合同，跳过需要 Step N+1 之后产物才能成立的检查。
- **Step 3 的预期中间态**：Step 3 镜头卡必须链接已存在的 Step 4 关键帧文件，因此 Step 3 刚完成、Step 4 尚未创建时，全量 `verify` 会报 `invalid-keyframe-mapping` / `broken-step3-step4-link`——这是预期中间态，不是错误；用 `--step 3` 校验即可，Step 4 文件创建后全量校验自动清零。
- **D64 结构模式（项目声明 `content.format_version: 1`）没有这个中间态**：分镜正文与关键帧写在 `03_分镜与镜头/` 目录的分镜文件里，顶层 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 由 `content assemble` 自动生成，不依赖"Step 3 链接到已存在的 Step 4 文件"；这一步的预期检查是目录结构完整（缺总表、缺镜头汇总会报 `content-tree-incomplete`）。
- 不带 `--step` 的全量校验行为不变，最终交付前务必跑全量。

## 内容审核预期（重要）

`verify` 的机器检查覆盖**结构合同**（段落存在性、跨步链接、参考资产继承、编号与镜头段连续性）与少量规则化内容检查（Step 4 的 `避免：` 重复前缀、快速导读元语言词、Step 5 负面约束按镜定制底线）。

**`verify` 通过 ≠ 内容达标**。心理词、导演解释、上下文依赖、偷继承、可复制版缩水等质量门槛（见 `packs/official-ai-video/workflow/quality-gates.md` §4.5 等）目前由人工/智能体审核把关。建议的迭代节奏：

1. 完成一步 → 运行 `content assemble`（涉及内容树时）与对应 `--step` 校验；改稿前后可配合只读 MCP 工具 `analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status` 与 `get_dreamina_status` 做零写盘自查；
2. 外部智能体完成正式文稿修改后，运行 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（若同时处理了返修工单可加 `--resolves <ANN-xxx>`；或调用 MCP `review_push`）推送待审批次到桌面端工作台 `#/review` 集中审核；
3. 若导演在桌面端发起「提修改」，通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / `ai-video-workflow://review/annotations` 或 `文档/智能体工作区/待返修批注.md` 读取工单并修订 → 再校验 → 携带 `--resolves <ANN-xxx>` 重推通过后再进入下一步。

## init 播种范围

`init` 会播种：Step 0 五份研究文件（research 模式）、`01_概念策划/` 四份文件（`00_决策记录.md`、`01_自由抽卡沙盒.md`、`故事内核.md`、`剧本.md`）、`02_世界设定/`（`00_设定总表.md` 及 `角色/`、`场景/`、`道具/`、`风格/` 单实体目录示例）、`03_分镜与镜头/` 两张总表（`00_镜头总表.md`、`01_分镜总表.md`）、`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`（自动汇总发片总单；同时创建 `05_视频生成/_衔接帧/`）、Step 6 执行计划（`00_执行计划.md`、`01_图片执行计划.md`、`02_视频执行计划.md`、由 `content assemble` 生成的 `03_剪映后期剪辑清单.md` 及 `包装物料/` 目录）、Step 7 五份发布物料模板（`07_发布物料/{00_发布总表,01_标题,02_简介正文,03_话题标签,04_封面文案}.md`）、`素材记录/00_素材记录说明.md`、`工作记录/` 模板以及初始审阅基线 `.avw/review-baseline/`。

新建项目一律使用 D64 目录契约，不再创建空的 `03_分镜脚本/` 或独立 `00_内容树索引.md`——镜头组描述的唯一来源是 `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/00_镜头组总览.md`（workflow-spec.md §9.3.2）。

- Step 2 的角色/场景/道具/风格设定按 D64 单实体目录维护：写在 `02_世界设定/<角色|场景|道具|风格>/<主对象名>/00_<主对象名>.md` 中，目录名、主文档标题与对象名必须一致；主角色需声明 `主角色：是` + `@<角色名>三视图`（场景同理），顶层 `02_世界设定/00_设定总表.md` 由 `content assemble` 自动生成。
- Step 4/5 仅在顶层生成只读发片总单 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`（无逐镜 `.md` 文件）。过程媒体直接放在各自对称三级镜头目录 `04_关键帧生成/<场>/<镜头组>/<镜头>/` 与 `05_视频生成/<场>/<镜头组>/<镜头>/`（无 `_媒体/`），不放 `outputs/`。总单各区块末尾的只读媒体预览由 `content assemble` 自动维护：下载并选用后出现相对预览，没有素材时只有文字占位；它不算必需区块，审核与选用仍写在 `素材记录/`。

## 修改时的影响面

工具目前对"上游修改的下游影响"提供两种支持：结构契约校验（`verify` 会抓住 @ 资产继承断裂、跨步链接断裂、编号冲突）和 Obsidian 增量导出（只更新受影响的投影，`updated/unchanged/orphaned` 一目了然）。**语义层面**（人物取舍、色彩纪律、动作指纹、视线落点、时长值一致性）没有机器检查，需要按 [影响面排查手册](../workflow/impact-analysis.md) 人工排查。

整体推翻重写请阅读 [源层重写操作手册](../workflow/rewrite-handbook.md)。

如果某些镜头/项目确实不需要完全按标准流程走，请使用 [受支持偏离：deviations.yaml](../workflow/supported-deviations.md) 显式登记偏离，而不是静默跳过或手工绕过校验。
