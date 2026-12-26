# Claude Code Adapter

## 1. 目标

把 `cranefilm` 的中立母版内容转化到 Claude Code 可读取的原生入口。转化完成后，`CLAUDE.md` 与 `.claude/` 共同构成当前项目的 Claude Code 运行时入口；`packs/official-ai-video/` 继续保留为分发包母版源。

## 2. 转化目标目录

Claude Code 正式启用时，统一由 `cranefilm sync --project <path> --ide claude-code` 同时生成项目根 `CLAUDE.md` 与 `.claude/` 运行目录；二者与 `.claude/skills/`、`.claude/commands/` 配套使用，不能仅靠单个 `CLAUDE.md` 跳过目录化运行层。

跨平台读取时，先读项目根 `AGENTS.md` 和 `文档/智能体工作区/`。`CLAUDE.md` 是 Claude Code 专属入口，不替代共享入口。

推荐落位：

- `CLAUDE.md`
  - 作为 Claude Code 的根入口，负责启动顺序、规则优先级和当前项目绑定导航
- `.claude/commands/`
  - 放命令式入口摘要（固定生成 `.claude/commands/cranefilm.md`）
- `.claude/skills/`
  - 放目录化 skill 运行包
  - 目录形式固定为 `.claude/skills/<skill>/SKILL.md`
- `.claude/cranefilm/`
  - 放详细总览（`WORKFLOW_OVERVIEW.md`）、工作流规范（`workflow/`）、长文 skill 源（`skills/`）、skill bundle（`skill-bundles/`）、索引（`indexes/`）和模板（`templates/`）镜像

## 3. 检测顺序

开始前先检测以下入口是否存在：

1. `CLAUDE.md`
2. `.claude/`
3. `.claude/commands/cranefilm.md`
4. `.claude/skills/film-workflow/SKILL.md`
5. `.claude/cranefilm/WORKFLOW_OVERVIEW.md`

不要假定项目一定已经具备完整的 Claude 目录结构。若当前目标是正式启用 Claude Code，且上述任一入口缺失，必须执行 `cranefilm sync --project <path> --ide claude-code` 补齐。

## 4. 推荐映射

对 Claude Code，统一采用“根入口 + 命令入口 + 目录化技能 + 完整镜像”的配套落位：

- `CLAUDE.md` <- 由 `cranefilm sync` 生成的 Claude Code 根入口，指向 `AGENTS.md`、`文档/智能体工作区/` 与 `.claude/cranefilm/WORKFLOW_OVERVIEW.md`
- `.claude/commands/cranefilm.md` <- 由 `cranefilm sync` 生成的命令式工作流入口摘要
- `.claude/skills/<skill>/SKILL.md` <- `packs/official-ai-video/skills/<skill>/SKILL.md`
- `.claude/cranefilm/WORKFLOW_OVERVIEW.md` <- `WORKFLOW_OVERVIEW.md`
- `.claude/cranefilm/workflow/` <- `packs/official-ai-video/workflow/*`
- `.claude/cranefilm/skills/` <- `packs/official-ai-video/skills-longform/*`
- `.claude/cranefilm/skill-bundles/` <- `packs/official-ai-video/skills/*`
- `.claude/cranefilm/templates/` <- `packs/official-ai-video/templates/*`
- `.claude/cranefilm/indexes/` <- `packs/official-ai-video/workflow/indexes/*`

## 5. 落位原则

- `CLAUDE.md` 只做启动导航，不复制完整规范正文
- Claude Code 运行时以 `CLAUDE.md` 与 `.claude/` 中的有效镜像内容为准
- 项目目录与模型配置保持在项目根 `project.config.yaml`
- `.claude/skills/` 才是运行时可识别 skill 入口，不是 `.claude/cranefilm/skills/`

## 5.1 职责分配

- `CLAUDE.md`
  - 只放启动顺序、规则优先级和当前项目绑定入口
  - 不放完整规范正文
