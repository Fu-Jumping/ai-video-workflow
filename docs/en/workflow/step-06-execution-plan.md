# Step 6: Execution Plan & Rough-Cut Delivery

Step 6 coordinates image/video generation batches, tracks four-state asset records, ingests external media with full provenance, and handles offline rough-cut sequencing and delivery.

## Core Files (`06_执行计划/`)

- `06_执行计划/00_执行计划.md` — master production tracker (Steps 0–7 delivery status, blockers, gaps, packaging assets, and release gates)
- `06_执行计划/01_图片执行计划.md` — dispatchable, multi-person keyframe execution sheet
- `06_执行计划/02_视频执行计划.md` — dispatchable video generation sheet (inheriting `aspect_ratio`, `platforms.video.model`, and model-parameter-driven `platforms.video.max_shot_seconds`: 15-second default soft guidance, 30-second standard creative guideline, configurable up to 120 seconds for long-shot video models)
- `06_执行计划/03_剪映后期剪辑清单.md` — **auto-assembled** by `content assemble` from `03_分镜与镜头/` for post-production editing and packaging nodes (companion titles, overlays, and packaging assets live in `06_执行计划/包装物料/`)
- `06_执行计划/00_粗剪顺序表.md` — generated/refreshed by `roughcut plan` for CLI-driven rough-cut ordering

## Referencing Other Step Files

- Prefer inline-code relative paths such as `` `../04_关键帧生成/00_图片发片提示词总单.md` `` so links stay clean and independent of view-layer path rewriting.
- If you use clickable Markdown links, resolve them relative to the **referencing file's own directory** (`verify` flags missing targets as `broken-relative-link`).
- Track generation outcomes in `素材记录/`, keeping **platform status**, **download status**, **review status**, and **selection** strictly separated. Review and selection remain human-only decisions; pruned local files show download status "pruned (no local copy)" while keeping their metadata, hash, and remote reference intact.

## Media Ingest, Batch Import, Progress Marking & Prune (`media`)

All external renders and downloads should be archived cleanly into the project instead of dumped in `outputs/`:

### 1. Single / Small-Batch Ingest with Provenance (`media ingest`)

```powershell
cranefilm media ingest --project <project-path> `
  --target "镜头-001/关键帧-01" --file "<local-image>" `
  --platform "Midjourney" --model "v8.2" --prompt "<prompt>" `
  --note "candidate note" --source-url "https://example.com/asset" [--dry-run]
```

- Archives local images or videos directly into the matching entity directory (`02_世界设定/<category>/<entity>/`), symmetric 3-level shot directory (`04_关键帧生成/...` or `05_视频生成/...`, no `_媒体/` wrapper), or shared reference library (`--target reference`), incrementing version/candidate numbers and writing both main and batch records in `素材记录/`.
- Accepts `--target` forms such as `镜头-001/关键帧-01`, `镜头-001`, `@角色名三视图`, or `reference`; provenance flags `--platform`, `--model`, `--prompt`, `--note`, and `--source-url` (`http(s)` only, rejecting signed/token URLs) are persisted for Darkroom badges and MCP `list_media_status`.
- Source is marked imported, review stays unreviewed, and selection stays `false`.

### 2. Directory Batch Import (`media import-batch`)

```powershell
cranefilm media import-batch "<local-folder>" --project <project-path> `
  --category auto --skip-duplicates --platform "Dreamina" --model "Seedream" [--approve] [--enable] [--dry-run]
```

- `--category` supports `auto`, `character`, `scene`, `prop`, **`style`**, and `transition`.
- In `auto` mode, the scanner automatically classifies setting entities (including `style` assets), transition frames, **explicit shot keyframe images**, and **explicit shot videos**, filing each into its canonical folder with independent versioning and writing a text/image conflict reconciliation checklist (customizable via `--report <path>`).
- `--skip-duplicates` skips re-copying and duplicate records whenever an identical SHA-256 candidate already exists for the target.
- `--approve` marks imported candidates `accepted`; `--enable` adds imported images to multi-variant `active_variants[]` (shot videos remain single-select and are never auto-selected by `--enable`).

### 3. Lightweight Video Progress & Safe Pruning

- `media mark-generated --project <project-path> --shot <id> --status passed|generated|failed [--credits <n>] [--version <n>] [--note "<text>"]`: records video generation progress and credit cost without copying large MP4 files first.
- `media prune --project <project-path> --dry-run [--keep-recent N]`: previews disposable local files; pass `--yes` to remove only **rejected, unselected** local files (never touching accepted, unreviewed, or currently selected files).

## Desktop Rough-Cut Timeline, Multi-Track Audio & Local Delivery (`#/production`)

For interactive editing, multi-track audio mixing, and one-click local delivery, open **Production & Delivery (`#/production`)** in [CraneFilm](../desktop/index.md):

- **Video, subtitle & 3-lane audio timeline with real-time mixing**: arrange shot videos and still placeholders in `.cranefilm/sequence.json` alongside dedicated **Dubbing**, **BGM**, and **SFX** lanes, complete with lane Mute (`M`) / Solo (`S`), trim handles, per-clip audio controls (0%–200% volume, fade-in/out, loop-to-fill), subtitle cues, 60-step undo/redo, and real-time multi-track Web Audio mixing synced to dual-`<video>` A/B playback.
- **Portable project-local audio library (`assets/library/audio/`)**: import `.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, and `.flac` files with SHA-256 deduplication so timeline audio references stay relative and portable across machines.
- **Bundled pure LGPL FFmpeg MP4 export with audio mixing**: render a complete review MP4 mixing Dubbing, BGM, and SFX tracks (volume, fades, loop tiling, and soft-limiter protection) plus CJK subtitles directly on your machine using the bundled pure LGPL **FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK** runtime (100% offline, zero cloud cost; missing videos can render as still placeholders or be skipped without blocking export).
- **NLE handoff**: export **native Jianying drafts** (with multi-track audio materials and fades) or cross-platform **OpenTimelineIO (`.otio`) / FCP7XML (`.xml`)** delivery packages with staged audio media and ordered video folders.

## CLI Rough-Cut Delivery (`roughcut`)

For scripted or CLI-only workflows, the `roughcut` command family hands selected media to external editors without touching creative Markdown prose:

- `roughcut plan --project <project-path> [--check]`: creates or refreshes `06_执行计划/00_粗剪顺序表.md` from the content tree and media records (cut-order column is hand-editable).
- `roughcut pack --project <project-path> --out <directory>`: exports a read-only media snapshot with numbered per-cut segment folders and a top-level manifest (never moves or overwrites project originals).
- `roughcut draft --project <project-path> [--name <draft-name>]`: generates a native Jianying 11.6 draft with fresh IDs, offline encryption, and strict safety rails (refuses to write while Jianying or its tray process is running, verifies the `videoeditor.dll` fingerprint, backs up `root_meta_info.json`, and refuses to overwrite an existing draft directory).

> Note: CLI `00_粗剪顺序表.md` and Desktop `.cranefilm/sequence.json` are maintained independently. Rough-cut outputs are treated as pre-final assembly artifacts — Step 7 (publish materials) does not depend on them. When Jianying updates its binary fingerprint, see `apps/cli/vendor/README.md`.
