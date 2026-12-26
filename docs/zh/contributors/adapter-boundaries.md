# Adapter 边界

`cranefilm` 的核心不是某一个平台或单一厂商，而是一套文件优先、可验证的 AI 视频创作工作流。

## 母版源

默认母版源是 `packs/official-ai-video/`。

它负责定义：

- 已启用 Step 流程（研究模式为 Step 0 到 Step 7，剧本模式为 Step 1 到 Step 7）
- 交付模板
- 双层 skills（`skills-longform/` 与 `skills/<skill>/SKILL.md`）
- 质量门槛
- 默认增强流程与敏捷模式规则
- 文件合同

任何平台适配都不能重新定义这些规则。

## Adapter 负责什么

Adapter 只负责把同一套工作流映射到特定平台可读取、可审阅或可执行的位置：

- **原生 IDE 运行镜像与开放标准技能**：Codex、Cursor、Claude Code、Trae 将规则与技能同步到各自原生运行目录；`sync` 同时自动维护通用开放标准 `.agents/skills/`（9 套技能）与 4 份托管轻量宿主引导（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`），服务 Antigravity、Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode 等客户端。
- **Cherry Studio**：通过项目工作目录、`AGENTS.md` 与 `.agents/skills/` 协作，绝不生成或覆盖宿主记忆/人设文件（`SOUL.md`、`USER.md`、`memory/`）。
- **Obsidian**：将步骤文件单向投影为只读审阅 vault（`_views/obsidian/`），用于总览审阅、跨阶段单镜联查与个人笔记（`04_个人笔记/`）。
- **MCP**：将项目暴露为 **12 项静态只读资源**（+ 3 套动态模板）、**6 条 Prompt** 与 **13 件工具**（12 件只读查询/诊断工具 + 唯一受控写入 `.cranefilm/review-queue/` 的 `review_push`），并在 CraneFilm 提供 **11 家客户端一键复制配置**（详见 [MCP Adapter](./mcp-adapter.md) 与 [外部 AI 协作全景](../ide-integrations/external-ai-collaboration.md)）。
- **LibTV 与即梦（Dreamina）**：LibTV 在显式费用确认前提下将 Step 2/4/5/6 素材投影到画布执行；即梦通过 `.cranefilm/dreamina-bindings.json` 纯本地离线共享画布绑定与参考图 SHA-256 上传指纹，零密钥、零额度。

## Adapter 不能做什么

- 不能创建第二套 Step 工作流或相互竞争的创作数据库。
- 不能把平台专属字段提升为母包通用规则。
- 不能绕过 Step 3 与 Step 4 的帧级对齐，也不能削弱 Step 4/5 固定提示词合同。
- 不能手改三份自动只读发片总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），也不能篡改 `.cranefilm/shot-overrides.json`。
- 不能在项目文档中写入绝对路径、盘符路径、`file://` 或 IDE 专属 URI。
- 不能把执行状态（`.libtv/`、`.cranefilm/`）伪装成上游创作事实源。
- 不能把宿主级记忆、persona 文件、平台缓存或凭据复制进共享项目事实源。

## 已落地适配栈与新 Adapter 准入清单

早期路线图规划的核心适配层——**Obsidian 审阅投影**、**原生 IDE 镜像与 `.agents/skills/` 开放标准**、**MCP 服务（13 工具 / 12 静态资源 / 6 Prompt）**、**跨智能体工作区一致性**、**桌面端 11 家外部 AI 协作**、**即梦本地离线绑定共享** 以及 **LibTV 素材执行适配**——均已落地主线并通过回归验证。

后续新增任何 Adapter 或扩展既有适配前，必须明确定义：

1. 输入与输出范围（一律使用项目内相对路径）。
2. `syncDirection`——遵守 `schemas/agent-adapter-contract.schema.json` 的智能体 Adapter 必须声明三个 Schema 枚举值之一（`runtime-mirror`、`one-way-project-to-adapter` 或 `read-only-context`）；素材执行类适配层（如下文 LibTV 素材 Adapter）遵循专门的 LibTV 素材执行边界，不纳入 `*.contract.json`。
3. 失败回退机制（绝不静默覆盖用户文件）。
4. 自动化验证命令与零额度测试夹具。
5. 完整满足 [智能体 Adapter Contract](./agent-adapter-contract.md) 检查清单。

## LibTV 素材 Adapter

`cranefilm libtv ...` 是可选的 LibTV 素材执行适配层。

### 职责范围

- 把 Step 2 锚点图（角色三视图、场景图）上传为 LibTV image 节点。
- 为 Step 4 关键帧创建 image 节点，并建立指向锚点的引用边。
- 为 Step 5 视频创建 video 节点，并建立指向关键帧与锚点的引用边。
- 在显式确认后通过 LibTV HTTP API 执行生图/生视频，并将执行状态记录到 `.libtv/state.json`。
- 把生成结果直接下载到对应实体目录或对称三级镜头目录（无 `_媒体/`）：Step 2 参考图进 `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`，Step 4 关键帧进 `04_关键帧生成/<场>/<镜头组>/<镜头>/`，Step 5 视频进 `05_视频生成/<场>/<镜头组>/<镜头>/`（尾帧衔接帧进 `05_视频生成/_衔接帧/`）。
- 对成功保存、拿不到 URL、本地保存失败三种结果均自动写入 `素材记录/` 与 `素材记录/生成批次/`；审核状态与选用始终只由人写。
- 支持两阶段审阅与精修：`libtv review`（`direct` / `refine` / `regenerate`）→ `libtv refine`（强制要求显式 `--allow-generation`）→ `libtv approve`（`finalNodeId`，状态 `final_approved`）。
- 手动下载的本地素材经 `media ingest` / `media import-batch` 纳入同一套目录与素材记录；已审不可用且未选用的本地大文件经 `media prune` 安全清理。

### 不负责项与边界规则

- 不负责剧情/分镜设计，不实现 `script storyboard`，也不允许根据画布状态反写 Step 源文件。
- Step 文件始终是唯一创作事实源；`.libtv/` 为 gitignored 的本地执行面；`outputs/` 只放 Step 6 成片与粗剪素材包。
- 关键帧必须经人工通过（`libtv approve`）后才允许生视频；边序写入 `imageListOrder` / `mixedListOrder` 并由 `libtv verify-order` 校验（详见 [LibTV 素材 Adapter](./libtv-asset-adapter.md)）。
