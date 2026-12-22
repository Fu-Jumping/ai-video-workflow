# MCP Adapter

MCP adapter 把 `ai-video-workflow` 项目作为只读上下文暴露给智能体客户端，并提供受控的集中审核推送入口 `review_push`。

MCP adapter 的起点是 resources、prompts 和只读 tools；除显式推送待审批次的 `review_push`（仅写 `.avw/review-queue/`，不改动步骤源文件）外，它不能变成第二套工作流来源，也不能静默编辑项目正文文件。

## 目的

这个 adapter 帮助智能体理解项目，而不是猜仓库结构：

- 当前使用哪个 workflow pack
- 哪些已启用步骤文件定义了项目；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7
- 项目里有哪些镜头
- 每个镜头对应哪些 Step 3、Step 4、Step 5 和 Step 6 文件
- 关键帧/锚点的 LibTV 审阅决策与精修轮数
- 故事、图像提示词、运动或执行计划修改应该改哪个源文件
- 修改后应该运行哪些验证命令
- 生成的 `_views/obsidian/` 观看层在哪里打开

Step 文件仍然是事实源。

## 步骤源文件只读边界

MCP adapter 是上下文、诊断与集中审阅交接入口，不是步骤源文件编辑器、Obsidian 同步层或 LibTV 执行层。

adapter contract 中以 `syncDirection: "read-only-context"` 约束步骤源文件边界。这意味着：

- 读取项目 Step 文件和 pack metadata
- 暴露稳定的 resources 和 prompts
- 诊断与查询 tools 保持只读，报告无效或缺失文件而不是自动修复
- 所有步骤正文编辑仍然回到普通 workspace 工具和源 Step 文件
- 只把 `_views/obsidian/` 指给用户作为生成观看层
- 唯一的写工具 `review_push` 仅向 `.avw/review-queue/` 推送待审批次摘要，不改动步骤源文件

## Resources

Resources 应该暴露稳定的、项目相对的上下文。建议资源包括：

- `ai-video-workflow://project/summary`
- `ai-video-workflow://project/config`
- `ai-video-workflow://libtv/status`
- `ai-video-workflow://review/annotations`（直读 `.avw/review-annotations.json` 返回结构化待返修工单，零全量扫盘）
- `ai-video-workflow://review/queue`（严格零写盘返回待审批次、已审分页摘要、归档数与未推送改动摘要）
- `ai-video-workflow://media/status`（严格零写盘汇总镜头关键帧/视频/衔接帧、跨端 `.avw/references.json` 参考库与 Step 2 实体设定图齐备度，外链查询参数已剥离）
- `ai-video-workflow://dreamina/status`（严格零写盘离线读取 `.avw/dreamina-bindings.json` 画布绑定与参考图上传指纹映射，零凭据）
- `ai-video-workflow://pack/official-ai-video/overview`
- `ai-video-workflow://workflow/steps`
- `ai-video-workflow://workflow/step/{step}`（动态资源模板，覆盖 `0`–`7`）
- `ai-video-workflow://shots/index`
- `ai-video-workflow://shots/{shotId}`（动态资源模板）
- `ai-video-workflow://handoff/project`
- `ai-video-workflow://verification/commands`

> 当前共暴露 **12 项静态只读资源** 与 3 套动态资源模板（`workflow/step/{step}`、`workflow/step/{step}/{directory}`、`shots/{shotId}`）。

Resource 正文应使用项目相对路径。不要暴露盘符路径、`file://` 链接、IDE URI 或机器本地绝对路径。

MCP context 可以提示用户去 `_views/obsidian/` 查看生成视图，但生成的 Obsidian 文件不能反向作为源文件输入。

## Prompts

Prompts 应该是可直接复制的常见智能体任务交接模板：

- `review_project`
- `inspect_shot`
- `revise_storyboard`
- `revise_image_prompt`
- `revise_video_prompt`
- `verify_project`

Prompt 文案必须告诉智能体：

