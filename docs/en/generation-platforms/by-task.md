# Generation Models by Task

- Image generation: GPT Image series (`openai` direct, `gpt-image`, or `gpt-image-2` through LibTV `lib-image-2`), Dreamina (`dreamina`, e.g. Seedream 5.5 / 5.0 Lite via `dreamina-canvas`), NanoBanana (`nanobanana`), MiniMax image, Midjourney, LibTV (`libtv`)
- Image-to-video: Seedance (`seedance`, or `dreamina` via `dreamina-canvas` for Seedance 2.5 `m2v` / `first_last_frame`), Veo, Luma, Runway
- Character consistency: GPT Image series, Dreamina (`dreamina`), Runway
- Camera extension: Seedance, Veo, Runway

> Terminology note: output quality is decided by the **generation model**, which is the primary selection target. "Platform/channel" (LibTV, Dreamina `dreamina-canvas`, official direct connection) only refers to the connection and binding method — the same model through a different channel behaves essentially the same.

The CLI records the default image model and default video model during `init`. The candidate list `SUPPORTED_PLATFORMS` (historical naming) currently contains 13 entries: `openai / gpt-image-2 / dreamina / veo / runway / luma / minimax / seedance / midjourney / libtv / nanobanana / gpt-image / none`. Any entry may be set as `platforms.image.default` or `platforms.video.default` (config field names are historical; the config layer does not restrict by task). The table above is the recommended per-task mapping; `verify` does not enforce it.

## Step 5 Video Prompt Contract and Model Differences

Every project's formal Step 5 video prompt must include the five-section contract in canonical order (`元信息` / `可复制提示词` / `负面约束` / `平台执行设置` / `参考素材映射`, plus auto-maintained `画布执行卡` and `媒体预览`), and explicitly declare the default video model/platform name matching `platforms.video.default` in `project.config.yaml`. The remaining contract items (1–6 consecutive `镜头N：` sections, 15-second default soft guidance / 30-second standard creative guideline, configurable up to 120 seconds via `platforms.video.max_shot_seconds` for long-shot models, `无配乐、无字幕`, negative constraints, and Step 4→5 reference-asset inheritance) apply to every model.

- `Seedance 2.x` (`Seedance 2.0` default or configured `Seedance 2.5`) and `全能参考模式` are required only when `platforms.video.default` is `seedance`.
- When `platforms.video.default` is `dreamina`, declare `dreamina` explicitly (connecting via `dreamina-canvas` for Seedance 2.5 `m2v` or `first_last_frame` with read-only quote confirmation + `media ingest`; see `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`); literal `Seedance 2.0` / `全能参考模式` strings are not forced.
- Other non-seedance models (`veo / runway / luma / minimax / midjourney`, etc.) do not require those two markers and should not copy them from the Seedance template.

## Step 4 Image Prompt Contract and Model Differences

- **midjourney projects**: Step 4 deliverables must include `## 平台执行参数` (historical block name; model name, `--v 8.2`, `--ar`, `--style raw`, style direction, optional `stylize`, reference asset upload method, and negative constraint execution method) in addition to `快速导读 / 中文完整版本 / 可复制提示词`. The copyable prompt must be written in English (seven elements + parameter line) and its body must be ≤1024 characters. The default style direction is a photorealistic film look, but it is not fixed; projects may switch to illustration, ink wash, pixel art, etc. based on the visual style. The Chinese full version remains in Chinese and must be ≥180 characters. V8 does not support `--cref` / `--cw` / `--q` / `::`; negative constraints should prefer positive descriptions, and `--no` accepts word-level exclusions only. Midjourney v8.2 model and official platform facts are in the pack at `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md`.
- **gpt-image-2 projects**: Also include `## 平台执行参数` (`平台：gpt-image-2` and `LibTV 模型：lib-image-2`); the copyable prompt stays in natural Chinese with no Midjourney flags.
- **dreamina projects**: Also include `## 平台执行参数` declaring `dreamina` (no LibTV-specific fields required); the copyable prompt stays in natural Chinese with no Midjourney flags. Non-desktop `dreamina-canvas` execution & `media ingest` rules are documented in `packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`. For cross-client canvas binding and uploaded reference SHA-256 deduplication, use the strictly offline, zero-credit CLI commands `cranefilm dreamina status|bind|unbind|lookup-upload|record-upload` or read-only MCP `get_dreamina_status` over `.cranefilm/dreamina-bindings.json` (zero credentials stored).
