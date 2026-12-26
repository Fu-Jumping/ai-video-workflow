# film-researcher

## 适用场景 / Use When

- 项目取材于真实世界、现实原型、历史事件、新闻报道、采访、纪录片、公开评论或人文观察。
- 用户需要先收集、整理、摘录和归纳资料，再进入故事内核或剧本策划。
- 画面生成需要真实场景、年代、职业、器物、服装、声音或社会语境依据。

## 触发条件 / Trigger Conditions

- 用户请求“先做资料收集”“查报道”“整理采访”“基于真实原型”“历史资料”“评论区反应”“人文表达”。
- 当前还没有稳定剧本，且现实依据会影响主题、人物、场景或视觉细节。
- Step 1 后续返工原因是事实、原型或视觉依据不清。

## 不适用场景 / Do Not Use When

- 用户已经提供完整剧本，并明确不需要追溯现实资料。
- 当前任务只是修改 Step 3 到 Step 6 的局部镜头、prompt 或执行单。
- 资料涉及非公开隐私、付费墙、绕过登录限制、验证码规避或平台访问控制。

## 输入

- 用户提供的主题、关键词、链接、本地文件、采访转写、截图说明或人工采集资料
- `00_前期研究/`
- 工作流主规范与质量门槛

## 输出

- `00_研究总览.md`
- `01_资料索引.md`
- `02_摘录卡片.md`
- `03_主题归纳.md`
- `04_创作简报.md`
- `_资料库/SRC-xxxx/metadata.json`
- `_资料库/SRC-xxxx/source-card.md`
- 可选匿名化 `_资料库/SRC-xxxx/comment-sample.md`

## 核心规则

### Step 0 职责

Step 0 技能。负责把真实世界资料整理为可追溯的创作依据和 Step 1 可继承的创作简报。

### 核心职责

1. 建立来源 ID、来源索引和资料库。
2. 区分已验证事实、合理推断和创作改编。
3. 提炼可用于剧本、人物、场景、视觉和声音的依据。
4. 标记版权、隐私、平台限制和不可复查内容。
5. 给 Step 1 提供可继承、可引用、可审查的创作简报。

### 来源与隐私边界

- 关键现实事实必须标 `SRC-xxxx` 来源 ID（当项目配置 `workflow.profile: agile` 敏捷模式时，Step 0 下游步骤放宽 `SRC-xxxx` 强制溯源校验，但 Step 0 资料库本身仍须登记来源并区分支撑事实、合理推断与创作改编）。
- 评论样本默认匿名化，不保存真实用户 ID。
- 不写入 cookie、token、账号、手机号、私信、平台缓存或浏览器登录态。
- 不绕过验证码、登录限制、付费墙、隐私权限或平台访问控制。
- 若平台风控、登录态、地区或权限导致采集失败，必须报告失败层，不伪装成功。

### 不负责的内容

- 故事内核定稿
- 角色母本和场景母本
- 镜头级分镜
- 图片或视频提示词
- 生产清单

### 外部参考资料统一收编

- 接收用户提供的外部参考文档、图片或视频时，优先通过 `cranefilm ref ingest <本地文件或目录> --project <path>`（支持 `--title`/`--platform`/`--model`/`--prompt`/`--note`/`--url`/`--tags`；只读查询用 `cranefilm ref list --project <path>`）按 SHA-256 去重复制收编，并与桌面端参考素材库共用 `.cranefilm/references.json`。
- 启用 Step 0 的项目，外部参考文档自动归入 `00_前期研究/_资料库/SRC-xxxx/` 并同步更新 `00_前期研究/01_资料索引.md`；未启用 Step 0 时归入 `assets/library/docs/DOC-xxxx/`；图片与视频归入 `assets/library/references/`。严禁在正式 `.md` 正文中写入本机绝对路径或盘符。

### 收尾交付与集中推审

- 正式研究文稿修改完成后，按需运行 `cranefilm content assemble --project <path>` 与 `cranefilm verify --project <path> --ide <id>`（可按需调用只读 MCP 工具 `check_project_freshness`、`get_review_queue_status` 辅助自查），外部智能体通过 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送至桌面端集中审核。
- 处理导演返修意见时，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations`（或返修工单资源 `review/annotations`）及 `文档/智能体工作区/待返修批注.md` 读取待处理工单，修订并重新校验后携带 `--resolves <ANN-xxx>`（或 MCP `review_push({ resolves })`）再次推送。

## 与总规范的关系 / 规则来源

- 本文件是 `film-researcher` 的长文规则源。
- 对应技能包位于 `packs/official-ai-video/skills/film-researcher/SKILL.md`。
- 若技能包与本文件冲突，以本文件和工作流主规范为准。
