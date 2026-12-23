# 外部 AI 协作全景（11 家客户端与 MCP）

`ai-video-workflow` 天生面向 **「人类导演桌面工作台 + 外部 AI 助手」** 双端协作设计。你可以把 AVW Desktop 用于可视化审片、暗房选片、锁定提示词与粗剪出片，同时把自己最顺手的外部 AI 编程/写作客户端接入同一份本地作品文件夹，通过开放标准技能、只读自查工具与集中审核流程安全协作。

## 支持的 11 家外部 AI 客户端矩阵

在桌面端 **「项目配置 → 外部 AI 协作」**（`#/project-config?tab=collab`）中，全部 **11 家客户端** 均支持一键复制官方格式 MCP 配置：

### 高频常用（5 枚快捷芯片）

| 客户端 | 规则与技能接入层 | 一键复制 MCP 配置格式 | 专属说明 |
| --- | --- | --- | --- |
| **Cursor** | `.cursor/rules/`、`.cursor/skills/`、`.cursor/ai-video-workflow/` + `AGENTS.md` + `.agents/skills/` | `.cursor/mcp.json` 或 `~/.cursor/mcp.json`（`mcpServers` JSON） | [Cursor](./cursor.md) |
| **Claude Code** | `CLAUDE.md`、`.claude/commands/`、`.claude/skills/`、`.claude/ai-video-workflow/` + `AGENTS.md` + `.agents/skills/` | `.mcp.json`（含 `type: "stdio"`）+ `claude mcp add` 命令 | [Claude Code](./claude-code.md) |
| **Codex** | `.codex/skills/`、`.codex/ai-video-workflow/` + `AGENTS.md` + `.agents/skills/` | `~/.codex/config.toml`（TOML）+ `codex mcp add` 命令 | [Codex](./codex.md) |
| **Trae** | `.trae/rules/`、`.trae/skills/`、`.trae/documents/ai-video-workflow/`、`.trae/specs/ai-video-workflow/` + `AGENTS.md` + `.agents/skills/` | Trae 设置 → MCP（`mcpServers` JSON） | [Trae](./trae.md) |
| **Antigravity** | 开放标准 `AGENTS.md` + `.agents/skills/` | `~/.gemini/antigravity/mcp_config.json`（`mcpServers` JSON） | 见本页 |

### 更多客户端（同行 6 家下拉切换）

| 客户端 | 引导与技能接入层 | 一键复制 MCP 配置格式 | 兼容说明 |
| --- | --- | --- | --- |
| **Windsurf** | 托管 `.windsurfrules` 轻量引导 + `AGENTS.md` + `.agents/skills/` | `~/.codeium/windsurf/mcp_config.json`（`mcpServers` JSON） | 尊重自定义 `.windsurfrules`，绝不覆盖 |
| **Cline** | 托管 `.clinerules` 轻量引导 + `AGENTS.md` + `.agents/skills/` | `cline_mcp_settings.json`（`mcpServers` JSON） | 尊重自定义 `.clinerules`，绝不覆盖 |
| **Gemini CLI** | 托管 `GEMINI.md` 轻量引导 + `AGENTS.md` + `.agents/skills/` | `.gemini/settings.json` / `~/.gemini/settings.json` + `gemini mcp add` | 尊重自定义 `GEMINI.md`，绝不覆盖 |
| **VS Code (Copilot)** | 托管 `.github/copilot-instructions.md` 轻量引导 + `AGENTS.md` + `.agents/skills/` | `.vscode/mcp.json`（`servers` + `type: "stdio"`） | 尊重自定义 Copilot 引导，绝不覆盖 |
| **OpenCode** | 开放标准 `AGENTS.md` + `.agents/skills/` | `opencode.json`（`mcp.servers` + `type: "local"`）+ `opencode mcp add` | 全局命令行模式下提供 CLI 一行添加命令 |
| **Cherry Studio** | 共享 `AGENTS.md` + `.agents/skills/` | 逐项一键复制 STDIO 表单字段（名称、类型、命令、参数、环境变量） | 保留 `SOUL.md`、`USER.md`、`memory/`；见 [Cherry Studio](./cherry-studio.md) |

