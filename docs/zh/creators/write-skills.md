# 编写 Skills

`ai-video-workflow` 采用 **双层 Skill 架构**，让外部 AI 在运行时快速精准识别职责边界，同时把深度创作方法论集中沉淀在统一长文规则源中。

## 1. 双层 Skill 目录结构

在 `packs/<pack-name>/` 下，每个工作流技能由两份同步维护的文件组成：

1. **长文规则源（`skills-longform/<skill>.md`）**：完整的创作方法论、决策访谈脚本、示例模板、边界案例与质量核对清单。
2. **运行打包层（`skills/<skill>/SKILL.md`）**：精炼结构化的运行时入口卡片（带 YAML frontmatter `name` 与 `description`），供外部 AI 客户端直接加载。

当运行层 `SKILL.md` 与长文规则源或 `workflow/workflow-spec.md` 存在冲突时，一律以长文规则源与主规范为准；修改规则时须同步更新两层文件。

## 2. 官方 9 套核心技能清单

官方工作流包内置 9 套核心技能，覆盖总控路由与 Step 0–7 全流程：

| 技能名称 | 负责范围 |
| --- | --- |
| `film-workflow` | 总控入口路由、跨步骤影响面分析、返修调度与非桌面生图/生视频回路 |
| `film-researcher` | Step 0 可追溯考据研究、`SRC-xxxx` 来源卡与创作简报 |
| `film-planner` | Step 1 决策访谈（`00_决策记录.md`）、敏捷沙盒（`01_自由抽卡沙盒.md`）、故事内核与剧本 |
| `film-setter` | Step 2 单实体一目录世界设定、6 类稳定 ID 与 `@` 参考锚点 |
| `film-storyboarder` | Step 3 四层分镜镜头树（`03_分镜与镜头/`）、`#### 关键帧 NN` 与双向实体引用 |
| `film-image-prompter` | Step 4 图片提示词编写与不同生图模型执行参数规范 |
| `film-video-prompter` | Step 5 Seedance / 即梦视频提示词编写与四段式拼装规范 |
| `film-producer` | Step 6 执行计划、`media ingest`、`03_剪映后期剪辑清单.md` 与粗剪交付 |
| `film-publisher` | Step 7 多平台发布文字物料（`07_发布物料/`） |

## 3. 每个 `SKILL.md` 必须逐字对齐的 7 个 H2 标题

每份运行打包层 `skills/<skill>/SKILL.md` 必须包含 YAML frontmatter（`name`、`description`），并**逐字对齐以下 7 个二级标题（H2）**，确保自动化测试与各类宿主加载器稳定解析：

```markdown
---
name: <skill-name>
description: 一句话说明本技能的适用目标与边界。
---

# <skill-name>

## 适用场景 / Use When
- ...

## 触发条件 / Trigger Conditions
- ...

## 不适用场景 / Do Not Use When
- ...

## 输入
- ...

## 输出
- ...

## 核心规则
- ...

## 与总规范的关系 / 规则来源
- 本文件是运行打包层 skill。
- 长文规则源是同名的 `packs/<pack>/skills-longform/*.md`。
- 若本文件与长文规则源或工作流主规范冲突，以长文规则源和主规范为准。
```

`## 核心规则` 应保持直白、可执行：写清唯一事实源位置、禁改红线（严禁手改 3 份自动只读总单与 `.avw/shot-overrides.json`）、收尾命令（`content assemble`、`verify`、`review push` / MCP `review_push`），以及正式文稿严禁本机绝对路径的要求。

## 4. 索引同步与 `.agents/skills/` 跨端自动分发

每次新增、重命名或修改技能时：

1. 同步更新 `workflow/indexes/skill-index.md`，确保技能清单、输入输出与模型差异描述一致。
2. `init` 与 `sync` 会把 `skills/<skill>/SKILL.md` 自动分发到两套运行表面：
   - **通用开放标准目录**：同步至 `<project>/.agents/skills/<skill>/SKILL.md`，立即被 **Antigravity、Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode、Cherry Studio** 等开放标准客户端识别。
   - **原生 IDE 技能镜像**：同步至 `.codex/skills/`、`.cursor/skills/`、`.claude/skills/` 与 `.trae/skills/`，同时将长文源镜像至各 IDE 的 `ai-video-workflow/skills/` 目录。
3. 运行 `pnpm test` 与 `pnpm example:verify`，验证技能结构、frontmatter 与同步镜像全部通过。

## 相关指南

- [创建工作流包](./create-a-pack.md)
- [编写 Rules](./write-rules.md)
- [编写 Templates](./write-templates.md)
- [外部 AI 协作全景](../ide-integrations/external-ai-collaboration.md)
