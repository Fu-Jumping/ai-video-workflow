# Skill Index

本索引区分两层：

- 长文内容源：`packs/official-ai-video/skills-longform/*.md`
- 技能包源：`packs/official-ai-video/skills/<skill>/SKILL.md`

长文源负责完整规则，技能包负责运行时识别接口。

## 总入口

- `film-workflow`
  - 用途：判断请求属于母包维护、项目执行，还是已完成步骤中的局部修订
  - 适用场景：不知道当前该进入哪个步骤，或需要先做影响分析时
  - 典型触发：用户没指明步骤、请求混合多步骤、修改已完成步骤、维护分发包本身

## Step 0

- `film-researcher`
  - 用途：建立真实题材、现实原型、新闻采访、历史资料、评论样本和视觉依据的可追溯资料库
  - 适用场景：项目还处在资料收集、主题归纳、现实依据整理或创作开发阶段
  - 典型输出：研究总览、资料索引、摘录卡片、主题归纳、创作简报和来源卡

## Step 1

- `film-planner`
  - 用途：建立故事、视觉和生产基线，支持自由抽卡对比沙盒与导演镜头灵感备忘
  - 适用场景：项目还没有稳定的故事、风格、审阅口径和结构边界
  - 典型输出：决策记录、自由抽卡沙盒、故事内核、原始剧本

## Step 2

- `film-setter`
  - 用途：按一实体一目录建立角色/场景/道具/风格母本（自动汇总至 `02_世界设定/00_设定总表.md`；一图一标记、固定口音与同音字映射、绑定层定外观）；`dreamina` 项目在非桌面生图时参照 `indexes/platform-dreamina-canvas.md` 走先报价后确认，并用 `media ingest` 入库到主对象目录 `02_世界设定/<类别>/<主对象名>/`
  - 适用场景：Step 1 已稳定，但角色、空间、道具、风格、状态切分和一致性载体还未前置锁定
  - 典型输出：`00_设定总表.md`（自动只读）及 `角色/`、`场景/`、`道具/`、`风格/` 下各实体 `00_<对象名>.md`

## 分镜与镜头树及发片总单（横切 Step 3/4/5）

