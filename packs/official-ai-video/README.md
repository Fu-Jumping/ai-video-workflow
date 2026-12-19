# official-ai-video

The default video generation model is Seedance 2.x (`Seedance 2.0`, or configurable `platforms.video.model` such as `Seedance 2.5`) in all-purpose reference mode. Steps 3-5 use `场-XXX_<场名>/镜头组-XXX_<组名>/` directories (short titles come from the H1 title after the colon; bare numbered directories such as `场-001` / `镜头组-001` still read, and insert-shot suffixes such as `镜头-007a` are supported). One shot maps to one generation task (default 15s, configurable via `platforms.video.max_shot_seconds`; aspect ratio configurable via `aspect_ratio`, e.g., `16:9` or `21:9`), and formal video prompts explicitly require no music and no subtitles.

The flagship workflow pack for AI video creators.

- Supports both `standard` and `agile` (`workflow.profile: agile`) workflows, with configurable `workflow.keyframe_mode` (`all | on_demand | skip`), Step 1 free-draw sandbox (`01_概念策划/01_自由抽卡沙盒.md`), Step 2 prop manifest (`02_世界设定/道具清单.md`), Step 5 transition frames (`05_视频提示词/_衔接帧/`), and Step 6 packaging/EDL (`06_执行计划/包装物料/` & auto-assembled `03_剪映后期剪辑清单.md`).
- Includes the default Step 0 to Step 7 workflow; complete-script projects can use script mode and start from Step 1.
- Ships runtime skills, workflow rules, templates, checks, and IDE integrations.
- Powers the default `ai-video-workflow init` path.
