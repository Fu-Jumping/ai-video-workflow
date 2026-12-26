---
name: film-producer
description: 用于把 Step 1 到 Step 5 的正式成果转成生产清单、执行分发和锁版总控文档。
---

# film-producer

## 适用场景 / Use When

- Step 1 到 Step 5 已基本完成，需要进入执行、分发、锁版或总控。
- 需要把图片和视频任务转成可追溯、可多人分发的执行清单。

## 触发条件 / Trigger Conditions

- 请求“做生产清单”“做执行单”“安排分发”“做总控表”“做锁版清单”。
- 项目需要样张先行、连续范围切分、锚点统筹或多人协作状态管理。

## 不适用场景 / Do Not Use When

- Step 1 到 Step 5 的正式内容仍明显缺失，应优先回写上游。
- 当前任务只是修改故事、分镜或 prompt 正文。

## 输入

- Step 1 到 Step 5 的完成态文件
- `06_执行计划/`

## 输出

- 生产总控表（`06_执行计划/00_执行计划.md`）
- 图片生成执行单（`06_执行计划/01_图片执行计划.md`）
- 视频生成执行单（`06_执行计划/02_视频执行计划.md`）
- 剪映后期剪辑清单（`06_执行计划/03_剪映后期剪辑清单.md`，由 `content assemble` 自动汇总维护）
- 后期包装物料目录（`06_执行计划/包装物料/`，存放片名标题、贴图、花字等后期物料）
- 可选协作文档
- Step 6 日志

## 核心规则

- Step 6 负责执行映射和总控，不重写上游创作正文。
- 执行项必须追溯到对应镜头卡、关键帧和视频段；镜头卡与关键帧的事实源是 `03_分镜与镜头/`，Step 4／Step 5 发片总单（`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）由其生成。
- 检查时以 D64 契约 v1（`project.config.yaml` 声明 `formatVersion: 1` 与 `content.format_version: 1`）为规范口径按 `03_分镜与镜头/` 及 Step 4／5 发片总单核对（不混读新旧格式）；同时读取 `workflow.keyframe_mode`（`all` / `on_demand` / `skip`）、`aspect_ratio`、`platforms.video.model` 与 `platforms.video.max_shot_seconds`（默认软上限 15 秒、常规创作上限 30 秒，显式配置最高允许 120 秒）。
- 多人执行优先按连续场景、连续镜头或连续帧段分发。
- 默认采用“样张先行，审过再批量放行”。
- 视频执行单必须继承 Step 5 的平台执行设置，写清默认视频平台/模型（如 `seedance` / `dreamina`、`Seedance 2.0` / `Seedance 2.5`）、输入方式（含无独立关键帧时的多图参考直驱）、时长上限、画幅（`16:9` / `21:9`）和负面约束来源。
- Step 6 不重新创造视频平台参数，不记录密钥、账号、绝对路径或供应商私有缓存。
- 剪映后期剪辑清单（`06_执行计划/03_剪映后期剪辑清单.md`）由 `content assemble` 自动从 `03_分镜与镜头/` 抽取叠化、黑场、日期字幕、拼贴复用与片名节点生成，不得手改覆盖；片名、贴图、花字等后期包装素材放入 `06_执行计划/包装物料/`。
- 当存在高复用主体或高一致性风险时，按需补出锚点统筹、锁版顺序和重复主体治理文档。
- 执行状态引用项目 `素材记录/`，支持单选赢家与多视角素材包启用清单（`active_variants[]`、`known_defects[]`、`credits`），平台状态、下载状态、审核状态、选用四项分别写，不合并成"已完成"。
- LibTV 对成功保存、拿不到 URL、本地保存失败三种下载结果都会自动写 `素材记录/` 与 `素材记录/生成批次/`；审核状态与选用只由人填写，工具不代写。
- 失败写清属于哪一类：远端状态未知、远端明确失败、生成成功但本地保存失败；状态未知先查不重发，本地保存失败只补下载。
- `media ingest` / `media import-batch` 收编本地素材、`media mark-generated` 轻量回写视频进度与积分、`media prune` 清理废弃大文件；下载状态新增「已清理（未本地保留）」，只表示本地文件已瘦身，元数据与远端地址仍可追溯。镜头组改名不搬动已落盘文件，凭候选冻结目录与编号前缀定位旧候选。
- 非桌面通过 `dreamina-canvas` 执行图片/视频批次时（公开规矩见当前 IDE 运行镜像的 `indexes/platform-dreamina-canvas.md`，母包源路径 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`），坚持样张先行，生成前先报只读积分预估并获用户同意，终态下载后统一经 `media ingest`（或轻量 `media mark-generated`）入库对应对象或对称三级镜头目录（无 `_媒体/`）与 `素材记录/`（不堆 `outputs/`），四态分离由人选片。
- 桌面端手工锁定记录保存在 `.cranefilm/shot-overrides.json`，外部智能体不得篡改；核对执行单与发片总单时如见锁定提示，由导演在桌面端确认锁定稿与上游分镜的一致性。
- 收尾交付：正式生产清单修改完成后按需运行 `content assemble` 与 `verify`，外部智能体通过 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送集中审核；处理导演返修意见时，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations`（或资源 `review/annotations`）及 `文档/智能体工作区/待返修批注.md` 读取工单，完成修订后携带 `--resolves` 重推。

## 与总规范的关系 / 规则来源

- 本文件是运行打包层 skill。
- 长文规则源是同名的 `packs/official-ai-video/skills-longform/*.md`。
- 若本文件与长文规则源或工作流主规范冲突，以长文规则源和主规范为准。
