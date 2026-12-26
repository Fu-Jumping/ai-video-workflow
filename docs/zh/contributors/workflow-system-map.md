# 工作流系统全景图

本文面向想快速理解、试用或参与开发 **CraneFilm** 的创作者与贡献者，展示当前架构下 **人类导演桌面工作台**、**11 家外部 AI 客户端 + MCP/CLI**、**人机集中审核闭环**、**0–7 步文件优先制片流水线** 以及 **三大底层素材与交付支柱** 是如何围绕同一个本地作品文件夹协同运作的。

> 正式规范以 `packs/official-ai-video/workflow/workflow-spec.md`、`packs/official-ai-video/workflow/quality-gates.md` 及 9 套步骤技能为准；本页提供全局架构心智模型。

![CraneFilm 系统架构全景图](./assets/cranefilm-detailed-process.svg)

## 全景图四层结构解读

整套系统围绕一条铁律展开：**本地作品文件夹是唯一创作事实源**，桌面端、CLI、MCP 与外部 AI 都在同一套文件契约上协作，绝不制造第二套彼此冲突的数据库。

### 1. 左上层 —— 人类导演桌面工作台（`apps/desktop/`）

面向人类导演打造的暗房青蓝 Electron + React 桌面应用，负责可视化审阅与拍板决策：

- 覆盖第 1 至第 7 步可视化编辑区：策划与剧本（`#/planning`）、世界设定（`#/settings`）、分镜与镜头（`#/storyboard`）、关键帧（`#/images`）、视频（`#/videos`）、成片制作与导出（`#/production`）与发布物料（`#/publish`）。
- **暗房选片台（`#/generation`）** 与 **参考素材库（`#/library`）**：区分「外部导入 / 项目生成」来源徽章，支持 SHA-256 去重与独立参考文档收编。
- **集中审核中枢（`#/review`）**：字段级红绿差异、现稿/原稿双视角、逐处局部保留并推进基线，以及 `ANN-xxx` 结构化返修单。
- **提示词手工锁定保护**（`.cranefilm/shot-overrides.json`）与 **随包免安装 MCP 启动器**（11 家外部 AI 一键复制配置）。
- 内置跨进程两级全序写锁与双屏实时文件监听，零静默覆盖。

### 2. 右上层 —— 11 家外部 AI 客户端 + MCP 与 CLI（`apps/cli/`）

让外部 AI 助手在统一规则与诊断护栏内高效写稿、改稿与自查：

- **一键覆盖 11 家客户端**：高频 5 家（Cursor、Claude Code、Codex、Trae、Antigravity）+ 更多 6 家（Windsurf、Cline、Gemini CLI、VS Code Copilot、OpenCode、Cherry Studio）。
- **开放标准发现层**：共享入口 `AGENTS.md` + `文档/智能体工作区/` + `.agents/skills/`（9 套同步技能）+ 4 份带托管标记的轻量引导（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重自定义不覆盖）。
- **项目级 MCP 服务**：暴露 **12 项只读自查工具 + 1 项受控推审工具（`review_push`）**、**12 项静态只读资源（外加 3 套动态模板）** 与 **6 条内置协作 Prompt**——启动零扫盘、本机路径全脱敏、严格零未经授权额度消耗。

### 3. 顶部中枢 —— 人机双端协作与集中审核闭环

所有外部 AI 改稿都遵循透明、可回溯的四步协作协议：

1. 外部 AI 通过只读 MCP 工具或 CLI 查清上下文与影响面，直接编辑规范的 Markdown 步骤源文件，随后执行 `content assemble` 与 `verify` 自检。
2. 外部 AI 调用 MCP `review_push` 或 CLI `review push`，将相对 `.cranefilm/review-baseline/` 的改动差异与体检计数推送至 `.cranefilm/review-queue/`。
3. 导演在桌面端 `#/review` 逐字段审阅，可直接采纳、局部保留（自动合并写盘并推进基线），或签发结构化 `ANN-xxx` 返修单（写入 `.cranefilm/review-annotations.json` 并镜像至 `文档/智能体工作区/待返修批注.md`）。
4. 外部 AI 通过 `list_open_annotations` / `review annotations` 拉取未解决工单，尊重 `.cranefilm/shot-overrides.json` 手工锁定稿完成修订，再带 `resolves: ["ANN-xxx"]` 复审核销。

### 4. 中间全宽层 —— 0–7 步文件优先制片流水线

