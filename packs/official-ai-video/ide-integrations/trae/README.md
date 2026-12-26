# Trae Adapter

## 1. 目标

把 `cranefilm` 的中立母版内容转化到 Trae 可读取的原生目录。转化完成后，`.trae/` 与 `AGENTS.md` 是当前项目的 Trae 运行时入口；`packs/official-ai-video/` 继续保留为分发包母版源。

## 2. 转化目标目录

若要把分发包转化为 Trae 原生可读结构，目标目录应是项目根下的 `.trae/`。

推荐落位：

- `.trae/rules/`
  - 放 Trae 总规则入口（固定生成 `.trae/rules/cranefilm.md`）
- `.trae/skills/`
  - 放可识别的 skill 运行包
  - 目录形式固定为 `.trae/skills/<skill>/SKILL.md`
- `.trae/specs/cranefilm/`
  - 放工作流主规范、质量门槛和 workflow 模板
- `.trae/documents/cranefilm/`
  - 放详细总览（`WORKFLOW_OVERVIEW.md`）、索引（`indexes/`）、模板（`templates/`）、长文 skill 源（`skills/`）和 skill bundle（`skill-bundles/`）镜像

`.trae/` 是 Trae 在当前项目中的原生运行目录。Trae 若要稳定识别规则与技能，核心内容必须进入 `.trae/rules/` 与 `.trae/skills/` 等原生位置。

跨平台读取时，先读项目根 `AGENTS.md` 和 `文档/智能体工作区/`。Trae 专属规则说明放在 `.trae/rules/cranefilm.md`。

## 3. 检测顺序

开始前先检测以下入口是否已经存在：

1. `AGENTS.md`
2. `.trae/rules/cranefilm.md`
3. `.trae/skills/film-workflow/SKILL.md`
4. `.trae/specs/cranefilm/indexes/capability-index.md`
5. `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md`

若原生入口已经存在，则沿用现有结构同步更新。若原生入口缺失，但目标是正式启用 Trae 工作流，必须执行 `cranefilm sync --project <path> --ide trae` 创建并补齐 `.trae/`。不要先入为主假定某个隐藏目录一定存在，但也不要把“目录不存在”误判成“无需转化”。

## 4. 推荐映射

`cranefilm sync --project <path> --ide trae` 按职责映射以下文件：

- `.trae/rules/cranefilm.md` <- 总入口，指向 `AGENTS.md`、`文档/智能体工作区/` 与 `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md`
- `.trae/skills/film-workflow/SKILL.md` <- `packs/official-ai-video/skills/film-workflow/SKILL.md`
- `.trae/skills/<step-skill>/SKILL.md` <- `packs/official-ai-video/skills/<step-skill>/SKILL.md`
- `.trae/specs/cranefilm/` <- `packs/official-ai-video/workflow/*`
- `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md` <- `WORKFLOW_OVERVIEW.md`
- `.trae/documents/cranefilm/skills/` <- `packs/official-ai-video/skills-longform/*`
- `.trae/documents/cranefilm/skill-bundles/` <- `packs/official-ai-video/skills/*`
- `.trae/documents/cranefilm/indexes/` <- `packs/official-ai-video/workflow/indexes/*`
- `.trae/documents/cranefilm/templates/` <- `packs/official-ai-video/templates/*`

## 5. 落位原则

- Trae 原生目录中的内容是项目运行时实际读取内容
- 分发包维护时不在 adapter 里另写第二套规则
- 若分发包母版更新，已启用的 `.trae/` 镜像也必须同步

## 5.1 职责分配

- `.trae/rules/`
  - 放 Trae 规则总入口（`.trae/rules/cranefilm.md`），负责阅读顺序与运行边界摘要
- `.trae/skills/`
  - 放步骤技能的可识别运行包
  - 每个 skill 一个目录，每个目录一个 `SKILL.md`