## 桌面端双模式一键配置（随包免安装 vs 全局 CLI）

在 AVW Desktop 打开作品后进入 **「项目配置 → 外部 AI 协作」**（`#/project-config?tab=collab`），软件会以纯只读、零写盘方式自动探测两种启动方式，并按客户端官方语法生成可直接粘贴的配置：

1. **随包免安装 MCP（推荐）**：直接复用桌面端内置 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`）与随包解包的 `out/main/mcp-entry.mjs` 入口，经 stdio 提供完整 MCP 服务。无需在本机单独安装 Node.js、pnpm 或全局 `ai-video-workflow` CLI。
2. **全局命令行 MCP**：指向本机已安装的 `ai-video-workflow mcp-server --project <project-path> --ide <ide>`（开发态自动回退至工作区 `apps/cli/dist/index.js`）。

同一页签还提供两项高频协作工具：

- **多宿主 IDE 批量同步**：在跨进程写锁保护下，勾选同步 `codex` / `cursor` / `claude-code` / `trae` 运行镜像并按需切换主 IDE。
- **12 场景精准交接提示词生成器**：覆盖 `onboarding`、`overview`、`step0`–`step7`、`darkroom`、`review` 12 个工作场景，一键生成附带项目规格、待返修 `ANN-xxx` 工单、`.avw/shot-overrides.json` 手工锁定提醒与收尾命令的交接提示词。

## `.agents/skills/` 开放标准技能与 4 份托管轻量引导

每次运行 `init` 或 `sync`，CLI 都会在作品根目录自动维护两层跨工具开放标准入口：

### 1. `.agents/skills/`（9 套开放标准技能）

自动从 `packs/official-ai-video/skills/` 同步以下 9 套工作流技能：

- `film-workflow` —— 总控路由、影响面分析与返修调度
- `film-researcher` —— Step 0 真实资料考据与 `SRC-xxxx` 来源台账
- `film-planner` —— Step 1 决策访谈、自由抽卡沙盒、故事内核与剧本
- `film-setter` —— Step 2 单实体一目录世界设定与稳定编号
- `film-storyboarder` —— Step 3 四层分镜镜头树与关键帧组织
- `film-image-prompter` —— Step 4 关键帧图片提示词编写与模型规范
- `film-video-prompter` —— Step 5 Seedance / 即梦视频提示词编写
- `film-producer` —— Step 6 执行计划、素材收编与粗剪交付
- `film-publisher` —— Step 7 多平台发布文字物料

### 2. 4 份带托管标记的轻量宿主引导

为了让更多客户端开箱就能找到 `AGENTS.md` 与 `.agents/skills/`，`sync` 会写入 4 份首行带 `<!-- ai-video-workflow:managed-host-pointer -->` 标记的轻量引导文件：

- `GEMINI.md`（Gemini CLI）
- `.windsurfrules`（Windsurf）
- `.clinerules`（Cline）
- `.github/copilot-instructions.md`（GitHub Copilot）

**自定义保护承诺**：如果项目中已存在上述任一文件，且首行**不含** `<!-- ai-video-workflow:managed-host-pointer -->` 托管标记，`sync` 绝不覆盖你的自定义规则，并会在输出中明确列出已保留的自定义宿主文件。

## 完整 MCP 能力清单（13 工具、12 静态资源、6 条 Prompt）

项目级 MCP 服务（`ai-video-workflow mcp-server --project <project-path>`）支持 **启动零扫盘与坏配置容错** —— 即使 `project.config.yaml` 受损或部分步骤目录缺失，服务仍能完成 MCP 握手，让外部 AI 直接调用诊断工具定位并协助修复问题。

### 13 件 MCP 工具（12 只读 + 1 受控推审）

| 工具名称 | 写入边界 | 核心作用 |
| --- | --- | --- |
| `get_project_summary` | 只读 | 返回轻量项目摘要（`workflow`、`shotCount`、`lockedShotCount`、`libtvSummary`、`steps`、`verificationCommands`、`editBoundaries`、`viewLayers`、`mcpCapabilities`）。 |
| `get_libtv_status` | 只读 | 直读 `.libtv/state.json` 并脱敏路径，不触发全盘分镜扫描。 |
| `list_shots` | 只读 | 分页列举镜头（`offset`、`limit` 最高 200），支持按 `sceneId`、`groupId`、`query`、`hasOverrides` 筛选及 `detail: "summary" \| "full"`。 |
| `get_shot_context` | 只读 | 返回单镜完整只读上下文，含 `storyboards`、`effectiveKeyframeSkipped` 与 `.avw/shot-overrides.json` 轻量锁定摘要。 |
| `run_project_verify` | 只读 | 执行结构与契约校验（支持 `step`、`strict` 与 `includeAdvice` 附带 `doctor` 修复建议），绝不自动改文件。 |
| `list_open_annotations` | 只读 | 直读 `.avw/review-annotations.json` 获取导演签发的返修工单（`ANN-xxx`，可选 `includeResolved`）。 |
| `analyze_impact` | 只读 | 按关键词 `keyword` 或 LibTV `imageNode`（二选一）追踪下游受影响文件与镜头，零写盘。 |
| `check_project_freshness` | 只读 | 检查 Step 1/2/3 与 Obsidian 投影之间的上下游修改时间差（可选 `thresholdSeconds`，默认 `2`）。 |
| `lint_project_prompts` | 只读 | 对 Step 3/4/5 执行只读 Prompt Linter 体检（可选 `step: 3 \| 4 \| 5`），附带按规则统计与改法建议。 |
| `get_review_queue_status` | 只读 | 查询审阅基线状态、待审批次、已审分页、归档数与未推送正式改动（可选 `includeChecks`、`includeDiffs`）。 |
| `list_media_status` | 只读 | 汇总关键帧/视频/衔接帧/设定图、跨端参考库 `.avw/references.json`（`includeReferences`）与 Step 2 实体设定图齐备度（`includeSettings`）。 |
| `get_dreamina_status` | 只读 | 纯本地离线查询 `.avw/dreamina-bindings.json` 画布绑定与参考图 SHA-256 上传指纹映射。 |
| `review_push` | 受控写入（仅写 `.avw/review-queue/`） | 将相对 `.avw/review-baseline/` 的正式文件改动与校验结果推送至桌面 `#/review`；传入 `resolves: ["ANN-001"]` 可同步核销已处理的返修工单。 |

