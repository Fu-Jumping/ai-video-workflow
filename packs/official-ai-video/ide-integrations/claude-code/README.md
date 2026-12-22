# Claude Code Adapter

## 1. 目标

把 `ai-video-workflow` 的中立母版内容转化到 Claude Code 可读取的原生入口。转化完成后，`.claude/` 或 `CLAUDE.md` 是当前项目的 Claude Code 运行时入口；`packs/official-ai-video/` 继续保留为分发包母版源。

## 2. 转化目标目录

Claude Code 推荐优先转化到项目根下的 `.claude/`。如果团队不使用目录化布局，则可使用仓库级 `CLAUDE.md` 单文件入口。

跨平台读取时，先读项目根 `AGENTS.md` 和 `文档/智能体工作区/`。`CLAUDE.md` 是 Claude Code 专属入口，不替代共享入口。

推荐落位：

- `.claude/skills/`
  - 放目录化 skill 运行包
  - 目录形式固定为 `.claude/skills/<skill>/SKILL.md`
- `.claude/ai-video-workflow/`
  - 放详细总览、工作流规范、长文 skill 源、skill bundle、索引和模板镜像
- `.claude/commands/` 或团队现有命令目录
  - 放步骤级入口摘要
- `CLAUDE.md`
  - 作为 Claude Code 的总入口，指向 `.claude/ai-video-workflow/` 或当前项目中的 Claude 镜像内容

## 3. 检测顺序

开始前先检测以下入口是否存在：

1. `.claude/`
2. `CLAUDE.md`
3. 项目级 AI 协作说明文件
4. 已有的 Claude 相关命令目录

不要假定项目一定已经具备某种 Claude 目录结构。若当前目标是正式启用 Claude Code，而两种入口都不存在，则应创建 `.claude/` 或 `CLAUDE.md`。

## 4. 推荐映射

对 Claude Code，优先采用“单入口 + 指向包内主源”的方式：

- `CLAUDE.md` <- 总入口，只负责读取顺序和规则优先级
- `.claude/skills/<skill>/SKILL.md` <- `packs/official-ai-video/skills/<skill>/SKILL.md`
- `.claude/ai-video-workflow/WORKFLOW_OVERVIEW.md` <- `WORKFLOW_OVERVIEW.md`
- `.claude/ai-video-workflow/workflow/` <- `packs/official-ai-video/workflow/*`
- `.claude/ai-video-workflow/skills/` <- `packs/official-ai-video/skills-longform/*`
- `.claude/ai-video-workflow/skill-bundles/` <- `packs/official-ai-video/skills/*`
- `.claude/ai-video-workflow/templates/` <- `packs/official-ai-video/templates/*`
- `.claude/ai-video-workflow/indexes/` <- `packs/official-ai-video/workflow/indexes/*`

若项目已有更细的 Claude 入口体系，再补：

- 步骤级摘要
- 模板级索引
- 当前项目目录映射说明

## 5. 落位原则

- Claude 的入口文件只做启动导航
- Claude 运行时应以 `.claude/` 或 `CLAUDE.md` 中的有效内容为准
- 项目目录绑定保持在 `scaffolds/` 或项目级配置（`project.config.yaml`）
- 若使用目录化模式，则 `.claude/skills/` 才是 skill 的运行入口，不是 `.claude/ai-video-workflow/skills/`

## 5.1 职责分配

- `CLAUDE.md`
  - 只放启动顺序、规则优先级和当前项目绑定入口
  - 不放完整规范正文
- `.claude/ai-video-workflow/`
  - 放完整总览、工作流规范、长文 skill 源、skill bundle、模板镜像和索引镜像
- `.claude/skills/`
  - 放运行时可识别 skill 包
  - 每个 skill 一个目录，每个目录一个 `SKILL.md`
- `.claude/commands/`
  - 只放命令式入口摘要，不承担规范主源职责

## 5.2 镜像策略

- 单文件入口采用摘要镜像
- `.claude/ai-video-workflow/` 采用完整镜像
- `.claude/skills/` 采用目录化运行包
- 如果团队只愿意维护一个入口，则优先维护 `CLAUDE.md`；它本身就是 Claude Code 的原生运行入口之一

## 6. 未建立原生入口时

若项目没有现成 Claude 专用入口，则：

1. 若目标是正式启用 Claude Code，可创建 `.claude/`，也可直接建立 `CLAUDE.md`
2. `CLAUDE.md` 不是临时回退，而是 Claude Code 的正式原生单文件入口
3. 若采用目录化模式，还必须补齐 `.claude/skills/<skill>/SKILL.md`
4. 若两者都还不存在，`ai-video-workflow/` 只能先作为初始化参考；正式启用前至少要补齐 `.claude/` 或 `CLAUDE.md`

## 7. 最小入口建议

建议最少给 Claude 一个稳定入口，内容包括：

- 读取顺序
- 当前项目映射文件
- 当前 Claude 原生入口位置
- adapter 只做落位说明

## 8. Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`CLAUDE.md` 根入口、`.claude/skills/` 技能入口、`.claude/commands/ai-video-workflow.md` 命令入口和 `.claude/ai-video-workflow/` 完整运行镜像；`sync` 同时自动同步通用开放标准技能层 `.agents/skills/` 与 4 份轻量专属宿主引导指针（`GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，尊重无托管标记的自定义文件）。
- 运行镜像包括：`WORKFLOW_OVERVIEW.md`、`workflow/`、`skills/`、`skill-bundles/`、`templates/` 和 `indexes/`。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`，而不是 `CLAUDE.md`、`.claude/`、`.agents/skills/` 或轻量宿主引导指针。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置、平台缓存目录或绝对路径链接。
- 集中推审与返修：外部改稿前后可按需使用只读 MCP 工具（`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status`、`list_open_annotations`）自查；完成后先跑 `content assemble` 与 `verify`，再运行 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单可附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，先读 `文档/智能体工作区/待返修批注.md` 修订后重推。
- 参考收编、素材留痕与即梦共享：外部参考资料用 `ai-video-workflow ref ingest` / `ref list` 收编入库；外部生成图/视频用 `media ingest`（支持来源参数与 `--target reference`）或 `media import-batch --skip-duplicates` 收编；项目级即梦画布绑定与上传指纹映射通过纯本地零额度 `dreamina status|bind|unbind|lookup-upload|record-upload` 跨端共享。
- 手工锁定保护：桌面端手工锁定的镜头与关键帧发片提示词保存在 `.avw/shot-overrides.json`，外部智能体严禁篡改该文件；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 锁定冲突提示，严禁手改 3 份自动只读总单。
- 验证：`ai-video-workflow verify --project <path> --ide claude-code`。
