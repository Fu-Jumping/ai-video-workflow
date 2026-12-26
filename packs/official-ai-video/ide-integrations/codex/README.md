# Codex Adapter

## 1. 目标

把 `cranefilm` 的中立母版内容转化到 Codex 可读取的原生目录。转化完成后，`.codex/` 是当前项目的 Codex 运行时入口；`packs/official-ai-video/` 继续保留为分发包母版源。

## 2. 转化目标目录

若要把分发包转化为 Codex 原生可读结构，目标目录应是项目根下的 `.codex/`。

推荐落位：

- `.codex/README.md`
  - 放快速使用摘要
- `.codex/agent-rules.md`
  - 放工作流主规范和质量门槛的摘要镜像
- `.codex/repo-context.md`
  - 放当前项目目录映射和起手顺序摘要
- `.codex/skills/`
  - 放 Codex 可识别的 skill 运行包
  - 目录形式固定为 `.codex/skills/<skill>/SKILL.md`
- `.codex/cranefilm/`
  - 放详细总览（`WORKFLOW_OVERVIEW.md`）、工作流规范（`workflow/`）、索引（`indexes/`）、模板（`templates/`）、长文 skill 源（`skills/`）和 skill bundle（`skill-bundles/`）镜像

`.codex/` 是 Codex 在当前项目中的原生运行目录。若规则不落到 `.codex/` 下的有效入口，不能假设 Codex 会稳定按项目规则运行。

跨平台读取时，先读项目根 `AGENTS.md` 和 `文档/智能体工作区/`，再进入 `.codex/` runtime mirror。

## 3. 检测顺序

开始前先检测以下入口是否存在：

1. `.codex/`
2. `.codex/agent-rules.md`
3. `.codex/repo-context.md`
4. `.codex/skills/film-workflow/SKILL.md`
5. `.codex/cranefilm/WORKFLOW_OVERVIEW.md`

若原生入口已经存在，则沿用现有结构同步更新。若原生入口缺失，但目标是正式启用 Codex 工作流，必须执行 `cranefilm sync --project <path> --ide codex` 创建并补齐 `.codex/`。不要把“当前还没有 `.codex/`”误判成“可以只靠分发包运行”。

## 4. 推荐映射

`cranefilm sync --project <path> --ide codex` 按职责生成并映射以下文件：

- `.codex/README.md` <- 由 `cranefilm sync` 生成的 Codex 快速使用摘要入口
- `.codex/agent-rules.md` <- 由 `cranefilm sync` 生成的工作流主规范与质量门槛摘要
- `.codex/repo-context.md` <- 由 `cranefilm sync` 生成的当前项目边界与目录上下文摘要
- `.codex/skills/<skill>/SKILL.md` <- `packs/official-ai-video/skills/<skill>/SKILL.md`
- `.codex/cranefilm/WORKFLOW_OVERVIEW.md` <- `WORKFLOW_OVERVIEW.md`
- `.codex/cranefilm/workflow/` <- `packs/official-ai-video/workflow/*`
- `.codex/cranefilm/skills/` <- `packs/official-ai-video/skills-longform/*`
- `.codex/cranefilm/skill-bundles/` <- `packs/official-ai-video/skills/*`
- `.codex/cranefilm/templates/` <- `packs/official-ai-video/templates/*`
- `.codex/cranefilm/indexes/` <- `packs/official-ai-video/workflow/indexes/*`

## 5. 落位原则

- `.codex/` 中的内容是 Codex 运行时实际读取内容
- `.codex/skills/` 是 skill 的运行时入口
- `.codex/cranefilm/` 是完整文档和镜像层
- 当前项目绑定信息只从项目级配置读取，例如 `project.config.yaml`

## 5.1 职责分配

- `.codex/README.md`
  - 放快速使用摘要和读取顺序
- `.codex/agent-rules.md`
  - 放工作流主规范和质量门槛的摘要
- `.codex/repo-context.md`
  - 放当前项目映射、当前目录边界和起手顺序摘要
- `.codex/skills/`
  - 放运行时可识别 skill 包
  - 每个 skill 一个目录，每个目录一个 `SKILL.md`
- `.codex/cranefilm/`
  - 放完整总览、工作流规范（`workflow/`）、长文 skill 源、skill bundle、模板镜像和索引镜像

## 5.2 镜像策略

- `.codex/README.md`、`.codex/agent-rules.md`、`.codex/repo-context.md` 由 `cranefilm sync` 统一生成摘要镜像
- `.codex/cranefilm/` 采用完整镜像
- `.codex/skills/` 采用目录化运行包，不从平铺 `packs/official-ai-video/skills-longform/*.md` 直接取用
- 若检测到历史遗留的 `.codex/ai-video-workflow/` 非软链目录，`cranefilm sync` 会自动清理以免旧模板误导宿主

## 6. 未建立原生入口时

若项目尚未建立 Codex 专用目录，则：

1. 执行 `cranefilm sync --project <path> --ide codex` 创建 `.codex/` 并写入全部摘要入口、技能包与详细镜像
2. 在 `.codex/` 未建立前，不应假设 Codex 会自动按该分发包识别项目规则
3. 若没有 `.codex/skills/<skill>/SKILL.md`，则不能视为目录化 skill 已正式启用
4. 分发包母版源 `packs/official-ai-video/` 只作为同步上游，不能替代项目内的 `.codex/` 运行镜像
5. 同步完成后，运行 `cranefilm verify --project <path> --ide codex` 并改从 `.codex/` 入口继续执行

## 7. 最小入口建议

Codex 运行入口最少必须齐全 `verify --ide codex` 校验的 4 项文件：

- `.codex/agent-rules.md`
- `.codex/repo-context.md`
- `.codex/skills/film-workflow/SKILL.md`（及完整 `.codex/skills/<skill>/SKILL.md`）
- `.codex/cranefilm/WORKFLOW_OVERVIEW.md`（及完整 `.codex/cranefilm/` 镜像）

## 8. Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`.codex/README.md`、`.codex/agent-rules.md`、`.codex/repo-context.md` 摘要入口，`.codex/skills/` 技能入口，以及 `.codex/cranefilm/` 完整运行镜像（含 `workflow/`、`skills/`、`skill-bundles/`、`templates/`、`indexes/` 与 `WORKFLOW_OVERVIEW.md`）；`sync` 同时自动同步通用开放标准技能层 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的自定义文件）。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`，而不是 `.codex/` 运行镜像、`.agents/skills/` 或轻量宿主引导指针。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置或绝对路径链接。
- 集中推审与返修：外部改稿前后可按需使用只读 MCP 工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）自查；完成后先跑 `content assemble` 与 `verify`，再运行 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单可附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / `review/annotations` 资源与 `文档/智能体工作区/待返修批注.md` 核对修订后重推。
- 参考收编、素材留痕与即梦共享：外部参考资料用 `cranefilm ref ingest` / `ref list` 收编入库；外部生成图/视频用 `media ingest`（支持来源参数与 `--target reference`）或 `media import-batch --skip-duplicates` 收编；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `dreamina status|bind|unbind|lookup-upload|record-upload` 跨端共享。
- 手工锁定保护：桌面端手工锁定的镜头与关键帧发片提示词保存在 `.cranefilm/shot-overrides.json`，外部智能体严禁篡改该文件；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 锁定冲突提示，严禁手改 3 份自动只读总单。
- 验证：`cranefilm verify --project <path> --ide codex`。
