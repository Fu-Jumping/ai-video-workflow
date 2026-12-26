# Cursor Adapter

## 1. 目标

把 `cranefilm` 的中立母版内容转化到 Cursor 可读取的原生目录。转化完成后，`.cursor/` 是当前项目的 Cursor 运行时入口；`packs/official-ai-video/` 继续保留为分发包母版源。

## 2. 转化目标目录

若要把分发包转化为 Cursor 原生可读结构，目标目录应是项目根下的 `.cursor/`，其中规则总入口位于 `.cursor/rules/`，目录化技能位于 `.cursor/skills/`。

推荐落位：

- `.cursor/rules/`
  - 放总入口规则（固定生成 `.cursor/rules/cranefilm.mdc`）和可选步骤级规则摘要
- `.cursor/skills/`
  - 放目录化 skill 运行包（`.cursor/skills/<skill>/SKILL.md`）
- `.cursor/cranefilm/`
  - 放详细总览（`WORKFLOW_OVERVIEW.md`）、工作流规范（`workflow/`）、长文 skill 源（`skills/`）、skill bundle 镜像（`skill-bundles/`）、索引（`indexes/`）和模板（`templates/`）镜像

`.cursor/` 是 Cursor 在当前项目中的原生运行目录。若规则与技能不落到 `.cursor/rules/` 与 `.cursor/skills/`，不能假设 Cursor 会稳定读取这些规则。

跨平台读取时，先读项目根 `AGENTS.md` 和 `文档/智能体工作区/`，再进入 `.cursor/` runtime mirror。

## 3. 检测顺序

开始前先检测以下入口是否存在：

1. `.cursor/`
2. `.cursor/rules/cranefilm.mdc`
3. `.cursor/skills/film-workflow/SKILL.md`
4. `.cursor/cranefilm/WORKFLOW_OVERVIEW.md`

若原生入口已经存在，则沿用现有结构同步更新。若原生入口不存在，但目标是正式启用 Cursor 工作流，必须执行 `cranefilm sync --project <path> --ide cursor` 创建并补齐 `.cursor/`。不要把“当前还没有 `.cursor/`”误判成“可以跳过原生目录”。

## 4. 推荐映射

`cranefilm sync --project <path> --ide cursor` 按职责映射以下文件：

- `.cursor/rules/cranefilm.mdc` <- 由 `cranefilm sync` 生成的总入口，指向 `AGENTS.md`、`文档/智能体工作区/` 与 `.cursor/cranefilm/WORKFLOW_OVERVIEW.md`
- `.cursor/skills/<skill>/SKILL.md` <- `packs/official-ai-video/skills/<skill>/SKILL.md`
- `.cursor/rules/step0-7/*.mdc` <- 可选的步骤级规则入口，显式对应某个 `packs/official-ai-video/skills/<skill>/SKILL.md`（研究模式覆盖 Step 0 到 Step 7，剧本模式覆盖 Step 1 到 Step 7）
- `.cursor/cranefilm/WORKFLOW_OVERVIEW.md` <- `WORKFLOW_OVERVIEW.md`
- `.cursor/cranefilm/workflow/` <- `packs/official-ai-video/workflow/*`
- `.cursor/cranefilm/skills/` <- `packs/official-ai-video/skills-longform/*`
- `.cursor/cranefilm/skill-bundles/` <- `packs/official-ai-video/skills/*`
- `.cursor/cranefilm/templates/` <- `packs/official-ai-video/templates/*`
- `.cursor/cranefilm/indexes/` <- `packs/official-ai-video/workflow/indexes/*`

## 5. 落位原则

- `.cursor/` 中的内容是 Cursor 运行时实际读取内容
- 分发包维护时不在 adapter 里复制第二套规则母版
- 任何平台默认值与质量门槛都应从分发包母版生成并同步到 `.cursor/`
- Cursor 以 `.cursor/rules/` 为常驻规则入口，同时必须维护 `.cursor/skills/` 运行包与 `.cursor/cranefilm/` 完整镜像

