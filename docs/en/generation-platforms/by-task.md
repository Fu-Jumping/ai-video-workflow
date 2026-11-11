# Generation Models by Task

- Image generation: GPT Image series (`openai` direct channel, or `gpt-image-2` through the LibTV channel as `lib-image-2`), MiniMax image, Midjourney
- Image-to-video: Seedance, Veo, Luma, Runway
- Character consistency: GPT Image series, Runway
- Camera extension: Veo, Runway

> Terminology note: output quality is decided by the **generation model**, which is the primary selection target. "Platform/channel" (LibTV, Jimeng, official direct connection) only refers to the connection and binding method — the same model through a different channel behaves essentially the same.

The CLI records the default image model and default video model during `init`. The candidate list `SUPPORTED_PLATFORMS` (historical naming) is currently `openai / gpt-image-2 / veo / runway / luma / minimax / seedance / midjourney`; any entry may be set as `platforms.image.default` or `platforms.video.default` (config field names are historical; the config layer does not restrict by task). The table above is the recommended per-task mapping; `verify` does not enforce it.

## Step 4 Image Prompt Contract and Model Differences

For projects whose default image model is midjourney, Step 4 deliverables must include `## 平台执行参数` (historical block name; model name, `--v 8.2`, `--ar`, `--style raw`, style direction, stylize, reference asset upload method, and negative constraint execution method) in addition to `快速导读 / 中文完整版本 / 可复制提示词`. The copyable prompt must be written in English (seven elements + parameter line) and its body must be ≤1024 characters. The default style direction is a photorealistic film look, but it is not fixed; projects may switch to illustration, ink wash, pixel art, etc. based on the visual style. The Chinese full version remains in Chinese and must be ≥180 characters. V8 does not support `--cref` / `--cw` / `--q` / `::`; negative constraints should prefer positive descriptions, and `--no` accepts word-level exclusions only. Midjourney v8.2 model and official platform facts are in the pack at `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`.
