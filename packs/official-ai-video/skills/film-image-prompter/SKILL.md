---
name: film-image-prompter
description: 用于生成面向项目默认图片平台的中文图片提示词，保证单画面稳定、自足可生图。
---

# film-image-prompter

## 适用场景 / Use When

- Step 2 和 Step 3 已稳定，需要正式编写 Step 4 图片提示词。
- 需要输出中文完整版本、单画面稳定、可直接投喂模型的 prompt。

## 触发条件 / Trigger Conditions

- 请求“写图片提示词”“补 Step 4”“重写图片 prompt”“做锚点文档”。
- 当前 prompt 依赖项目上下文、内部代号、导演解释或多个状态混写。

## 不适用场景 / Do Not Use When

- Step 2 的角色或场景母本未稳定。
- Step 3 的镜头和关键帧拆分未稳定。
- 当前任务只是执行生成或做 Step 6 分发。

## 输入

- Step 2 的角色母本和场景母本
- Step 3 `03_分镜与镜头/` 里的关键帧区块与镜头汇总
- `04_关键帧生成/`

## 输出

- 关键帧图片提示词（汇总于顶层只读总单 `04_关键帧生成/00_图片发片提示词总单.md`，无逐镜 `.md` 文件）
- Step 4 日志

## 核心规则