- `.claude/commands/`
  - 放命令式入口摘要（`.claude/commands/cranefilm.md`），不承担规范主源职责
- `.claude/skills/`
  - 放运行时可识别 skill 包
  - 每个 skill 一个目录，每个目录一个 `SKILL.md`
- `.claude/cranefilm/`
  - 放完整总览、工作流规范、长文 skill 源、skill bundle、模板镜像和索引镜像

## 5.2 镜像策略

- `CLAUDE.md` 与 `.claude/commands/cranefilm.md` 采用摘要导航镜像
- `.claude/cranefilm/` 采用完整镜像
- `.claude/skills/` 采用目录化运行包，不直接平铺 `packs/official-ai-video/skills-longform/*.md`
- 只有同时具备 `CLAUDE.md`、`.claude/commands/cranefilm.md`、`.claude/skills/film-workflow/SKILL.md` 与 `.claude/cranefilm/WORKFLOW_OVERVIEW.md` 时，`cranefilm verify --ide claude-code` 才视为运行入口完整

## 6. 未建立原生入口时

若项目尚未建立完整的 Claude Code 原生入口，则：

1. 执行 `cranefilm sync --project <path> --ide claude-code`，一次性生成 `CLAUDE.md`、`.claude/commands/cranefilm.md`、`.claude/skills/` 与 `.claude/cranefilm/`
2. 仅存在 `CLAUDE.md` 但缺少 `.claude/commands/cranefilm.md`、`.claude/skills/<skill>/SKILL.md` 或 `.claude/cranefilm/WORKFLOW_OVERVIEW.md` 时，视为入口不完整，`verify --ide claude-code` 会报错
3. 分发包母版源 `packs/official-ai-video/` 只作为同步上游，不能直接替代项目内的 `.claude/` 运行镜像
4. 同步完成后，运行 `cranefilm verify --project <path> --ide claude-code` 确认入口就绪

## 7. 最小入口建议

正式启用 Claude Code 时，必须同时保留 `verify --ide claude-code` 校验的 4 项入口：

- `CLAUDE.md`
- `.claude/commands/cranefilm.md`
- `.claude/skills/film-workflow/SKILL.md`（及完整 `.claude/skills/<skill>/SKILL.md`）
- `.claude/cranefilm/WORKFLOW_OVERVIEW.md`（及完整 `.claude/cranefilm/` 镜像）

## 8. Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`CLAUDE.md` 根入口、`.claude/skills/` 技能入口、`.claude/commands/cranefilm.md` 命令入口和 `.claude/cranefilm/` 完整运行镜像；`sync` 同时自动同步通用开放标准技能层 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的自定义文件）。
- 运行镜像包括：`WORKFLOW_OVERVIEW.md`、`workflow/`、`skills/`、`skill-bundles/`、`templates/` 和 `indexes/`。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`，而不是 `CLAUDE.md`、`.claude/`、`.agents/skills/` 或轻量宿主引导指针。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置、平台缓存目录或绝对路径链接。
- 集中推审与返修：外部改稿前后可按需使用只读 MCP 工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）自查；完成后先跑 `content assemble` 与 `verify`，再运行 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单可附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / `review/annotations` 资源与 `文档/智能体工作区/待返修批注.md` 核对修订后重推。
- 参考收编、素材留痕与即梦共享：外部参考资料用 `cranefilm ref ingest` / `ref list` 收编入库；外部生成图/视频用 `media ingest`（支持来源参数与 `--target reference`）或 `media import-batch --skip-duplicates` 收编；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `dreamina status|bind|unbind|lookup-upload|record-upload` 跨端共享。
- 手工锁定保护：桌面端手工锁定的镜头与关键帧发片提示词保存在 `.cranefilm/shot-overrides.json`，外部智能体严禁篡改该文件；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 锁定冲突提示，严禁手改 3 份自动只读总单。
- 验证：`cranefilm verify --project <path> --ide claude-code`。