### 12 项静态只读资源（外加 3 套动态资源模板）

- `ai-video-workflow://project/summary`
- `ai-video-workflow://project/config`
- `ai-video-workflow://libtv/status`
- `ai-video-workflow://review/annotations`
- `ai-video-workflow://review/queue`
- `ai-video-workflow://media/status`
- `ai-video-workflow://dreamina/status`
- `ai-video-workflow://pack/<pack>/overview`
- `ai-video-workflow://workflow/steps`
- `ai-video-workflow://shots/index`
- `ai-video-workflow://handoff/project`
- `ai-video-workflow://verification/commands`
- 动态模板：`ai-video-workflow://workflow/step/{step}`、`ai-video-workflow://workflow/step/{step}/{directory}`、`ai-video-workflow://shots/{shotId}`。

### 6 条内置协作 Prompt

`review_project`、`inspect_shot`、`revise_storyboard`、`revise_image_prompt`、`revise_video_prompt`、`verify_project`。

## 安全协作边界（D1 / D4 / D5）

1. **单一事实源与三份自动只读总单**：外部 AI 只编辑规范的步骤 Markdown 源文件（`00_前期研究/`–`03_分镜与镜头/`、`06_执行计划/`、`07_发布物料/`），**严禁手改**三份由 `content assemble` 自动生成的只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）。
2. **桌面手工锁定防覆盖**：`.avw/shot-overrides.json` 记录导演在桌面端手工锁定的提示词与覆写，外部 AI 严禁直接修改或删除；当 `review push` 检测到锁定冲突时，会明确提示并交由导演在 `#/review` 裁定。
3. **零静默写盘、零本机路径与凭据泄露**：全部 12 项只读 MCP 工具严格零写盘（即便遇到损坏 JSON 也绝不建 `.avw/` 或 `.bak`），所有返回路径统一脱敏为项目内相对路径，外部网址自动剥离查询签名与内嵌凭据。
4. **零未经授权额度消耗**：MCP 与常规 CLI 命令绝不会在未经人类确认的情况下消耗生图或生视频积分。
5. **正式文稿严禁本机绝对路径**：凡被剧本、设定或分镜正式采纳的外部图片、视频或参考文档，一律通过 `ref ingest` 或 `media ingest` 复制收编进项目目录，严禁在 Markdown 正文写入盘符或宿主用户目录。

