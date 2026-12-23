# 编写 Rules

一个工作流包只有让 **面向人的文字规范**、**质量门槛** 与 **机器可校验的 `checks/*.yaml` 契约** 同步演进，才能在长期迭代中不漂移。切忌只改文档规则不更新校验配置，或反之。

## 1. 工作流规则层级（`workflow/`）

在 `packs/<pack-name>/workflow/` 下按职责分层维护，出现冲突时有清晰裁定顺序：

| 文件路径 | 核心职责 |
| --- | --- |
| `workflow/workflow-spec.md` | **最高解释权规范**：定义 0–7 步整体架构、D64 目录契约、唯一事实源边界与跨步骤继承关系。 |
| `workflow/quality-gates.md` | **审稿与质量门槛**：全局门禁（如修改已完成步骤前先做影响分析）、分步质量检查项与 Prompt Linter 原则。 |
| `workflow/step-map.yaml` | **步骤映射表**：声明各步骤编号、标签、目录名及起步模式路由（`research` / `script`）。 |
| `workflow/execution-mode.md` | **执行模式定义**：界定默认增强流程（状态回报、影响面报告）与轻量模式、敏捷模式行为。 |

当任何 skill、模板或平台适配规则与 `workflow/workflow-spec.md` 发生冲突时，一律以 `workflow-spec.md` 为准。

## 2. 将规则接入 `verify` 校验器（`checks/*.yaml`）

`checks/` 目录下的四份 YAML 配置直接驱动 `ai-video-workflow verify` 的机器检查：

### `checks/required-files.yaml`

声明所有合法项目必须存在的基础文件：

```yaml
requiredFiles:
  - project.config.yaml
  - 06_执行计划/00_执行计划.md
  - 06_执行计划/01_图片执行计划.md
  - 06_执行计划/02_视频执行计划.md
```

### `checks/project-structure.yaml`

声明步骤目录清单、Step 0 启用时的必需文件，以及 Step 4 发片区块的固定合同小节与排雷标记：

```yaml
directories:
  - 00_前期研究
  - 01_概念策划
  - 02_世界设定
  - 03_分镜与镜头
  - 04_关键帧生成
  - 05_视频生成
  - 06_执行计划
  - 07_发布物料
step0Files:
  - 00_研究总览.md
  - 01_资料索引.md
  - 02_摘录卡片.md
  - 03_主题归纳.md
  - 04_创作简报.md
step4Contract:
  requiredSections:
    - 快速导读
    - 中文完整版本
    - 可复制提示词
  requiredAvoidMarkers:
    - 避免:
    - 避免：
```

### `checks/link-rules.yaml`

强制全项目相对链接，禁止泄露本机盘符、宿主用户目录或 IDE 专属 URI：

```yaml
allowAbsolutePaths: false
forbiddenPrefixes:
  - "file://"
  - "vscode://"
  - "<local-drive>:\\"
```

### `checks/sync-rules.yaml`

声明共享智能体入口（`AGENTS.md`、`文档/智能体工作区/`）以及 `codex`、`cursor`、`claude-code`、`trae` 的运行镜像落位，供 `sync` 与 `verify` 对照校验。

## 3. 规则编写纪律

- **机器校验与人工审美职责分明**：把确定性不变量（缺文件、断链、缺稳定 ID、小节错序、缺少 `避免:`）写进 `checks/` 与 `verify`；把需要导演判断的创作门槛（叙事节奏、避免抽象心理词、画面调度纪律）写进 `quality-gates.md` 与 `skills-longform/`。
- **不在母包通用规则里写死单一模型**：特定模型的语法差异（如 Midjourney 英文参数 vs `gpt-image-2` 中文自然语言）应独立维护在 `workflow/indexes/platform-*.md`，不污染母包通用规则。
- **用显式偏离代替放宽默认值**：当个别项目或镜头确实需要跳过某条结构检查时，应通过 `deviations.yaml` 显式登记带理由的偏离，而不是直接削弱工作流包默认合同。
- **改完必验**：每次调整规则后运行 `pnpm test` 与 `pnpm example:verify`，确认官方示例与契约测试全绿。

## 相关指南

- [创建工作流包](./create-a-pack.md)
- [编写 Skills](./write-skills.md)
- [编写 Templates](./write-templates.md)
- [受支持偏离](../workflow/supported-deviations.md)