- 先读取源 Step 文件
- 需要修改时只编辑源 Step 文件
- 不要把 Obsidian 投影、IDE runtime mirror 或 MCP resources 当作源文件编辑
- 把 `_views/obsidian/04_个人笔记/` 视为用户观察记录；它不能替代 Step 文件
- 修改后运行验证

内容修改边界（D64 现行结构，`content.format_version: 1`）：

- 角色、场景、道具与风格设定修改写入 `02_世界设定/<类别>/<对象名>/` 源文件，不要手改只读自动生成的 `02_世界设定/00_设定总表.md`
- 故事、分镜、关键帧图片提示词与视频提示词正文均唯一写入 `03_分镜与镜头/` 镜头与分镜源文件，修改后运行 `ai-video-workflow content assemble --project <path>` 自动刷新 `02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md`
- 严禁手改 3 份自动只读总单；严禁篡改 `.avw/shot-overrides.json`（桌面端手工锁定记录），修改 `03_分镜与镜头/` 后须留意 CLI/MCP 的锁定提示
- 执行组织和落地信息回到 `06_执行计划/`（Step 6，`03_剪映后期剪辑清单.md` 由 `content assemble` 自动生成）
- 发布物料文案修改回到 `07_发布物料/`（Step 7）
- 仅历史旧格式项目（未声明 `content.format_version`）才分别编辑旧 Step 3 / Step 4 / Step 5 单文件

## Tools

只读查询与诊断 tools（共 12 件，全部 `readOnly: true`、严格零写盘、输出全量路径脱敏与外链敏感参数剥离）：

- `get_project_summary`：返回与 `ai-video-workflow://project/summary` 同构的轻量项目摘要（含 `workflow`、`shotCount`、`lockedShotCount`、`libtvSummary`、`steps`、`verificationCommands`、`editBoundaries`、`viewLayers`、`mcpCapabilities`，不再倾倒全量 `shots[]` 与 `libtv` 明细数组）。
- `get_libtv_status`：直接读取 `.libtv/state.json` 并执行路径脱敏，不触发全盘分镜扫描。
- `list_shots`：返回统一分页信封 `{ total, offset, limit, hasMore, items }`，支持可选参数 `sceneId`、`groupId`、`query`、`hasOverrides`、`offset`（默认 `0`）、`limit`（默认 `50`，上限 `200`）与 `detail`（`"summary"` 默认精简视图或 `"full"` 完整视图）。
- `get_shot_context`：按 `shotId` 返回单镜完整只读上下文（含 `sceneId`、`storyboards`、`effectiveKeyframeSkipped` 与 `.avw/shot-overrides.json` 轻量锁定摘要，不含大段 `manualPrompt` 正文）。
- `list_open_annotations`：直读 `.avw/review-annotations.json` 返回结构化返修工单（支持可选 `includeResolved?: boolean`，默认仅列 `open` 未解决工单），不触发全盘分镜扫描并对输出执行路径脱敏。
- `run_project_verify`：调用现有 verifier 并返回经路径脱敏的校验结果；支持可选参数 `step`（`0..7`）、`strict` 与 `includeAdvice`（开启后附带 `doctor` 分组与修复建议）。它不能修复文件、同步 runtime mirror、导出 Obsidian vault，也不能触发生成平台。
- `analyze_impact`：按 `keyword`（关键词，如角色/场景/道具/意象）或 `imageNode`（LibTV 图片节点 ID，二选一）只读追踪下游受影响文件与镜头，零写盘。
- `check_project_freshness`：检查 Step 1/2/3 与 Obsidian 视图之间的上下游文档时效（可选 `thresholdSeconds`，默认 `2`），无需读取 `project.config.yaml` 或扫描整棵内容树。
- `lint_project_prompts`：对 Step 3/4/5 执行只读提示词质量红线检查（可选 `step: 3 | 4 | 5`），附带按规则聚合计数与修改建议；`project.config.yaml` 损坏时仍可安全回退诊断。
- `get_review_queue_status`：只读查询审阅基线状态、待审批次、已审分页（`resolvedLimit` 1–200 默认 20、`resolvedOffset` 默认 0）、归档计数与未推送正式文件改动；可选 `includeChecks`（默认 `false`）与 `includeDiffs`（默认 `false`，开启返回脱敏前后差异），损坏基线时显式报告且严格零写盘。
- `list_media_status`：汇总镜头关键帧、镜头视频、设定图与衔接帧记录、跨端参考库 `.avw/references.json`（可选 `includeReferences`，默认 `true`）及 Step 2 实体设定图齐备度（可选 `includeSettings`，默认 `true`）；损坏 `.avw/references.json` 显式诊断且不写 `.bak`，外链敏感查询参数自动剥离。
- `get_dreamina_status`：纯本地离线只读查询 `.avw/dreamina-bindings.json` 中的即梦画布绑定与参考图 SHA-256 上传指纹映射，零写盘、不建 `.avw/`、不写 `.bak`、零凭据。

