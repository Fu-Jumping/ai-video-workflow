# official-ai-video

默认生视频模型为 Seedance 2.x（默认 `Seedance 2.0`，支持通过 `platforms.video.model` 配置为 `Seedance 2.5`）全能参考模式。Step 3/4/5 以 `场-XXX_<场名>/镜头组-XXX_<组名>/` 组织（短标题取自 H1 标题冒号后的文字；裸编号 `场-001` / `镜头组-001` 仍可读取，且支持 `镜头-007a` 等插镜编号），一个镜头对应一次生成任务（目标时长默认 15 秒，可由 `platforms.video.max_shot_seconds` 配置；画幅可由 `aspect_ratio` 配置为 `16:9`、`21:9` 等）；正式视频提示词必须明确无配乐、无字幕。

这是 `ai-video-workflow` 的官方 AI 视频工作流 pack。

- 同时支持 `standard` 标准流程与 `agile` 敏捷模式（`workflow.profile: agile`），支持 `workflow.keyframe_mode`（`all | on_demand | skip`）、Step 1 自由抽卡沙盒（`01_概念策划/01_自由抽卡沙盒.md`）、Step 2 道具清单（`02_世界设定/道具清单.md`）、Step 5 衔接帧槽（`05_视频提示词/_衔接帧/`）及 Step 6 包装物料（`06_执行计划/包装物料/`）与自动汇总的 `03_剪映后期剪辑清单.md`。
- 默认覆盖 Step 0 到 Step 7 的完整创作流程；已有完整剧本可用 script 模式从 Step 1 开始。
- 同时提供运行时技能、工作流规则、模板、checks 与 IDE 接入说明。
- 是 `ai-video-workflow init` 的默认官方 pack。