## 5.1 职责分配

- `.cursor/rules/`
  - 放总入口规则（`.cursor/rules/cranefilm.mdc`）和可选步骤级摘要规则
  - 适合短文本、路由说明、优先级说明
- `.cursor/skills/`
  - 放运行时可识别 skill 包
  - 每个 skill 一个目录，每个目录一个 `SKILL.md`
- `.cursor/cranefilm/`
  - 放完整总览、工作流规范（`workflow/`）、长文 skill 源、skill bundle、模板与索引镜像
  - 适合较长的规则说明和参考文档

## 5.2 镜像策略

- `.cursor/rules/` 只保留摘要，不复制整套规范
- `.cursor/skills/` 存放目录化运行包，不从平铺 `packs/official-ai-video/skills-longform/*.md` 直接取用
- `WORKFLOW_OVERVIEW.md`、模板、长文 skill 源和 skill bundle 完整同步到 `.cursor/cranefilm/`
- 若检测到历史遗留的 `.cursor/ai-video-workflow/` 非软链目录，`cranefilm sync` 会自动清理以免旧模板误导宿主

## 6. 未建立原生入口时

若项目没有 Cursor 原生运行目录，则：

1. 执行 `cranefilm sync --project <path> --ide cursor` 创建 `.cursor/` 并生成规则入口、技能包与详细镜像
2. 在 `.cursor/rules/cranefilm.mdc` 未建立前，不应假设 Cursor 能自动识别这些规则
3. 若只有 `.cursor/rules/`，但缺少 `.cursor/skills/<skill>/SKILL.md` 或 `.cursor/cranefilm/WORKFLOW_OVERVIEW.md`，则入口不完整，`verify --ide cursor` 会报错
4. 分发包母版源 `packs/official-ai-video/` 只作为同步上游，不能替代项目内的 `.cursor/` 运行镜像
5. 同步完成后，运行 `cranefilm verify --project <path> --ide cursor` 并改从 `.cursor/` 入口继续执行

## 7. 最小入口建议

Cursor 运行入口最少必须齐全 `verify --ide cursor` 校验的 3 项文件：

- `.cursor/rules/cranefilm.mdc`
- `.cursor/skills/film-workflow/SKILL.md`（及完整 `.cursor/skills/<skill>/SKILL.md`）
- `.cursor/cranefilm/WORKFLOW_OVERVIEW.md`（及完整 `.cursor/cranefilm/` 镜像）

## 8. Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`.cursor/rules/cranefilm.mdc` 规则入口、`.cursor/skills/` 技能入口和 `.cursor/cranefilm/` 完整运行镜像（含 `workflow/`、`skills/`、`skill-bundles/`、`templates/`、`indexes/` 与 `WORKFLOW_OVERVIEW.md`）；`sync` 同时自动同步通用开放标准技能层 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的自定义文件）。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`，而不是 `.cursor/` 运行镜像、`.agents/skills/` 或轻量宿主引导指针。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置或绝对路径链接。
- 集中推审与返修：外部改稿前后可按需使用只读 MCP 工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）自查；完成后先跑 `content assemble` 与 `verify`，再运行 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单可附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / `review/annotations` 资源与 `文档/智能体工作区/待返修批注.md` 核对修订后重推。
- 参考收编、素材留痕与即梦共享：外部参考资料用 `cranefilm ref ingest` / `ref list` 收编入库；外部生成图/视频用 `media ingest`（支持来源参数与 `--target reference`）或 `media import-batch --skip-duplicates` 收编；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `dreamina status|bind|unbind|lookup-upload|record-upload` 跨端共享。
- 手工锁定保护：桌面端手工锁定的镜头与关键帧发片提示词保存在 `.cranefilm/shot-overrides.json`，外部智能体严禁篡改该文件；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 锁定冲突提示，严禁手改 3 份自动只读总单。
- 验证：`cranefilm verify --project <path> --ide cursor`。
