# official-ai-video

默认生视频模型为 Seedance，使用 Seedance 2.0 全能参考模式。Step 3/4/5 以 `场-XXX_<场名>/镜头组-XXX_<组名>/` 组织（短标题取自 H1 标题冒号后的文字；裸编号 `场-001` / `镜头组-001` 仍可读取），一个镜头对应一次默认 15 秒生成任务；正式视频提示词必须明确无配乐、无字幕。

这是 `ai-video-workflow` 的官方 AI 视频工作流 pack。

- 默认覆盖 Step 0 到 Step 6 的完整创作流程；已有完整剧本可用 script 模式从 Step 1 开始。
- 同时提供运行时技能、工作流规则、模板、checks 与 IDE 接入说明。
- 是 `ai-video-workflow init` 的默认官方 pack。
