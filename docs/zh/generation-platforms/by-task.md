# 按任务分组的生成模型

- 生图：GPT Image 系列（`openai` 直连渠道，或 `gpt-image-2` 经执行渠道 LibTV `lib-image-2`）、MiniMax 图像、Midjourney
- 图生视频：Seedance、Veo、Luma、Runway
- 角色一致性：GPT Image 系列、Runway
- 镜头延展：Veo、Runway

> 口径说明：生成效果由「生成模型」决定，模型是第一选择对象；「平台/渠道」（LibTV、即梦、官方直连）只指连接与绑定方式，同一模型换渠道效果基本一致。

CLI 会在 `init` 时记录默认生图模型与默认生视频模型。候选清单 `SUPPORTED_PLATFORMS`（历史命名）当前为 `openai / gpt-image-2 / veo / runway / luma / minimax / seedance / midjourney`，任一项都可作为 `platforms.image.default` 或 `platforms.video.default`（配置字段沿用历史命名，配置层不限定任务类型）；上表是按任务分类的推荐口径，`verify` 不强制校验该映射。

## Step 5 视频提示词合同与模型差异

所有项目的正式 Step 5 视频提示词都必须包含五区块合同（`元信息` / `平台执行设置` / `参考素材映射` / `可复制提示词` / `负面约束`；区块名沿用历史命名），并在 `平台执行设置` 中显式写出默认生视频模型名（取值与 `project.config.yaml` 的 `platforms.video.default` 一致），其余合同（`无配乐、无字幕`、负面约束、Step 4→5 参考资产继承链）对所有模型一律生效。

`Seedance 2.0` 与 `全能参考模式` 两个标记仅对默认生视频模型为 seedance 的项目要求；非 seedance 模型（veo / runway / luma / minimax / midjourney）不要求这两个标记，也不应照抄 seedance 模板中的这两个参数。

## Step 4 图片提示词合同与模型差异

默认生图模型为 midjourney 的项目，Step 4 正式文件除 `快速导读 / 中文完整版本 / 可复制提示词` 外还必须包含 `## 平台执行参数`（区块名沿用历史命名；写清模型名、`--v 8.2`、`--ar`、`--style raw`、风格方向、stylize、参考资产上传方式、负面约束执行方式）。可复制提示词写成英文（七要素 + 参数行），正文 ≤1024 字符；默认实拍电影感收尾，风格方向不写死，项目可按画面风格切换（插画、水墨、像素等）；中文完整版本仍为中文且 ≥180 字。V8 不支持 `--cref` / `--cw` / `--q` / `::`，负面约束优先正向描述，`--no` 仅单词级。Midjourney v8.2 模型与官方平台事实见母包 `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`。