正文唯一事实源在 `03_分镜与镜头/`；`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 为自动生成的顶层只读可复制发片总单（无逐镜 `.md` 文件），桌面端临时覆盖与锁定保存在 `.cranefilm/shot-overrides.json`。所有项目统一按 D64 v1 规范读取（要求 `project.config.yaml` 声明 `formatVersion: 1` 与 `content.format_version: 1`）。

- `film-storyboarder`（`03_分镜与镜头/` 写入方）
  - 用途：把镜头拆成 场 / 镜头组 / 镜头 / 分镜 四层，写在 `03_分镜与镜头/` 下
  - 典型输出：`00_镜头总表.md`、`01_分镜总表.md`、`00_场总览.md`、`00_镜头组总览.md`、`00_镜头-NNN[_短标题].md`（含 `完整视频提示词预览` 自动区块）、`分镜-NN.md`
  - 维护入口：单分镜文件只改本段正文、关键帧区块与视频提示词片段；镜头汇总的整镜正文由分镜按序拼装，不作为第二个编辑源

- `film-image-prompter` / `film-video-prompter`（发片总单消费方）
  - 用途：从单分镜的关键帧区块与镜头汇总生成顶层只读发片总单
  - 典型输出：`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`
  - 约束：Step 4 三件套合同不削减；Step 5 可复制提示词与镜头汇总 `完整视频提示词预览` 逐字一致（临时覆盖除外）；过程媒体直接进对称三级目录 `04_关键帧生成/<场>/<组>/<镜>/`、`05_视频生成/<场>/<组>/<镜>/`（无 `_媒体/`），`outputs/` 只放 Step 6 成片与粗剪包

## Step 3

- `film-storyboarder`
  - 用途：组织镜头组，在每个镜头（默认 15 秒，支持 `platforms.video.max_shot_seconds` 配置与 `镜头-007a` 插镜编号）内编排 1-6 个分镜并按 `workflow.keyframe_mode` 选择关键帧
  - 适用场景：剧本和设定已确定，需要转成给人理解且给下游执行的镜头结构
  - 典型输出：分镜总表、场景概述、镜头卡

## Step 4

- `film-image-prompter`
  - 用途：编写面向项目默认生图模型的中文完整图片提示词（支持 `midjourney`、`gpt-image-2`、`dreamina`、`openai`、`nanobanana`、`gpt-image`、`libtv`、`none` 及 `workflow.keyframe_mode: all | on_demand | skip`）
  - 适用场景：Step 3 已提供稳定关键帧需求，需要生成模型可直接理解的单画面 prompt
  - 典型输出：顶层只读关键帧发片提示词总单（`04_关键帧生成/00_图片发片提示词总单.md`）
  - 模型差异：默认生图模型为 midjourney 时，合同增加 `## 平台执行参数`（区块名沿用历史命名），可复制提示词为英文且正文 ≤1024 字符（`--ar` 继承 `aspect_ratio`，`--stylize` 仅在配置 `platforms.image.stylize` 时输出）；模型与官方平台事实见 `indexes/platform-midjourney-v82.md`。`on_demand` 模式下标注画布自生的关键帧免除 MJ 硬校验。默认生图模型为 gpt-image-2 时，同样增加 `## 平台执行参数`（须含 `平台：gpt-image-2` 与 `LibTV 模型：lib-image-2`），可复制提示词为中文自然语言且不用 Midjourney 参数；启用精修分支时可选追加 `## 精修配置` 与 `## 精修负面约束`。默认生图平台配置为 `dreamina` 时，同样增加 `## 平台执行参数`（显式写 `dreamina`、不要求 LibTV 专属字段），可复制提示词为中文自然语言且不用 Midjourney 参数；非桌面通过 `dreamina-canvas`（支持 Seedream 5.5 / 5.0 Lite 等，`t2i` / `i2i`）生图并经 `media ingest` 入库，详情见 `indexes/platform-dreamina-canvas.md`。

## Step 5

- `film-video-prompter`
  - 用途：编写 Seedance 2.x（`Seedance 2.0` / `Seedance 2.5`）全能参考模式或即梦画布 `dreamina`（`m2v` 全能参考 / `first_last_frame` 首尾帧）的视频提示词
  - 适用场景：Step 3 和 Step 4（或 `on_demand` 多图参考直驱）已稳定，需要把单镜内容转成连续动作链
  - 典型输出：按 `元信息 / 可复制提示词 / 负面约束 / 平台执行设置 / 参考素材映射` 排序（外加 `画布执行卡 / 媒体预览`）、四段式、含无配乐无字幕约束的合同式提示词；非桌面 `dreamina-canvas` 节点映射与入库见 `indexes/platform-dreamina-canvas.md`

## Step 6

- `film-producer`
  - 用途：汇总执行清单、交付状态、剪映后期剪辑清单与包装物料及可选协作文档（含非桌面 `dreamina-canvas` 先报价后确认、`media ingest` / `media mark-generated` 回写与四态记录口径）
  - 适用场景：需要进入图片/视频执行、多人分发、锁版、后期剪辑核对或总控复查
  - 典型输出：生产总控表、图片执行单、视频执行单、自动汇总的 `03_剪映后期剪辑清单.md`、`06_执行计划/包装物料/`，以及按需补出的锚点统筹或锁版文档

## Step 7

- `film-publisher`
  - 用途：把 Step 1 故事内核与 Step 3 分镜高光转成多平台发布文字物料
  - 适用场景：成片已进入发布准备，需要按平台生产标题、简介、话题标签与封面文案
  - 典型输出：发布总表、标题、简介正文、话题标签、封面文案

## 增强流程横切任务

- `film-workflow`
  - 用途：处理已完成步骤中的局部修订、影响分析、回链建议和镜像同步提醒，并路由第 2/4/5 步非桌面 `dreamina-canvas` + `media ingest` 生成与回写回路
  - 典型输出：影响分析结论、回修顺序、对话回报