集中审核推送 tool（共 1 件，`readOnly: false`；总计 **13 件工具**）：

- `review_push`：在外部智能体通过普通 workspace 工具完成正式步骤文件改稿，并运行 `content assemble` 与 `verify` 之后，将相对 `.avw/review-baseline/` 的变更摘要与校验结果写入 `.avw/review-queue/<batch-id>.json`（等价于 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`）；支持可选参数 `resolves?: string[]`（等价于 `--resolves <ANN-xxx>`），在推审时自动将对应待返修工单核销为 `resolved` 并重投影 `文档/智能体工作区/待返修批注.md`。
  - 新建项目已自动初始化 `.avw/review-baseline/`；若接手尚无基线的老项目，须在**改稿前**先确认或初始化基线（`review baseline-init`），严禁改稿后再建基线。若无基线时直接调用 `review_push`，工具会自动建立初始基线并返回明确告警，提示本次未包含前置改稿差异。
  - 若导演在桌面端发起「提修改」，外部智能体应优先通过 `list_open_annotations`、`ai-video-workflow://review/annotations`、`ai-video-workflow review annotations --project <path>` 或 `文档/智能体工作区/待返修批注.md` 读取待办工单，完成返修后在 `review_push({ resolves: ["ANN-001"] })` 中一并核销。

## 禁止写入

MCP adapter 不能写入：

- `00_前期研究/`（启用 Step 0 时）
- `01_概念策划/`
- `02_世界设定/`
- `03_分镜与镜头/`
- `04_关键帧生成/`
- `05_视频生成/`
- `06_执行计划/`
- `07_发布物料/`
- `_views/obsidian/` 下的生成 Obsidian 投影目录，包括 `00_开始审阅/`、`01_阶段审核/`、`02_按镜头联查/`、`03_审阅工具/` 和 `投影清单.json`
- `.obsidian/`
- `.codex/`
- `.cursor/`
- `.claude/`
- `.trae/`
- `.agents/` 与 4 份轻量宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`）
- LibTV 执行状态、`.avw/references.json`、`.avw/dreamina-bindings.json`（只读工具严格零写盘，损坏文件绝不自动写 `.bak`）
- 本地绝对链接

任何未来写入工具都需要单独实施计划、显式 opt-in、源文件边界、冲突处理和测试。

## 验证

adapter 应分层验证：

1. Contract fixture：`mcp.contract.json` 使用 `read-only-context` 作为项目正文边界（仅显式 `review_push` 写入 `.avw/review-queue/`）。
2. Context builder：项目摘要和镜头映射是确定性的。
3. Server registry：resources、prompts 和 tools 暴露预期名称与 `readOnlyHint` 标记（`review_push` 为 `false`，其余查询与校验工具为 `true`）。
4. 安全检查：输出使用项目相对路径，且不编辑任何步骤源文件。
5. 项目验证：现有 workflow checks 仍然通过。

已实现命令：

```bash
ai-video-workflow mcp-context --project <path>
ai-video-workflow mcp-server --project <path>
```

`mcp-server` 应该是长时间运行的 stdio server。不要把它放进必须退出的验证脚本。

## 本地设置

### 桌面端一键复制配置（推荐）

在桌面端打开创作项目后，进入「项目配置 → 外部 AI 协作」页签（`#/project-config?tab=collab`），可为 **11 家客户端**（单行清爽布局：5 枚高频快捷芯片 **Cursor、Claude Code、Codex、Trae、Antigravity** + 同行 6 家「更多客户端」下拉 **Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode、Cherry Studio**）按各客户端官方格式一键复制 MCP 配置，并支持两种启动模式切换：

