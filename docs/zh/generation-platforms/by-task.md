# 按任务分组的生成模型

- 生图：GPT Image 系列（`openai` 直连、`gpt-image`、`gpt-image-2` 经 LibTV `lib-image-2`）、即梦（`dreamina`，如 Seedream 5.5 / 5.0 Lite 等，经 `dreamina-canvas`）、NanoBanana（`nanobanana`）、MiniMax 图像、Midjourney、LibTV（`libtv`）
- 图生视频：Seedance（`seedance`、`dreamina` 经 `dreamina-canvas` 对接 Seedance 2.5 `m2v` / `first_last_frame`）、Veo、Luma、Runway
- 角色一致性：GPT Image 系列、即梦（`dreamina`）、Runway
- 镜头延展：Seedance、Veo、Runway

> 口径说明：生成效果由「生成模型」决定，模型是第一选择对象；「平台/渠道」（LibTV、即梦 `dreamina-canvas`、官方直连）只指连接与绑定方式，同一模型换渠道效果基本一致。

CLI 会在 `init` 时记录默认生图模型与默认生视频模型。候选清单 `SUPPORTED_PLATFORMS`（沿用历史命名）当前共 13 项：`openai / gpt-image-2 / dreamina / veo / runway / luma / minimax / seedance / midjourney / libtv / nanobanana / gpt-image / none`，任一项都可作为 `platforms.image.default` 或 `platforms.video.default`（配置字段沿用历史命名，配置层不限定任务类型）；上表是按任务分类的推荐口径，`verify` 不强制校验该映射。

## Step 5 视频提示词合同与模型差异

所有项目的正式 Step 5 视频提示词都必须按固定顺序包含五区块合同（`元信息` / `可复制提示词` / `负面约束` / `平台执行设置` / `参考素材映射`；区块名沿用历史命名，外加自动维护的 `画布执行卡` 与 `媒体预览`），并在 `平台执行设置` 中显式写出默认生视频模型/平台名（取值与 `project.config.yaml` 的 `platforms.video.default` 一致），其余合同（1–6 连续 `镜头N：` 段、默认 15 秒软上限 / 常规 30 秒创作上限、显式配置 `platforms.video.max_shot_seconds` 最高允许 120 秒、`无配乐、无字幕`、负面约束、Step 4→5 参考资产继承链）对所有模型一律生效。

- `Seedance 2.x`（默认 `Seedance 2.0` 或配置的 `Seedance 2.5`）与 `全能参考模式` 两个标记仅对默认生视频平台为 `seedance` 的项目要求。
- 默认生视频平台为 `dreamina` 时，须显式声明 `dreamina`（支持通过 `dreamina-canvas` 对接 Seedance 2.5 全能参考 `m2v` 与首尾帧 `first_last_frame`，执行前须只读报价并经 `media ingest` 入库，公开规矩见母包 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`），不强制字面写死 `Seedance 2.0` 与 `全能参考模式`。
- 其他非 `seedance` 模型（`veo / runway / luma / minimax / midjourney` 等）不要求这两个标记，也不应照抄 seedance 模板中的这两个参数。

## Step 4 图片提示词合同与模型差异

- **midjourney 项目**：Step 4 正式文件除 `快速导读 / 中文完整版本 / 可复制提示词` 外还必须包含 `## 平台执行参数`（写清模型名、`--v 8.2`、`--ar`、`--style raw`、风格方向、可选 `stylize`、参考资产上传方式、负面约束执行方式）。可复制提示词写成英文（七要素 + 参数行），正文 ≤1024 字符；默认实拍电影感收尾，风格方向不写死，项目可按画面风格切换（插画、水墨、像素等）；中文完整版本仍为中文且 ≥180 字。V8 不支持 `--cref` / `--cw` / `--q` / `::`，负面约束优先正向描述，`--no` 仅单词级。Midjourney v8.2 模型与官方平台事实见母包 `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`。
- **gpt-image-2 项目**：同样包含 `## 平台执行参数`（须含 `平台：gpt-image-2` 与 `LibTV 模型：lib-image-2`），可复制提示词为中文自然语言且禁用 Midjourney 参数。
- **dreamina 项目**：同样包含 `## 平台执行参数` 并显式标明 `dreamina`（不要求 LibTV 专属字段），可复制提示词为中文自然语言且禁用 Midjourney 参数；非桌面通过 `dreamina-canvas` 执行生图与入库的公开规矩见母包 `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`。跨端复用项目级即梦画布绑定与参考图上传指纹映射时，可通过纯本地零额度命令 `cranefilm dreamina status|bind|unbind|lookup-upload|record-upload` 或只读 MCP `get_dreamina_status` 读写 `.cranefilm/dreamina-bindings.json`（严格零凭据禁存）。