| 步骤 | 目录位置 | 事实源与自动汇总关系 | 核心职责 |
| --- | --- | --- | --- |
| **第 0 步（可选）** | `00_前期研究/` | 可编辑源稿（`00_研究总览.md` – `04_创作简报.md`） | 建立带 `SRC-xxxx` 来源 ID 的考据资料库、归档参考文档（`_资料库/SRC-xxxx/`）与创作简报（`--start-from script` 剧本模式可跳过）。 |
| **第 1 步** | `01_概念策划/` | 可编辑源稿（`00_决策记录.md`、`01_自由抽卡沙盒.md`、`故事内核.md`、`剧本.md`） | 动笔前完成 P0 决策访谈、支持敏捷自由抽卡沙盒、确立故事基线与按场完整剧本。 |
| **第 2 步** | `02_世界设定/` | 单实体一目录（`角色/`、`场景/`、`道具/`、`风格/`）；自动只读 `00_设定总表.md` | 每实体一目录（`00_<对象名>.md` + 同目录参考图）、6 类稳定 ID（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`）与 `@` 一致性锚点。 |
| **第 3 步（核心）** | `03_分镜与镜头/` | **分镜、关键帧与视频提示词正文唯一事实源** | 四层目录树（`场 / 镜头组 / 镜头 / 分镜`）、`` `[@显示名](ref:实体编号)` `` 双向引用、`#### 关键帧 NN` 与自动/人工 HTML 注释块。 |
| **第 4 步** | `04_关键帧生成/` | 自动只读 `00_图片发片提示词总单.md` + 对称三级图片目录 | 由 Step 3（叠加桌面覆写）自动生成可复制发片总单；支持 `keyframe_mode: all \| on_demand \| skip`。 |
| **第 5 步** | `05_视频生成/` | 自动只读 `00_视频发片提示词总单.md` + 对称三级视频目录 + `_衔接帧/` | 由 Step 3 拼装四段式 Seedance / 即梦视频提示词，坚守 `.cranefilm/shot-overrides.json` 导演手工锁定稿。 |
| **第 6 步** | `06_执行计划/` | `00_执行计划.md`、`01_图片执行计划.md`、`02_视频执行计划.md`、自动 `03_剪映后期剪辑清单.md`、`00_粗剪顺序表.md` | 生产统筹、素材收编/清理/备份、粗剪时间线排镜与多目标本地交付。 |
| **第 7 步** | `07_发布物料/` | 5 份可编辑发布物料（`00_发布总表.md` – `04_封面文案.md`） | 提炼 Step 1 与 Step 3 高光，产出多平台标题、简介正文、话题标签与封面文案。 |

### 5. 底部三支柱 —— 素材库、多模型同步与成片交付

1. **参考素材库与一键收编**：通过 `ref ingest` 与 `media ingest` / `media import-batch` 把外部参考文档、图片与视频按 SHA-256 去重复制进项目，完整记录来源平台、模型、提示词与备注，全仓相对路径可移植、严防本机盘符泄露。
2. **多模型生成与跨端绑定**：模型无关设计，适配 GPT Image 2、Midjourney、Seedream、Seedance、Veo、Runway、可灵等主流模型；通过 `.cranefilm/dreamina-bindings.json` 离线共享即梦画布与参考图上传指纹（零密钥、零额度）；可选 LibTV 画布执行并强制显式费用确认门禁。
3. **审阅视图与本地成片交付**：支持只读 Obsidian 双向链接审阅视图（`_views/obsidian/`）、桌面端内置纯 LGPL FFmpeg 7.1.1 离线直出带中文字幕 MP4、剪映原生草稿，以及跨平台 OTIO / FCP7XML 与粗剪素材包。

## 修改传播与验证回路

上游步骤修改后，影响会沿固定继承链向下传导：

```text
Step 0 前期研究（SRC-xxxx）→ Step 1 策划与剧本 → Step 2 世界设定（稳定 ID 与 @ 锚点）
→ Step 3 分镜与镜头树 → Step 4/5 自动发片总单 → Step 6 执行计划与粗剪 → Step 7 发布物料
```

- 修改已完成步骤前，先执行 `cranefilm impact <关键词> --project <path>`（或 MCP `analyze_impact`）排查影响面。
- 改稿后依次运行 `content assemble`、`verify` 与 `doctor --freshness`（或 MCP `run_project_verify`、`lint_project_prompts`、`check_project_freshness`）。
- 外部 AI 改稿统一经 `review push` / MCP `review_push` 推送，由导演在桌面 `#/review` 拍板或签发返修单。

## 相关阅读

- [CraneFilm 桌面端指南](../desktop/index.md)
- [外部 AI 协作全景（11 家客户端）](../ide-integrations/external-ai-collaboration.md)
- [工作流总览](../workflow/overview.md)
- [仓库架构](./repo-architecture.md)
- [Adapter 边界](./adapter-boundaries.md)
- [多元参与贡献指南](./ways-to-contribute.md)