- **随包免安装模式**：复用桌面端内置运行环境与随包解包的 `out/main/mcp-entry.mjs`（通过 `ELECTRON_RUN_AS_NODE=1` 拉起 stdio MCP），无需额外全局安装 `ai-video-workflow` CLI；
- **全局命令行模式**：指向已安装的 `ai-video-workflow mcp-server --project <project-path>`。

### 手动通过 CLI 配置

先构建 CLI：

```bash
pnpm build
```

需要能自动退出的烟测命令时，使用：

```bash
pnpm example:mcp-context
```

只有在 MCP 客户端配置或明确需要长时间运行 stdio server 的终端里，才使用 server 命令：

```bash
ai-video-workflow mcp-server --project <project-path>
```

客户端配置应指向已构建的 CLI 或 package binary，并传入：

```text
mcp-server --project <project-path>
```

server 只绑定一个项目路径。每个项目单独启动一个 server。

## 排障

`mcp-server` 支持启动零扫盘与坏配置容错：即使 `project.config.yaml` 受损或部分步骤目录缺失，服务仍会完成 MCP 握手并暴露 **12 个静态资源描述、6 个 Prompt 与 13 个 Tool**（动态资源模板在配置修复前安全返回空列表），方便智能体直接调用 `run_project_verify`（可开启 `includeAdvice: true`）、`lint_project_prompts`、`check_project_freshness` 等只读工具拿到精确原因并协助修复；遇到损坏的 `.avw/references.json`、`.avw/dreamina-bindings.json` 或审阅基线时，所有只读工具均如实返回结构化错误并严格保持零写盘（不建 `.avw/`、不生成 `.bak`）。

如果客户端没有显示 resources、prompts 或 tools：

- 先运行 `ai-video-workflow mcp-context --project <project-path>`，确认它能成功退出
- 检查项目是否有 `project.config.yaml`
- 检查当前项目已启用步骤目录是否都存在
- 运行 `ai-video-workflow verify --project <project-path> --ide codex`

如果某个镜头没有出现在 MCP resources 中：

- D64 结构项目（`content.format_version: 1`）：确认该镜头在 `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` 下有 `00_镜头-NNN[_短标题].md` 与 `分镜-NN.md`，并已运行 `ai-video-workflow content assemble --project <project-path>` 刷新 `00_设定总表.md`、`完整视频提示词预览` 与 04/05 顶层发片总单
- 仅历史旧格式项目（缺 `content.format_version`）：确认该镜头在旧 `03_分镜脚本/` 下有 Markdown 文件且链接到旧 Step 4 与 Step 5
- 重新运行 `mcp-context` 并检查 `shots` 数组

如果 verification 报错：

- 修改源 Step 文件
- 不要修改 MCP resources、生成的 Obsidian 投影文件或 IDE runtime mirror
- 修改后重新运行 verification

## 未来步骤文件写入工具

直接修改步骤源文件的写入工具明确不属于当前范围。添加任何步骤文件写入工具之前必须定义：

- 每个 tool 可以编辑哪些 Step 文件
- 如何发现冲突
- 如何保留用户修改
- 变更是 patch 还是整段重写
- 修改后如何运行验证
- 如何报告需要重新生成投影或 runtime mirror

在这些设计完成前，MCP 对步骤源文件保持只读上下文边界（仅显式 `review_push` 工具允许写入 `.avw/review-queue/` 推送集中审阅批次）。
