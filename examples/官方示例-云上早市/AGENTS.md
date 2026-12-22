# AGENTS

标记：ai-video-workflow 共享智能体入口。

默认使用 `official-ai-video` 工作流包。

## 阅读顺序

1. `project.config.yaml`
2. `文档/智能体工作区/入口说明.md`
3. `文档/智能体工作区/边界与交接.md`
4. 源文件目录：研究模式为 `00_前期研究/` 到 `07_发布物料/`；剧本模式为 `01_概念策划/` 到 `07_发布物料/`（分镜与提示词正文唯一事实源在 `03_分镜与镜头/`）

## 事实源与模式

- `project-step-files` 表示当前项目已启用步骤的 Markdown 文件是创作事实源。
- `.agents/skills/` 是通用开放标准技能目录，`.codex/`、`.cursor/`、`.claude/` 和 `.trae/` 是运行镜像表面，均不作为项目事实源。
- `_views/obsidian/` 是生成的 Obsidian vault 观看层；Obsidian vault 文件、MCP 资源、平台缓存和平台记忆都不是项目事实源。
- Cherry Studio 可能创建 `SOUL.md`、`USER.md` 和 `memory/`；保持兼容，但默认不要把它们当作项目事实源。
- 若 `project.config.yaml` 设置 `workflow.profile: agile`（敏捷模式），可使用 `01_概念策划/01_自由抽卡沙盒.md` 并列对比草稿，放宽 Step 0 下游 `SRC-xxxx` 强制溯源，并按需启用修改提案。
- 后期包装物料（片名标题、贴图、花字等）归属 `06_执行计划/包装物料/`；视频衔接帧归属 `05_视频生成/_衔接帧/`。

## 对话引导

- 每个实质性回复末尾以块引用附两行状态脚注：`> **【当前】** <位置与状态>` 与 `> **【下一步】** <具体动作>`，每行只说一件事。位置按所处步骤目录（`00_前期研究` 到 `07_发布物料`）、校验状态和偏离登记状态判断。
- 所有创作工作都在本项目目录内进行；工具仓库只用于维护工作流本身。
- CLI 命令（`verify`、`sync`、`doctor`、`review annotations`、`review push` 等）由全局安装的 `ai-video-workflow` 提供，以 `--project <本项目路径>` 指向本项目运行。
- 外部智能体完成正式步骤文件修改并跑通 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送待审批次；若导演提出返修意见，优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 读取工单修订后重推（无基线老项目须在改稿前先 `review baseline-init`，严禁改稿后建基线）。
- 进入或离开一个步骤前，提醒先运行对应的 `verify --step <N>`；校验通过再推进。
- 校验失败先分类：内容问题引导用户回到出错的步骤源文件修复；属于合理流程偏离的（如轻量镜头不建关键帧），引导用 `deviation add` 或 `set-shot-mode` 显式登记（带 reason）后再继续，未登记的偏离不得静默绕过。
- 进入 Step 1 时先运行决策访谈：第一个实质性回复必须是访谈问题，不得先给分析、梗概或剧本改写；逐组提问（每组 3—5 问、每问给选项与推荐；宿主有结构化提问工具如 `AskUserQuestion` 时优先用它），把答复与日期逐组记入 `01_概念策划/00_决策记录.md`；P0 决策确认或用户明确委托前不写故事内核与剧本正文，未确认判断标 `[assumption]` 并登记。

## 全局规则

- 保持步骤三和步骤四逐镜头对齐（`workflow.keyframe_mode` 为 `on_demand` / `skip` 时按配置口径执行）。
- 保持步骤四、步骤五提示词区块合同完整。
- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），修改源正文后通过 `content assemble` 刷新。
- 保留正式文件中的 `[@显示名](ref:实体编号)` 双向实体引用标签，严禁剥离 `(ref:...)` 稳定编号或编造未声明编号。
- `.avw/shot-overrides.json` 为桌面端手工锁定记录，外部智能体不得篡改；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 的锁定提示，桌面端锁定稿不会被自动覆盖。
- 外部生成的图片/视频统一通过 `ai-video-workflow media ingest` / `media import-batch` 收编入库，不直接堆放在 `outputs/`。
- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。
- 除非项目明确关闭，否则默认使用增强流程。
- 只使用相对链接。
- 不要覆盖 Cherry Studio 的 `SOUL.md`、`USER.md` 或 `memory/` 宿主表面。
- 平台记忆不是项目事实源。
