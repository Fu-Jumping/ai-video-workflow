# Adapter 边界

`ai-video-workflow` 的核心不是某一个平台，而是一套可验证的 AI 视频创作工作流。

## 母版源

默认母版源是 `packs/official-ai-video/`。

它负责定义：

- 已启用 Step 流程；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7
- 模板
- skills
- 质量门槛
- 默认增强流程
- 文件合同

任何平台适配都不能重新定义这些规则。

## Adapter 是什么

Adapter 只负责把同一套工作流落到某个平台能读取或执行的位置。

例如：

- Codex、Cursor、Claude Code、Trae：把规则和 skills 放到各自原生运行目录；`sync` 同时自动维护通用开放标准 `.agents/skills/` 技能镜像与 4 份轻量宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`），供 Antigravity、Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode 等客户端使用。
- Cherry Studio：通过项目工作目录和共享文档作为上下文，v0.6 不生成宿主记忆或 persona 文件。
- Obsidian：把项目文件组织成适合浏览、创作和审阅的 vault 视图。
- LibTV：把 Step 4、Step 5、Step 6 的执行信息投影到画布、节点、分组或批量执行流程。
- MCP：把项目暴露成 12 项静态只读 resources、6 条 prompts 和 13 件 tools（12 只读诊断/查询 + 1 受控 `review_push` 集中推审入口）；桌面端支持 11 家客户端一键复制配置；边界见 [MCP adapter](./mcp-adapter.md)。

## Adapter 不能做什么

- 不能创建第二套 Step 工作流。
- 不能把平台专属字段写成母包通用规则。
- 不能绕过 Step 3 和 Step 4 的帧级对齐。
- 不能破坏 Step 4 的固定文件合同。
- 不能使用绝对路径、盘符路径、`file://` 或 IDE 专属 URI 作为文档链接。
- 不能把执行状态伪装成上游创作事实。
- 不能把宿主级记忆、persona 文件、平台缓存或凭据复制进共享项目事实源。

## 后续接入顺序

v0.2 优先完成主干可演示闭环。

后续建议顺序：

1. Obsidian vault 投影。
2. LibTV 执行投影。
3. MCP server。
4. 跨智能体工作目录一致性。
5. 更多 AI IDE 和 agent 平台适配。

每个 adapter 在进入主线前，都必须说明输入、输出、同步方向、失败回滚方式和验证命令。

新增或扩展平台专属适配前，必须先使用 [智能体 Adapter Contract](./agent-adapter-contract.md) 作为检查清单。

## LibTV 素材 Adapter

`ai-video-workflow libtv ...` 是 LibTV 素材执行适配层。

范围：

- 把 Step 2 锚点图（角色三视图、场景图）上传为 LibTV image 节点。
- 为 Step 4 关键帧创建 image 节点，并把锚点作为引用边。
- 为 Step 5 视频创建 video 节点，并把关键帧与锚点作为引用边。
- 通过 LibTV HTTP API 执行图片/视频生成，结果记录到 `.libtv/state.json`。
- 把生成结果直接下载到对应对象或对称三级镜头目录（不再包裹 `_媒体/`）：Step 2 参考图进 `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`，Step 4 关键帧进 `04_关键帧生成/<场>/<镜头组>/<镜头>/`，Step 5 视频进 `05_视频生成/<场>/<镜头组>/<镜头>/`（尾帧衔接帧进 `05_视频生成/_衔接帧/`）。
- 对成功保存、拿不到 URL、本地保存失败三种下载结果，都自动写 `素材记录/` 与 `素材记录/生成批次/`；审核状态与选用不代写。
- 支持图片审阅与两阶段精修：`libtv review`（direct/refine/regenerate）→ `libtv refine`（GPT Image 2 / `lib-image-2` 精修节点）→ `libtv approve`（精修版经 `finalNodeId` 并入主链，状态 `final_approved`）。
- 本地手动下载的文件通过 `media ingest` 收编进同一套对象/三级镜头目录与素材记录；废弃大文件通过 `media prune` 在预览确认后清理，下载状态写「已清理（未本地保留）」，审核与选用仍只由人写。镜头组改名不搬动已落盘文件，按候选冻结目录与组编号前缀定位旧候选。

不负责：

- 剧情、分镜设计。
- `script storyboard` 或任何画布侧脚本/分镜逻辑。
- 根据画布状态改写 Step 源文件。

边界规则：

- Step 文件始终是唯一创作事实源。
- `.libtv/` 是 gitignored 的本地执行面；`02_世界设定/`、`04_关键帧生成/`、`05_视频生成/` 下的图片/视频后缀由 `.gitignore` 模板直接忽略（保留 `**/_媒体/` 作旧数据保护），`content assemble` 不删改；`outputs/` 只放 Step 6 成片导出与粗剪素材包。
- 关键帧必须人工通过（`libtv approve`）后才能执行视频生成；存在精修轮时主链使用最近精修版。
- `libtv refine` 触发真实生成，CLI 强制显式 `--allow-generation`，不传即拒绝执行。
- 边序按 `--left` 传入顺序写入 `imageListOrder` / `mixedListOrder`，`libtv verify-order` 校验 Step 5 素材上传顺序合同；`&#123;&#123;Node "名"&#125;&#125;` 占位符按引用顺序替换为 `&#123;&#123;Image n&#125;&#125;` / `&#123;&#123;Mixed n&#125;&#125;`（详见 [LibTV 素材 Adapter](./libtv-asset-adapter.md)）。
