# 编写 Templates

交付模板决定了 `init` 播种出的初始项目骨架，也是外部 AI 在 Step 0–7 写作时的结构参照。让模板与解析器及 `template-index.md` 严格对齐，才能确保新项目开箱通过 `content assemble` 与 `verify`。

## 1. 模板目录布局（`templates/`）

在 `packs/<pack-name>/templates/` 下直接使用与生成项目一致的标准目录名：

```text
templates/
├── 00_前期研究/             # 00_研究总览.md ~ 04_创作简报.md
├── 01_概念策划/             # 00_决策记录.md、01_自由抽卡沙盒.md、故事内核.md、剧本.md
├── 02_世界设定/             # 00_设定总表.md + 角色/场景/道具/风格 单实体示例
├── 03_分镜与镜头/           # 00_镜头总表.md、01_分镜总表.md、场-XXX/镜头组-XXX/镜头-NNN/分镜-NN.md
├── 04_关键帧生成/           # 00_图片发片提示词总单.md（只读发片总单模板）
├── 05_视频生成/             # 00_视频发片提示词总单.md（只读发片总单模板）
├── 06_执行计划/             # 00~03 核心执行单 + 可选协同与状态回报模板
├── 07_发布物料/             # 00_发布总表.md ~ 04_封面文案.md
├── 素材记录/                # 00_素材记录说明.md
└── 工作记录/                # 00_工作记录说明.md、交接/00_交接模板.md、修改提案/00_修改提案模板.md
```

不要随意改名核心步骤目录，也不要重新引入 `_媒体/` 等额外嵌套层级——`init`、`content assemble`、`verify` 与 AVW Desktop 都依赖这些规范路径。

## 2. 与 `template-index.md` 保持 1:1 双向对等

`packs/<pack-name>/workflow/indexes/template-index.md` 必须与 `templates/` 目录保持 **严格的 1:1 双向对等**：

- `templates/` 下的每一份 `.md` 模板文件，都必须在 `workflow/indexes/template-index.md` 中登记其相对路径、对应步骤与用途。
- `workflow/indexes/template-index.md` 中列出的每一条模板路径，都必须在 `templates/` 下真实存在。
- 模板层与技能层严格分开（`skills-longform/` 与 `skills/<skill>/SKILL.md` 登记在 `skill-index.md`，不要混入 `template-index.md`）。

仓库自动化测试会直接校验这份双向对等关系，漏登或死路径都会导致测试失败。

## 3. 必须保留的解析器与格式契约

定制模板时，以下机器解析锚点不可破坏：

### Step 2 单实体设定模板

- 按 `02_世界设定/<角色|场景|道具|风格>/<示例名>/00_<示例名>.md` 存放，保证目录名、文件名与一级标题 `# <示例名>` 三者一致。
- 保留 6 类稳定 ID 占位字段（`- ID：<前缀>-<24位小写十六进制>`，前缀对应 `chr-`、`scn-`、`sta-`、`ang-`、`prop-`、`sty-`）。
- 保留 `02_世界设定/00_设定总表.md` 的只读自动汇总定位。

### Step 3 分镜与 `#### 关键帧 NN` 格式约束

- 在 `00_镜头总表.md`、`01_分镜总表.md`、`00_场总览.md`、`00_镜头组总览.md` 与 `00_镜头-NNN.md` 中完整保留成对的 `<!-- avw:auto:start/end name=... -->` 与 `<!-- avw:manual:start/end name=... -->` 标记，确保 `content assemble` 只刷新自动区、不伤及人工正文。
- 在 `分镜-NN.md` 中保留固定三段（本段正文含 `分镜时长`、`## 二、关键帧`、本段视频提示词片段）。每个关键帧**必须**使用四级标题 `#### 关键帧 NN`（两位整镜连续编号，如 `#### 关键帧 01`、`#### 关键帧 02`，跨分镜不重启 `01`），否则 `content assemble` 无法将其提取到 Step 4 发片总单。
- 保留 `分镜-NN-无关键帧示例.md` 作为敏捷直出或 0 帧分镜的写法示例。

### Step 4 与 Step 5 发片总单合同

- Step 4（`04_关键帧生成/00_图片发片提示词总单.md`）：保留 `快速导读`、`中文完整版本`、`可复制提示词`、末尾 `避免:` 及模型所需的 `## 平台执行参数`。
- Step 5（`05_视频生成/00_视频发片提示词总单.md`）：保持固定顺序（`元信息`、`可复制提示词`、`负面约束`、`平台执行设置`、`参考素材映射`）并明确 `无配乐、无字幕`。

## 4. 部分自定义 Pack 的自动回退机制

如果你在 `packs/<your-pack>/` 下只定制了一部分模板（例如只覆盖 Step 1 与 Step 6），运行 `ai-video-workflow init --pack <your-pack>` 时，未提供的模板与 `starters/` 会自动回退到 `packs/official-ai-video/templates/`，保证轻量自定义包依然开箱可运行。

## 相关指南

- [创建工作流包](./create-a-pack.md)
- [编写 Rules](./write-rules.md)
- [编写 Skills](./write-skills.md)
- [Step 3：分镜与镜头树](../workflow/step-03-storyboard.md)
