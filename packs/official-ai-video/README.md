# official-ai-video

The default video generation model is Seedance 2.x (`Seedance 2.0`, or configurable `platforms.video.model` such as `Seedance 2.5`) in all-purpose reference mode. Steps 3–5 use `03_分镜与镜头/`, `04_关键帧生成/`, and `05_视频生成/` with symmetric `场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` directories (short titles come from the H1 title after the colon; bare numbered directories still read, and insert-shot suffixes such as `镜头-007a` are supported). One shot maps to one generation task (default 15s, configurable via `platforms.video.max_shot_seconds`; aspect ratio configurable via `aspect_ratio`, e.g., `16:9` or `21:9`), and formal video prompts explicitly require no music and no subtitles.

The flagship workflow pack for AI video creators.

- Supports both `standard` and `agile` (`workflow.profile: agile`) workflows, with configurable `workflow.keyframe_mode` (`all | on_demand | skip`), Step 1 free-draw sandbox (`01_概念策划/01_自由抽卡沙盒.md`), Step 2 per-entity folders (`02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md` + auto-generated `00_设定总表.md`, images stored directly inside the main entity folder without `_媒体/`), Step 4/5 top-level read-only copyable prompt sheets (`04_关键帧生成/00_图片发片提示词总单.md`, `05_视频生成/00_视频发片提示词总单.md`, overrides in `.avw/shot-overrides.json`), Step 5 transition frames (`05_视频生成/_衔接帧/`), and Step 6 packaging/EDL (`06_执行计划/包装物料/` & auto-assembled `03_剪映后期剪辑清单.md`).
- Includes the default Step 0 to Step 7 workflow; complete-script projects can use script mode and start from Step 1.
- Ships runtime skills, workflow rules, templates, checks, and IDE integrations.
- Powers the default `ai-video-workflow init` path.
