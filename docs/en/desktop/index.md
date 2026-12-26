# CraneFilm — Director Companion Workbench

**CraneFilm** (`apps/desktop/`) is the Electron + React visual workbench built specifically for human directors working on a `cranefilm` film project. It reads and writes the exact same local project folder (`project.config.yaml`, `01_概念策划/` through `07_发布物料/`, `素材记录/`, and `.cranefilm/`) as the CLI and external AI clients — so you never have to choose between visual editing and AI collaboration.

## Download, Verify, and Launch

### Option A: Windows x64 Installer (Recommended for Creators)

Pre-built Windows x64 draft release artifacts are produced by the repository workflow `.github/workflows/build-ffmpeg-lgpl.yml` (default tag `v0.1.0`):

- **Per-user zero-elevation NSIS installer**: `CraneFilm-0.1.0-x64-Setup.exe` installs into your local user directory (`%LOCALAPPDATA%`) without requiring administrator privileges.
- **Bundled LGPL runtime**: ships with a pure LGPL build of **FFmpeg 7.1.1**, **OpenH264**, and **Noto Sans CJK** fonts for offline MP4 rendering with Chinese/English subtitles (see [THIRD-PARTY-NOTICES.md](https://github.com/Fu-Jumping/cranefilm/blob/master/THIRD-PARTY-NOTICES.md)).
- **Integrity verification**: before running the installer, compare its SHA-256 hash against the accompanying `SHA256SUMS.txt` using PowerShell:

```powershell
Get-FileHash .\CraneFilm-0.1.0-x64-Setup.exe -Algorithm SHA256
```

- **Windows SmartScreen notice**: unsigned open-source community builds may trigger a Windows Defender SmartScreen warning on first launch. Verify `SHA256SUMS.txt` first, then select **More info → Run anyway** only if the hash matches the release asset.

### Option B: Launch Locally from Source

Requires **Node.js 24+** and **pnpm 10+**:

```powershell
pnpm install
pnpm --filter ./apps/cli build
pnpm desktop:dev
```

To verify or package locally:

```powershell
pnpm desktop:build
pnpm desktop:test
pnpm desktop:dist
```

## Four-Zone Darkroom Workbench

CraneFilm uses a **Darkroom Cyan-Blue dual theme** (dark-first for evaluating imagery and footage, with one-click light theme switching in the sidebar footer) and a **6-language interface** (`简体中文`, `繁體中文`, `English`, `日本語`, `Français`, `Español`, with automatic OS locale detection and live switching from the titlebar, sidebar footer, or **App Settings** without altering user-authored project prose), arranged into four fixed zones:

1. **Top Titlebar (38px)**: Home button, reveal project folder in OS file manager, project switcher dropdown, quick **Project Config** trigger, current breadcrumb, unsaved-changes indicator dot, active generation status pill, 6-language switcher, and recent projects menu.
2. **Left Icon Rail (50px)**: Workflow shortcut, **Overview** (`#/overview`), **Centralized Review** (`#/review`, with pending batch badge), **Darkroom Media Picking** (`#/generation`, with live task status dot), **Reference Library** (`#/library`), **Project Config** (`#/project-config`), plus theme toggle, language switcher, and **App Settings** (`#/app-settings`).
3. **Bottom L-Shaped 7-Step Bar (40px)**: Visual progress bar across the 7 production workspaces (`#/planning`, `#/settings`, `#/storyboard`, `#/images`, `#/videos`, `#/production`, `#/publish`), illuminating completed stages in cyan.
4. **Main Workspace Canvas**: Context-focused editing, preview, review, or timeline workspace with cross-process write locking and live external file-change notifications.

## Project Creation, Script Import, and Visual Workspaces

### Start Page (`#/open`) & Overview (`#/overview`)

- **New Project**: pick project name, parent folder, aspect ratio, default image/video models, primary external AI editor, workflow profile (`standard` or `agile`), and keyframe mode (`all`, `on_demand`, or `skip` — defaults to `standard` + `on_demand`). Even when Desktop runs in `readonly` mode (which blocks edits to existing projects), initializing a brand-new project in an empty folder (`POST /api/project/create`) remains intentionally allowed.
- **Import Existing Script**: paste or select an existing script file directly during onboarding so Desktop initializes the project in script-first mode (`01_概念策划/剧本.md`) without manual CLI commands.
- **Open Existing Project**: open any CLI-generated or Desktop-generated project folder, with recent-project health checks and one-click relinking if a folder moved.
- **Overview (`#/overview`)**: live snapshot of step completion, shot counts, media readiness, pending external review items, and quick jumps into any stage.

### Steps 1–7 Visual Workspaces

- **Concept & Script (`#/planning`)**: edit `00_决策记录.md`, `01_自由抽卡沙盒.md`, `故事内核.md`, and `剧本.md` with structured outlines and unsaved-edit protection.
- **World Settings (`#/settings`)**: manage single-entity folders (`02_世界设定/<角色|场景|道具|风格>/<name>/00_<name>.md`), 6 stable ID classes (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`), character states, scene angles, and reference image assignments.
- **Storyboard Tree (`#/storyboard`)**: browse and edit the 4-level tree (`Scene / Shot Group / Shot / Storyboard Segment`), manage `#### 关键帧 NN` blocks, and preserve bidirectional entity reference tags (`[@DisplayName](ref:entity-id)`).
- **Keyframes (`#/images`) & Videos (`#/videos`)**: inspect assembled prompts, apply per-shot manual overrides or locks (stored safely in `.cranefilm/shot-overrides.json`), and toggle per-shot keyframes under **Agile Direct-to-Video** (`workflow.profile: agile`, `workflow.keyframe_mode: all | on_demand | skip` — add keyframes to individual shots under `skip`, or skip individual shots under `all`) without ever deleting existing prompts or media.
- **Production & Delivery (`#/production`)**: rough-cut timeline sequencing, 3-lane multi-track audio (Dubbing / BGM / SFX) with real-time Web Audio mixing, A/B dual-video preview, subtitle cues, and multi-route local export.
- **Publish Materials (`#/publish`)**: edit multi-platform titles, descriptions, hashtags, and cover copy across `07_发布物料/`.

## Darkroom Media Picking (`#/generation`)

The Darkroom page brings every candidate image and video into one distraction-free picking stage:

- **Source Provenance Badges**: every candidate clearly shows whether it is **External Import** (`外部导入`) or **Project Generated** (`项目生成`), along with its recorded platform, model, and version/candidate number.
- **Collapsible Provenance Inputs**: when importing external renders (from Midjourney, Dreamina, Kling, Runway, etc.), expand the optional provenance fields to record source platform, model, prompt, note, and clean `http(s)` URL.
- **Full Category Coverage including `style`**: organize and pick candidates across `character`, `scene`, `prop`, **`style`**, `keyframe`, `video`, and `transition` frames.
- **Human-Only Selection Discipline**: importing or downloading never auto-selects a candidate behind your back; review status (`accepted` / `rejected`) and final selection stay strictly director-controlled and sync to `素材记录/`.

## Reference Library (`#/library`)

The project-scoped Reference Library keeps all inspiration and source assets portable inside the project folder (synced with CLI via `.cranefilm/references.json`):

- **Images & Videos with Deduplication**: drag-and-drop, clipboard paste, or file picker import automatically copies files into `assets/library/references/`, deduplicating exact matches by **SHA-256** and flagging visually similar images via **dHash**.
- **Dedicated Reference Documents Intake**: import `.md`, `.txt`, `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.csv`, and similar reference materials in one click — projects with Step 0 enabled archive them into `00_前期研究/_资料库/SRC-xxxx/` (updating `01_资料索引.md`), while script-mode projects archive into `assets/library/docs/DOC-xxxx/`.
- **Provenance Metadata Editor**: edit title, source note, platform, model, prompt, URL, and tags at any time in the metadata dialog; changes immediately reflect in CLI `ref list` and MCP `list_media_status`.
- **Filters, Relinking, and Actions**: switch across 5 filter tabs (`All`, `External`, `Generated`, `Unreferenced`, `Missing`), batch-relink moved files, crop reference stills, assign directly as a setting anchor (zero credits), or attach to keyframes/shots.

## Centralized Review (`#/review`)

When external AI clients edit Markdown files and call `review push` (or MCP `review_push`), every batch lands in `#/review` so you inspect changes like a film director:

- **Three-Column Review Stage**: left queue rail (Pending / Resolved tabs + category filter chips for Script, Settings, Storyboard, Prompts, Publish), center semantic field-diff stage, and right quick-peek context pane.
- **Field-Level Red/Green Diff**: compares each changed formal file against `.cranefilm/review-baseline/` at field granularity instead of noisy raw line diffs, highlighting verify/lint/freshness check counts.
- **Dual Preview Mode**: toggle between **Current Draft** (what is on disk now) and **Baseline Original** (before the AI edit) in the peek pane.
- **Per-Field Partial Keep & Revert**: accept the good fields and revert unwanted fields inside a single file — Desktop writes the merged result cleanly and advances `.cranefilm/review-baseline/` so subsequent reviews stay accurate.
- **Structured Revision Tickets (`ANN-xxx`)**: click **Request Revision** on any file or field to emit a structured ticket saved to `.cranefilm/review-annotations.json` and mirrored to `文档/智能体工作区/待返修批注.md`. External AI clients read tickets via `list_open_annotations` / `review annotations` and auto-resolve them on the next `review push --resolves ANN-xxx`.
- **Manual Prompt Lock Protection (`.cranefilm/shot-overrides.json`)**: if you manually edited and locked a shot's keyframe or video prompt in Desktop, `content assemble` preserves your locked wording even when an external AI edits upstream files in `03_分镜与镜头/`, and `#/review` surfaces an explicit lock-conflict notice so you decide whether to keep your lock or adopt the new draft.

## Rough-Cut Timeline, Multi-Track Audio, and Local Delivery (`#/production`)

Step 6 in Desktop provides an end-to-end offline rough-cut, multi-track audio mixing, and delivery suite:

- **Video, Subtitle & 3-Lane Audio Timeline with Real-Time Mixing**: arrange selected shot videos and still placeholders alongside dedicated **Dubbing**, **BGM**, and **SFX** lanes, complete with lane Mute (`M`) / Solo (`S`), pointer drag and edge trim handles, a compact clip inspector (0%–200% volume, fade-in/out, loop-to-fill, snap-to-playhead, fit-to-timeline), 60-step unified undo/redo (`Ctrl+Z` / `Ctrl+Y`), and real-time multi-track Web Audio mixing locked to dual-`<video>` A/B playback.
- **Portable Project-Local Audio Library (`assets/library/audio/`)**: import `.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, and `.flac` files (with magic-byte validation, 100 MB size cap, and SHA-256 deduplication) directly into the project folder so audio references stay strictly relative and portable across machines.
- **Export Preflight**: inspects missing video clips, unreviewed shots, aspect ratio, FPS, total duration, and multi-track audio status before export — missing videos and missing/unreadable audio clips never block export (choose still placeholder or skip for missing videos; broken audio clips surface non-blocking warnings and skip cleanly).
- **Local MP4 Render with Audio Mixing (Pure LGPL FFmpeg)**: directly render a review-ready MP4 mixing dubbing, BGM, and SFX tracks (with volume, clamped fades, loop tiling, and soft-limiter protection) plus burned-in or muxed CJK subtitles using the bundled pure LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK runtime (100% offline, zero cloud cost).
- **NLE & Cross-Platform Handoff**:
  - **Native Jianying Draft**: export an encrypted Jianying draft including multi-track audio materials, fades, and audio tracks registered with backup safety rails.
  - **Cross-Platform Delivery Package**: export **OpenTimelineIO (`.otio`)** and **FCP7XML (`.xml`)** with multi-track audio lanes, staged `音频素材/` audio media, ordered video segment folders, bilingual `.srt`/`.ass` subtitles, and a delivery manifest for DaVinci Resolve, Premiere Pro, or Final Cut Pro.

## Next Steps

- Connect your favorite AI coding/writing assistant: [External AI Collaboration (11 Clients)](../ide-integrations/external-ai-collaboration.md)
- Learn the 0–7 step pipeline in detail: [Workflow Overview](../workflow/overview.md)
- Review the verification & iteration loop: [Verify, Review & Iterate](../quickstart/verify-and-iterate.md)
