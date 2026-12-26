---
name: film-researcher
description: 用于真实题材、现实原型、新闻采访、历史资料、评论样本和视觉依据的 Step 0 前期研究整理。
---

# film-researcher

## 适用场景 / Use When

- 项目取材于真实世界、现实原型、历史事件、新闻报道、采访、纪录片、公开评论或人文观察。
- 需要先收集、整理、摘录和归纳资料，再进入故事内核或剧本策划。

## 触发条件 / Trigger Conditions

- 请求“先做资料收集”“查报道”“整理采访”“基于真实原型”“历史资料”“评论区反应”“人文表达”。
- 现实依据会影响主题、人物、场景、视觉细节或改编边界。

## 不适用场景 / Do Not Use When

- 用户已经提供完整剧本，并明确不需要追溯现实资料。
- 当前任务只是修改单个镜头、prompt 或执行单。
- 资料涉及非公开隐私、付费墙、验证码规避或绕过平台访问控制。

## 输入

- 用户主题、关键词、链接、本地文件、采访转写、截图说明或人工采集资料
- `00_前期研究/`
- 工作流主规范与质量门槛

## 输出

- 研究总览、资料索引、摘录卡片、主题归纳、创作简报
- `_资料库/SRC-xxxx/metadata.json`
- `_资料库/SRC-xxxx/source-card.md`
- 可选匿名化 `_资料库/SRC-xxxx/comment-sample.md`

## 核心规则

- 关键现实事实必须标 `SRC-xxxx` 来源 ID（当项目配置 `workflow.profile: agile` 时，Step 0 下游步骤放宽 `SRC-xxxx` 强制溯源，但 Step 0 研究资料库仍需记录来源并区分事实与改编）。
- 必须区分已验证事实、合理推断和创作改编。
- 评论样本默认匿名化，不保存真实用户 ID。
- 不写入 cookie、token、账号、手机号、私信、平台缓存或浏览器登录态。
- 不绕过验证码、登录限制、付费墙、隐私权限或平台访问控制。
- 不越级写故事内核、角色母本、分镜、prompt 或生产清单。
- 外部参考资料收编：外部本地参考文档、图片或视频可用 `cranefilm ref ingest <来源> --project <path>`（支持 `--title`/`--platform`/`--note`/`--url`/`--tags`；只读列出用 `ref list`）按 SHA-256 去重收编——启用 Step 0 时参考文档自动归入 `00_前期研究/_资料库/SRC-xxxx/` 并同步更新资料索引与跨端 `.cranefilm/references.json`（未启用 Step 0 时文档归入 `assets/library/docs/DOC-xxxx/`），图片/视频归入 `assets/library/references/`，严禁在正式 `.md` 正文中写入本机绝对路径或盘符。
- 收尾交付：正式文稿修改完成后按需运行 `content assemble` 与 `verify`（改稿前后可按需通过只读 MCP 工具 `check_project_freshness` / `get_review_queue_status` 自查），外部智能体通过 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送集中审核；处理导演返修意见时，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations`（或资源 `review/annotations`）及 `文档/智能体工作区/待返修批注.md` 读取工单，完成修订后携带 `--resolves` 重推。

## 与总规范的关系 / 规则来源

- 本文件是运行打包层 skill。
- 长文规则源位于 `packs/official-ai-video/skills-longform/film-researcher.md`。
- 若存在冲突，以长文规则源、`workflow-spec.md` 和 `quality-gates.md` 为准。
