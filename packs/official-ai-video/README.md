# official-ai-video

The default video generation model is Seedance 2.0 in all-purpose reference mode. Steps 3-5 use `场-XXX_<场名>/镜头组-XXX_<组名>/` directories (short titles come from the H1 title after the colon; bare numbered directories such as `场-001` / `镜头组-001` still read), one shot maps to one 15-second generation task, and formal video prompts explicitly require no music and no subtitles.

The flagship workflow pack for AI video creators.

- Includes the default Step 0 to Step 6 workflow; complete-script projects can use script mode and start from Step 1.
- Ships runtime skills, workflow rules, templates, checks, and IDE integrations.
- Powers the default `ai-video-workflow init` path.
