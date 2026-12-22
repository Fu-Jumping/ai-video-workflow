# ai-video-workflow

`ai-video-workflow` is an open-source product repo for AI video creation workflows.

Simplified Chinese: [README.zh-CN.md](README.zh-CN.md)

It combines:

- an official workflow pack (`packs/official-ai-video`)
- a TypeScript CLI (`apps/cli`)
- an Electron + React desktop director workbench (`apps/desktop`)
- a bilingual VitePress documentation site (`docs`)
- IDE integrations (`codex`, `cursor`, `claude-code`, `trae` native mirrors, automatic open-standard `.agents/skills/` + 4 lightweight host pointers `GEMINI.md` / `.windsurfrules` / `.clinerules` / `.github/copilot-instructions.md`, working-directory support for Cherry Studio, and 11-client one-click MCP setup in Desktop)
- checks and validation rules

## Current Status

This repository is the first-stage refactor from the former internal mother package. The current default pack is `official-ai-video`.

Versioning note: the package version in `package.json` (currently 0.1.0) is tracked separately from the v0.2-v0.7 numbers used across contributor docs — those are internal feature-batch / plan-document numbers, not release versions.

## Beginner Start

If you want to start a creative project, do not write scripts inside this tool repository. Download or clone this repository, then let an agent run the CLI to create a separate creative project directory.

Start here: [Beginner start with an agent](docs/en/quickstart/beginner-agent-init.md).

## v0.2 Mainline

The current recommended focus is the mainline demo loop: non-interactive init, the official example project, verification and doctor guidance, adapter boundaries, and quickstart docs.

Future Obsidian, LibTV, MCP, and agent-platform work should attach as adapters, not as second workflow sources.

## Seedance Video Prompt Contract

- New projects default to Seedance 2.0 all-purpose reference mode (configurable to `Seedance 2.5` via `platforms.video.model`, or `dreamina` via `dreamina-canvas` for Seedance 2.5 `m2v` / `first_last_frame`).
- D64 unified layout (`content.format_version: 1`) uses per-entity folders under `02_世界设定/<角色|场景|道具|风格>/<对象名>/` (plus auto-generated `00_设定总表.md`), stores the single storyboard/prompt source of truth under `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` (with auto-assembled `完整视频提示词预览`), and generates read-only top-level dispatch sheets `04_关键帧生成/00_图片发片提示词总单.md` and `05_视频生成/00_视频发片提示词总单.md` with process media placed directly in entity/shot directories (no `_媒体/` wrapper). One shot is one video-generation task with a 15-second default (`platforms.video.max_shot_seconds` soft limit, 30-second creative hard ceiling) and up to 6 consecutively numbered internal storyboard segments.
- Step 4 keyframes are not limited to first or last frames and use names such as `镜头-001-关键帧-01.md` (written under `#### 关键帧 NN` headings inside `分镜-NN.md` with shot-wide continuous numbering).
- Formal Step 5 prompts follow the canonical five-section order (`元信息` → `可复制提示词` → `负面约束` → `平台执行设置` → `参考素材映射`, plus auto-maintained `画布执行卡` / `媒体预览`) and explicitly state `无配乐、无字幕`.

## Desktop Workbench & External AI Review Loop