- `.trae/specs/cranefilm/`
  - 放工作流主规范、质量门槛、workflow 模板
  - 适合放接近完整的规范镜像
- `.trae/documents/cranefilm/`
  - 放总览、长文 skill 源、skill bundle 源、索引和模板镜像
  - 适合放供 AI 和人类快速理解的说明文档

## 5.2 镜像策略

- `.trae/rules/cranefilm.md` 优先用摘要镜像，避免在入口层堆过长正文
- 规范、模板和索引保留完整镜像
- skill 运行入口必须使用 `packs/official-ai-video/skills/` 的目录化输出，而不是直接平铺 `packs/official-ai-video/skills-longform/*.md`
- 若检测到历史遗留的 `.trae/specs/ai-video-workflow/` 或 `.trae/documents/ai-video-workflow/` 非软链目录，`cranefilm sync` 会自动清理以免旧模板误导宿主

## 6. 未建立原生入口时

若当前项目没有 Trae 原生目录，则：

1. 执行 `cranefilm sync --project <path> --ide trae` 创建 `.trae/` 并生成规则入口、技能包、规范与文档镜像
2. 在 `.trae/rules/cranefilm.md` 与 `.trae/skills/` 未建立前，不应假设 Trae 能识别这些规则与技能
3. 若只复制了文档镜像，但缺少 `.trae/rules/cranefilm.md` 或 `.trae/skills/<skill>/SKILL.md`，视为运行入口不完整，`verify --ide trae` 会报错
4. 分发包母版源 `packs/official-ai-video/` 只作为同步上游，不能替代项目内的 `.trae/` 运行镜像
5. 同步完成后，运行 `cranefilm verify --project <path> --ide trae` 并改从 `.trae/` 入口继续执行

## 7. 最小入口建议

Trae 运行入口最少必须齐全 `verify --ide trae` 校验的 5 项文件：

- `AGENTS.md`
- `.trae/rules/cranefilm.md`
- `.trae/skills/film-workflow/SKILL.md`（及完整 `.trae/skills/<skill>/SKILL.md`）
- `.trae/specs/cranefilm/indexes/capability-index.md`（及完整 `.trae/specs/cranefilm/`）
- `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md`（及完整 `.trae/documents/cranefilm/`）

## 8. Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`AGENTS.md` 兼容入口、`.trae/skills/` 技能入口、`.trae/rules/cranefilm.md` 规则入口、`.trae/specs/cranefilm/` 规范镜像和 `.trae/documents/cranefilm/` 文档镜像；`sync` 同时自动同步通用开放标准技能层 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的自定义文件）。
- 文档镜像包括：`WORKFLOW_OVERVIEW.md`、`skills/`、`skill-bundles/`、`templates/` 和 `indexes/`。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`，而不是 `.trae/` 运行镜像、`.agents/skills/` 或轻量宿主引导指针。
- `sync --ide trae` 不生成 `CLAUDE.md`；Claude Code 入口只属于 `sync --ide claude-code`。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置、`CLAUDE.md` 或绝对路径链接。
- 集中推审与返修：外部改稿前后可按需使用只读 MCP 工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）自查；完成后先跑 `content assemble` 与 `verify`，再运行 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单可附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / `review/annotations` 资源与 `文档/智能体工作区/待返修批注.md` 核对修订后重推。
- 参考收编、素材留痕与即梦共享：外部参考资料用 `cranefilm ref ingest` / `ref list` 收编入库；外部生成图/视频用 `media ingest`（支持来源参数与 `--target reference`）或 `media import-batch --skip-duplicates` 收编；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `dreamina status|bind|unbind|lookup-upload|record-upload` 跨端共享。
- 手工锁定保护：桌面端手工锁定的镜头与关键帧发片提示词保存在 `.cranefilm/shot-overrides.json`，外部智能体严禁篡改该文件；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 锁定冲突提示，严禁手改 3 份自动只读总单。
- 验证：`cranefilm verify --project <path> --ide trae`。