- 默认图片平台由项目初始化时选择并记录（`platforms.image.default`，支持 `midjourney` / `gpt-image-2` / `dreamina` / `nanobanana` / `gpt-image` / `libtv` / `openai` / `none`），不在此处写死模型名；关键帧策略由 `workflow.keyframe_mode`（`all` / `on_demand` / `skip`）控制。
- 每个正式发片区块固定包含：`快速导读`、`中文完整版本`、`可复制提示词`（及末尾 `避免：`）。
- Step 4 统一输出顶层只读总单 `04_关键帧生成/00_图片发片提示词总单.md`（不生成逐镜 `.md` 文件）；桌面端手工锁定的关键帧提示词保存在 `.cranefilm/shot-overrides.json`，外部 AI 严禁篡改该文件，修改 `03_分镜与镜头/` 后 `content assemble` 仍保留锁定稿，须关注 CLI/MCP 锁定提示并由导演在桌面端核对合并或解锁。
- 画面事实源在 `03_分镜与镜头/`：改画面先改关键帧区块，再运行 `content assemble` 刷新总单，不要直接手改总单。
- 元信息必须写清镜头组、镜头编号、对应分镜和关键时刻。
- 关键帧图片直接落在对称三级目录 `04_关键帧生成/<场目录>/<镜头组目录>/<镜头目录>/`（无 `_媒体/`），例如 `镜头-001_<镜头短标题>_关键帧-01_v001_c01.png`；编号只表示顺序，不默认绑定首帧或尾帧；`outputs/` 不存过程图。
- 各区块末尾的「媒体预览」由 `content assemble` 自动维护：有真实文件时写相对路径预览，没有时只写文字占位；不计入必需区块，也不是素材事实源。
- 每镜默认 1 张关键帧，必要时增加，但不得多于分镜数或超过 4 张。
- `快速导读` 只写纯视觉事实。
- 中文正文和可复制提示词都必须独立重建同一稳定画面，并以 `避免:` 或 `避免：` 收尾；正向正文不写罗盘方位词、元语言或反向否定句（“不再有/没有任何”等）。
- 不使用内部代号、心理词、导演解释、上下文依赖或多状态混写；窄款式词留在 Step 2 绑定层，此处与参考图保持大门类一致。
- 主角色参考统一写成 `@角色名三视图`（多装束 `@角色名_装束三视图`），特殊场景参考写成 `@场景名场景图`（多机位 `@场景名_机位场景图`），关键道具写成 `@道具名道具图`（多态 `@道具名_状态道具图`），风格参考按需写成 `@风格名风格图`；`03_分镜与镜头/` 关键帧源文件中若含 V6 双向实体引用 `[@显示名](ref:实体编号)`，修改文案时**严禁剥离 `(ref:...)` 稳定编号**（`content assemble` 生成 Step 4 总单可复制提示词时会自动去除 `(ref:...)` 包装）。
- Step 3 声明的必带参考资产必须同时出现在 `中文完整版本` 和 `可复制提示词` 中。
- 识别参考不等于构图约束：@xx三视图 / @xx场景图 / @xx道具图 默认用于认人物、服装、空间与器物；需要复刻构图或机位时，必须显式写清构图要求。
- 默认图片平台为 midjourney 时，正式发片区块额外包含 `## 平台执行参数`（平台、`--v 8.2`、`--ar` 按项目 `aspect_ratio`、`--style raw`、风格方向、可选 `stylize` 仅在配置 `platforms.image.stylize` 时输出、参考资产上传方式、负面约束执行方式）。
- midjourney 项目在 `keyframe_mode: on_demand` 下标注“画布对话自生 / 按需占位”的帧免除 MJ 英文与 180 字硬校验；正式填写时中文完整版本须 ≥180 字（去避免段），风格方向不写死（默认实拍电影感，可按画面风格切换插画、水墨、像素、动漫等），可复制提示词写成英文，7 要素 + 参数行，正文 ≤1024 字符；避免段只写单词级否定。
- 平台事实以当前 IDE 运行镜像的 `indexes/platform-midjourney-v82.md`（母包源路径 `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`）为准。
- 默认图片平台为 gpt-image-2 时，正式发片区块同样包含 `## 平台执行参数`，须含 `平台：gpt-image-2` 与 `LibTV 模型：lib-image-2`（平台经 LibTV 执行）；可复制提示词保持中文自然语言，不使用 Midjourney 参数；`nanobanana` / `gpt-image` / `libtv` / `none` 按配置参数块输出。启用精修分支时可选追加 `## 精修配置` 与 `## 精修负面约束`。
- 默认图片平台为 `dreamina` 时，正式区块包含 `## 平台执行参数` 并显式标明 `dreamina`（不要求 LibTV 专属字段），`可复制提示词` 写中文自然语言、不使用 Midjourney 参数；非桌面通过 `dreamina-canvas`（支持 `t2i` / `i2i`，如 Seedream 5.5 / Seedream 5.0 Lite 等，具体以 `model ls --type image` 实时结果为准）执行时，先用纯本地零额度命令 `cranefilm dreamina status|lookup-upload`（或只读 MCP `get_dreamina_status`）查共享 `.cranefilm/dreamina-bindings.json`，将 Step 2 参考图上传挂节点后用 `dreamina record-upload` 登记并用 `--ref node:<id>` / 执行期 `{{node:<id>}}` 关联（节点 ID 不写回事实源），严格走只读报价（`node quote` 或退出码 `10`）获用户明确同意后再生成，终态下载后用 `cranefilm media ingest --project <项目路径> --target 镜头-NNN/关键帧-NN --file <文件>`（可附 `--platform`/`--model`/`--prompt`/`--note`/`--source-url` 留痕；批量导入用 `media import-batch --skip-duplicates`）收编进对称三级目录 `04_关键帧生成/<场目录>/<镜头组目录>/<镜头目录>/`（无 `_媒体/`）与 `素材记录/`，并交用户审核选片。
- 即梦画布公开事实与映射见当前 IDE 运行镜像的 `indexes/platform-dreamina-canvas.md`（母包源路径 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`）。
- 收尾交付：正式关键帧提示词修改完成后运行 `content assemble` 与 `verify`（推审前可调用只读 MCP `lint_project_prompts` / `list_media_status` / `get_dreamina_status` 自查），外部智能体通过 `cranefilm review push --project <path> --title "<标题>" --summary "<摘要>"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或 MCP `review_push`）推送集中审核；处理导演返修意见时，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations`（或资源 `review/annotations`）及 `文档/智能体工作区/待返修批注.md` 读取工单，完成修订后携带 `--resolves` 重推。

## 与总规范的关系 / 规则来源

- 本文件是运行打包层 skill。
- 长文规则源是 `packs/official-ai-video/skills-longform/film-image-prompter.md`。
- 若本文件与长文规则源或工作流主规范冲突，以长文规则源和主规范为准。