- `apps/desktop` provides a local visual workbench for Steps 1–7, media review, rough-cut sequencing, delivery, centralized external-AI review (`#/review`), unified cross-client reference & document ingestion (`assets/library/references/`, `assets/library/docs/DOC-xxxx/`, or `00_前期研究/_资料库/SRC-xxxx/` synced via `.avw/references.json`), darkroom/library `"style"` category & source provenance badges, and one-click MCP setup for 11 external AI clients (5 quick chips + 6 in the "More clients" selector under `#/project-config?tab=collab`).
- After editing formal Step files (including `02_世界设定/` entity docs and `03_分镜与镜头/`), external AI agents run `content assemble` + `verify` (and may run read-only MCP self-checks such as `analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, and `get_dreamina_status`) and submit a review batch with `ai-video-workflow review push --project <path> --title "<title>" --summary "<summary>"` (optionally with `--resolves <ANN-xxx>`, or via the MCP `review_push` tool) into `.avw/review-queue/`.
- Directors inspect field-level diffs and the dual-view right pane (current disk draft / pre-change baseline) in Desktop `#/review` and either keep (whole-file or field-level partial keep advancing `.avw/review-baseline/`), revert, or request revisions (stored as structured annotations in `.avw/review-annotations.json` with a managed projection at `文档/智能体工作区/待返修批注.md`, readable via `review annotations` or MCP `list_open_annotations` / `ai-video-workflow://review/annotations` and resolved via `--resolves`).

### Windows Desktop Download & Quick Start (v0.1.0)

- Download from [GitHub Releases](https://github.com/Fu-Jumping/ai-video-workflow/releases): grab `AVW-Desktop-0.1.0-x64-Setup.exe` and `SHA256SUMS.txt` (exact matching `ffmpeg-7.1.1.tar.xz` source tarball and license notices are attached per LGPL v2.1 Section 6).
- Zero-elevation installer: installs per-user (`perMachine: false`) with three-layer isolation — upgrading or uninstalling preserves user settings, encrypted local keys, and creator project directories.
- Built-in local MP4 export: ships with a slim pure-LGPL FFmpeg 7.1.1 build and `NotoSansCJKsc-Regular.otf` for out-of-the-box rough-cut MP4 export with Chinese subtitle burn-in.
- Agile direct-to-video: supports skipping reference keyframes to go straight from settings/storyboards to video generation, with per-shot toggling at any time.
- First-launch note: this release is currently unsigned; after verifying the download against `SHA256SUMS.txt`, choose **More info → Run anyway** if Windows SmartScreen prompts.

## Cross-Agent Workspace

`sync --ide codex|cursor|claude-code|trae` initializes a shared agent workspace in each project:

- `AGENTS.md` is the cross-agent root entry.
- `文档/智能体工作区/` holds the canonical 2-file shared docs (`入口说明.md` and `边界与交接.md`, plus `待返修批注.md` when Desktop requests revisions; legacy 6-file projects remain supported).
- Open-standard skills mirror `.agents/skills/` and 4 lightweight managed host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) are automatically synced alongside native mirrors (user-customized files without the managed marker are never overwritten); none of them replace project truth.
- Platform runtime mirrors remain adapter surfaces, not project truth.
- Cherry Studio is documented as a working-directory adapter; it does not receive generated memory or persona files.
- If a project already has a custom `AGENTS.md`, `sync` preserves it; merge the ai-video-workflow block from `文档/智能体工作区/边界与交接.md` or `doctor` output.

See [Cross-Agent Workspace](docs/en/contributors/cross-agent-workspace.md) and [Cherry Studio](docs/en/ide-integrations/cherry-studio.md).

## v0.2 Verification

```powershell
pnpm verify:v0.2
```

This command builds the CLI and docs site, runs tests (the test suite bootstraps the official example's IDE runtime mirror, so a clean clone can run it directly), and verifies the official example project.

Supported image/video generation models & channels (`SUPPORTED_PLATFORMS`, historical naming): `openai`, `gpt-image-2`, `dreamina`, `veo`, `runway`, `luma`, `minimax`, `seedance`, `midjourney`, `libtv`, `nanobanana`, `gpt-image`, `none`. The generation model is the primary selection target and the channel (such as LibTV or Dreamina `dreamina-canvas`) is only the connection method; `gpt-image-2` runs through LibTV `lib-image-2`, `dreamina` connects via `dreamina-canvas` (with mandatory read-only quote confirmation + `media ingest`), and `midjourney` is config registration only (image generation still happens on Midjourney).

## Obsidian Vault Projection

```powershell
pnpm build
pnpm example:obsidian:in-project
```

The recommended production layout keeps the AI agent working directory at the project root and opens only the generated Obsidian view layer as the vault:

```text
project/_views/obsidian/
```

Do not open the project root itself as the Obsidian vault for this workflow. `project/_views/obsidian/` contains generated viewing surfaces: `00_开始审阅/`, `01_阶段审核/`, `02_按镜头联查/`, `03_审阅工具/`, `05_素材审阅/`, and `投影清单.json`. `04_个人笔记/` is user-authored and preserved by incremental export, but it is not the Step source of truth. In research mode, files under `00_前期研究/` through `07_发布物料/` (with `03_分镜与镜头/` as the canonical Step 3–5 source tree) are the creative source. In script mode for projects that already have a complete script, the source starts at `01_概念策划/`.

This command exports the official example into the in-project Obsidian view layer and verifies the Chinese dashboards, Bases, Canvas files, projection manifest hashes, and source paths. External vault mode remains supported with `export-obsidian --project <path> --out <vault-path>` and `verify-obsidian --project <path> --vault <vault-path>`.

`export-obsidian` uses safe incremental export by default: repeated exports to the same vault update generated projection files while preserving user-authored Obsidian notes. Use `--force` for a clean rebuild, or `--dry-run` to print create/update/skip/keep operations without writing files. `--force` deletes the output vault before rebuilding and is blocked if that vault contains `.git`.

Use `03_审阅工具/01_智能体交接.md` and the agent handoff section in each shot page (`02_按镜头联查/单镜头/<shotId>.md`) to copy source-file context into an agent conversation. The agent should edit source Step files (including `02_世界设定/` entity folders and `03_分镜与镜头/`), not generated Obsidian projection files.

By default the exporter does not write `.obsidian/`. Use `--include-obsidian-ui` only when you want optional suggested Bookmarks and Workspace for the open-vault path: `00_开始审阅/00_项目首页.md`, `01_阶段审核/00_阶段总览.md`, `02_按镜头联查/`, `03_审阅工具/01_智能体交接.md`, and the global canvases under `03_审阅工具/全局画布/`. Existing user `.obsidian` files are not overwritten; suggested copies are written under `.obsidian/ai-video-workflow-suggested/`.

For release QA of the optional opening experience, run `pnpm example:obsidian:ui` after `pnpm build`. This exports the official sample with `--include-obsidian-ui` and verifies the generated vault without launching Obsidian automatically.

See [Obsidian Vault Projection](docs/en/contributors/obsidian-vault-projection.md) and [v0.3 Obsidian Release Notes](docs/en/contributors/release-notes-v0.3.md).

## MCP Context & Controlled Review Push

```powershell
pnpm build
pnpm example:mcp-context
```

`mcp-context` prints deterministic JSON for the official example: workflow steps, shot source paths, edit boundaries, and verification commands. It is read-only and does not write project files.

For a local MCP client, use Desktop **Project Config → External AI Collaboration** (`#/project-config?tab=collab`, supporting 11 clients in Bundled Zero-Install or Global CLI mode) or run `ai-video-workflow mcp-server --project <project-path>` after building the CLI. The server is scoped to one project, runs over stdio, exposes 12 read-only static resources (including `ai-video-workflow://review/annotations`, `ai-video-workflow://review/queue`, `ai-video-workflow://media/status`, and `ai-video-workflow://dreamina/status`), 6 prompts, and 13 tools — 12 read-only query/diagnostics tools (`get_project_summary`, `get_libtv_status`, `list_shots`, `get_shot_context`, `list_open_annotations`, `run_project_verify`, `analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, `get_dreamina_status`) plus the sole controlled write tool `review_push` (`readOnly: false`, with optional `resolves` to close addressed annotations without modifying Step source files). Do not use `mcp-server` in scripts that must exit; use `mcp-context` for smoke tests.

See [MCP Adapter](docs/en/contributors/mcp-adapter.md) for the MCP adapter boundary.

## LibTV Asset Execution

```powershell
pnpm build
node apps/cli/dist/index.js libtv plan --project <project-path>
node apps/cli/dist/index.js libtv apply --project <project-path> --only anchors --dry-run
node apps/cli/dist/index.js libtv verify-order --project <project-path>
node apps/cli/dist/index.js libtv review group-001/shot-001/keyframe-01 --decision refine --feedback "issues" --project <project-path>
node apps/cli/dist/index.js libtv refine group-001/shot-001/keyframe-01 --instruction "fix instruction" --allow-generation --project <project-path>
```

The LibTV asset execution adapter only handles asset upload, reference, generation and result download. It does not design story or shots and does not implement `script storyboard`. It maps Step 2 anchors, Step 4 keyframes and Step 5 videos to LibTV canvas nodes and reference order, and `verify-order` checks the Step 5 upload-order contract. Asset upload currently falls back to the locally installed official `libtv` CLI rather than a pure HTTP upload path.

Image execution supports review and two-stage refine: `libtv review` records direct/refine/regenerate decisions, `libtv refine` creates refine nodes with GPT Image 2 (`lib-image-2`) — refining triggers real generation and requires an explicit `--allow-generation` flag — and `libtv approve` merges the refined image into the main chain via `finalNodeId`.

See [LibTV Asset Adapter](docs/en/contributors/libtv-asset-adapter.md) for the full boundary.

## Media Ingest and Prune

```text
node apps/cli/dist/index.js ref ingest <file-or-dir> --project <project-path> --platform <name> --note "<note>"
node apps/cli/dist/index.js ref list --project <project-path>
node apps/cli/dist/index.js media ingest --project <project-path> --target "镜头-001/关键帧-01" --file <downloaded.png> --platform <name> --model <model> --dry-run
node apps/cli/dist/index.js media import-batch <dir> --project <project-path> --category auto --skip-duplicates --dry-run
node apps/cli/dist/index.js dreamina status --project <project-path>
node apps/cli/dist/index.js media prune --project <project-path> --dry-run
node apps/cli/dist/index.js media prune --project <project-path> --yes
```

`ref ingest` / `ref list` unify external reference archiving across CLI and Desktop via `.avw/references.json` with SHA-256 deduplication: images/videos go into `assets/library/references/`, while reference documents automatically route to `00_前期研究/_资料库/SRC-xxxx/` when Step 0 is enabled or `assets/library/docs/DOC-xxxx/` when Step 0 is disabled. `media ingest` archives manually downloaded files directly into the matching entity or 3-level shot directory (`02_世界设定/<类别>/<主对象名>/`, `04_关键帧生成/<场>/<镜头组>/<镜头>/`, or `05_视频生成/<场>/<镜头组>/<镜头>/`, no `_媒体/` wrapper; or into the shared reference library with `--target reference`), supports source provenance flags (`--platform`, `--model`, `--prompt`, `--note`, `--source-url`), and writes the media record and batch record with source "imported", review unreviewed, and selection false. `media import-batch` also supports `--category style`, provenance flags, and `--skip-duplicates`. For Dreamina cross-client sharing, `dreamina status|bind|unbind|lookup-upload|record-upload` read/write `.avw/dreamina-bindings.json` strictly offline with zero credit consumption and zero credential storage. `media prune` only deletes rejected, unselected local files after a dry-run preview and explicit confirmation; the download status becomes "pruned (no local copy)" while metadata and remote addresses remain. Generated Step 4/5 dispatch sheets show read-only media previews, and the Obsidian media overview has priority sections for newly landed unreviewed candidates and files changed since review.

## Rough-Cut Delivery

```text
node apps/cli/dist/index.js roughcut plan --project <project-path>
node apps/cli/dist/index.js roughcut pack --project <project-path> --out <pack-directory>
node apps/cli/dist/index.js roughcut draft --project <project-path> --name <draft-name>
```

`roughcut` turns the selected media into an editable rough cut without rewriting creation content (roadmap batch D):

- `roughcut plan` creates or refreshes `06_执行计划/00_粗剪顺序表.md` from the content tree and media records; the cut-order column may be edited by hand, and `--check` only validates.
- `roughcut pack` exports a read-only media pack: per-cut-order segment folders plus a top-level manifest (source shot/storyboard, file version, dialogue/subtitle flags, missing items, check status per item). It copies originals and never overwrites or moves project files.
- `roughcut draft` generates a native JianYing 11.6 draft with fresh ids, encrypted offline by the bundled `jycrypto` tool (see `apps/cli/vendor/README.md`) which calls JianYing's own `videoeditor.dll`. Safety rails: it refuses to run while JianYing is open (tray process included), verifies the `videoeditor.dll` fingerprint (currently 11.6.0.14552) and errors out on mismatch instead of degrading, never overwrites an existing draft directory, and backs up the draft index before registering. Generated drafts always require a manual check in JianYing.

Rough-cut outputs are treated as undecided material: the publishing step (Step 7) neither reads nor checks them.

## Impact Analysis

```powershell
node apps/cli/dist/index.js impact "Jing Ke" --project <project-path>
node apps/cli/dist/index.js impact "farewell in the rain" --project <project-path>
```

`impact` searches Markdown files in Steps 0-7, lists direct keyword matches, and flags same-shot downstream Step 4/5 files for review. It is a text and structure aid, not a full semantic impact analysis; semantic criteria still require manual review using the project’s impact analysis guidance.


## Step 0 Research

New real-world or prototype-based projects start with `00_前期研究/` by default. Step 0 organizes reports, interviews, historical records, video observations, comment samples, and visual evidence into traceable `SRC-xxxx` sources for Step 1.

If you already have a complete script, initialize with:

```powershell
ai-video-workflow init --name <project-name> --start-from script
```

Research archive commands:

```powershell
ai-video-workflow research ingest --project <path> --source <url-or-file> --platform auto --with-comments
ai-video-workflow research inbox --project <path>
```

The project tracks `metadata.json`, `source-card.md`, and anonymized `comment-sample.md` by default. Raw captures, media, full comment dumps, browser profiles, and cookies are ignored by `.gitignore`.

## Quick Start

1. For a beginner-friendly path, use [Beginner start with an agent](docs/en/quickstart/beginner-agent-init.md).
2. For manual setup, install dependencies with `pnpm install`.
3. Build the CLI and docs with `pnpm build`.
4. Run `node apps/cli/dist/index.js init` or the scripted CLI form from [Quickstart](docs/en/quickstart/index.md). `init` creates the project as a subdirectory of your **current working directory** — `cd` into the parent directory where you want the project first, otherwise it will be created wherever you currently are (for example, the repository root).
5. To make the `ai-video-workflow` command form (used across docs and `init` output) globally available, run `npm install -g apps/cli` after building; then `ai-video-workflow <command>` is equivalent to `node apps/cli/dist/index.js <command>`.

## Product Shape

- `apps/cli` contains the CLI implementation (`init`, `sync`, `verify`, `doctor`, `impact`, `deviation`, `research`, `ref`, `content`, `media`, `dreamina`, `review`, `roughcut`, `obsidian`, `mcp`, `libtv`).
- `apps/desktop` contains the Electron + React desktop director workbench.
- `packs/official-ai-video` contains the flagship workflow pack.
- `docs` contains the bilingual VitePress docs site.
- `scaffolds` contains workflow pack starter structures.
- `schemas` contains structured configuration and contract schemas.
- `examples` contains public, non-proprietary examples.