## 素材来源留痕与即梦离线跨端共享速查

### `ref ingest` 与 `media ingest` 来源留痕

```powershell
# 一键复制收编外部参考图片、视频或文档至项目并同步 .avw/references.json
ai-video-workflow ref ingest <local-file-or-dir> --project <project-path> `
  --title "雨夜霓虹街巷氛围" --platform "Midjourney" --model "v8.2" `
  --prompt "wet cobblestone alley at dusk" --note "色调参考" --tags "光影,街巷"

# 只读列出已收编参考素材与参考文档（all | image | video | document）
ai-video-workflow ref list --project <project-path> --kind all

# 收编外部生成的关键帧、镜头视频、设定锚点或参考图，完整记录来源
ai-video-workflow media ingest --project <project-path> `
  --target "镜头-001/关键帧-01" --file "<local-image>" `
  --platform "Midjourney" --model "v8.2" --note "第 1 轮候选"

# 批量扫描目录导入（auto 自动识别角色/场景/道具/风格/衔接帧及显式镜头关键帧与镜头视频）
ai-video-workflow media import-batch "<local-folder>" --project <project-path> `
  --category auto --skip-duplicates --platform "即梦" --model "Seedream"
```

### `dreamina` 纯本地零额度跨端共享命令

AVW Desktop 与外部 AI 客户端共同读写本地 `.avw/dreamina-bindings.json`，共享画布绑定与已上传参考图 SHA-256 指纹，避免跨端重复上传（全程离线、零联网、零额度、零密钥）：

```powershell
# 只读查看当前画布绑定状态与已记录参考图指纹数量（零写盘）
ai-video-workflow dreamina status --project <project-path>

# 纯本地绑定项目级即梦画布
ai-video-workflow dreamina bind --project <project-path> --canvas-id "<canvas-id>" --title "<画布标题>"

# 按本地文件或 SHA-256 指纹查询该参考图是否已上传过
ai-video-workflow dreamina lookup-upload --project <project-path> --file "<local-file>"

# 在本地登记一次参考图上传映射
ai-video-workflow dreamina record-upload --project <project-path> `
  --file "<local-file>" --canvas-id "<canvas-id>" --resource-id "<resource-id>" --media-type image

# 纯本地解除绑定并清空参考图映射
ai-video-workflow dreamina unbind --project <project-path>
```

## 外部 AI 标准改稿与推审流程

```powershell
# 1. 动笔前先查看导演是否有未解决的返修工单
ai-video-workflow review annotations --project <project-path>

# 2. （仅限尚无 .avw/review-baseline/ 的老项目）改稿前先建立基线，切勿改完再建
ai-video-workflow review baseline-init --project <project-path>

# 3. 修改规范 Markdown 源文件后，刷新只读总单并运行结构校验
ai-video-workflow content assemble --project <project-path>
ai-video-workflow verify --project <project-path> --ide <ide>

# 4. 推送待审批次到桌面 #/review（如已处理返修工单，一并核销）
ai-video-workflow review push --project <project-path> `
  --title "调整第 1 场镜头节奏" `
  --summary "微调镜头-002 对白并同步发片总单" `
  --resolves ANN-001
```

## 相关阅读

- [AVW Desktop 桌面端指南](../desktop/index.md)
- [MCP Adapter 契约与排障](../contributors/mcp-adapter.md)
- [跨智能体工作目录边界](../contributors/cross-agent-workspace.md)
- [校验、审核与迭代](../quickstart/verify-and-iterate.md)
