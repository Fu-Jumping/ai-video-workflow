# ai-video-workflow

`ai-video-workflow` is an open-source product repo for AI video creation workflows.

Simplified Chinese: [README.zh-CN.md](README.zh-CN.md)

It combines:

- an official workflow pack
- a TypeScript CLI
- a bilingual VitePress documentation site
- IDE integrations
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

- New projects default to Seedance 2.0 all-purpose reference mode.
- Steps 3-5 use recursive `镜头组-001/` directories. One shot is one video-generation task with a 15-second default and up to four internal storyboard segments.
- Step 4 keyframes are not limited to first or last frames and use names such as `镜头-001-关键帧-01.md`.
- Formal Step 5 prompts use the five-section contract and explicitly state `无配乐、无字幕`.

## Cross-Agent Workspace

`sync --ide codex|cursor|claude-code|trae` initializes a shared agent workspace in each project:

- `AGENTS.md` is the cross-agent root entry.
- `文档/智能体工作区/` records shared boundaries, handoffs, platform matrix, and security rules.
- Platform runtime mirrors remain adapter surfaces, not project truth.
- Cherry Studio is documented as a working-directory adapter; it does not receive generated memory or persona files.
- If a project already has a custom `AGENTS.md`, `sync` preserves it; merge the ai-video-workflow block from `文档/智能体工作区/入口协调.md` or `doctor` output.

See `docs/en/contributors/cross-agent-workspace.md` and `docs/en/ide-integrations/cherry-studio.md`.

## v0.2 Verification

```powershell
pnpm verify:v0.2
```

This command builds the CLI and docs site, runs tests (the test suite bootstraps the official example's IDE runtime mirror, so a clean clone can run it directly), and verifies the official example project.

Supported image/video generation models: `openai`, `gpt-image-2`, `veo`, `runway`, `luma`, `minimax`, `seedance`, `midjourney` (the list keeps the historical `SUPPORTED_PLATFORMS` naming; the model is the primary selection target and the channel — e.g. LibTV — is only the connection method; `gpt-image-2` runs through LibTV `lib-image-2`; `midjourney` is config registration only; image generation still happens on the Midjourney platform itself).

## Obsidian Vault Projection

```powershell
pnpm build
pnpm example:obsidian:in-project
```

The recommended production layout keeps the AI agent working directory at the project root and opens only the generated Obsidian view layer as the vault:

```text
project/_views/obsidian/
```

Do not open the project root itself as the Obsidian vault for this workflow. `project/_views/obsidian/` contains generated viewing surfaces: `流程/`, `镜头/`, `数据表/`, `画布/`, `00_项目首页.md`, and `投影清单.json`. `笔记/` is user-authored and preserved by incremental export, but it is not the Step source of truth. In research mode, files under `00_前期研究/` through `06_执行计划/` are the creative source. In script mode for projects that already have a complete script, the source still starts at `01_概念策划/`.

This command exports the official example into the in-project Obsidian view layer and verifies the Chinese dashboards, Bases, Canvas files, projection manifest hashes, and source paths. External vault mode remains supported with `export-obsidian --project <path> --out <vault-path>` and `verify-obsidian --project <path> --vault <vault-path>`.

`export-obsidian` uses safe incremental export by default: repeated exports to the same vault update generated projection files while preserving user-authored Obsidian notes. Use `--force` for a clean rebuild, or `--dry-run` to print create/update/skip/keep operations without writing files. `--force` deletes the output vault before rebuilding and is blocked if that vault contains `.git`.

Use `04_智能体交接.md` and the agent handoff section in each shot page to copy source-file context into an agent conversation. The agent should edit source Step files, not generated Obsidian projection files.

By default the exporter does not write `.obsidian/`. Use `--include-obsidian-ui` only when you want optional suggested Bookmarks and Workspace for the open-vault path: `00_项目首页.md`, `04_智能体交接.md`, `02_镜头索引.md`, `画布/审阅地图.canvas`, and `画布/镜头流水线.canvas`. Existing user `.obsidian` files are not overwritten; suggested copies are written under `.obsidian/ai-video-workflow-suggested/`.

For release QA of the optional opening experience, run `pnpm example:obsidian:ui` after `pnpm build`. This exports the official sample with `--include-obsidian-ui` and verifies the generated vault without launching Obsidian automatically.

See `docs/en/contributors/release-notes-v0.3.md` for the v0.3 Obsidian release notes.

## MCP Read-Only Context

```powershell
pnpm build
pnpm example:mcp-context
```

`mcp-context` prints deterministic JSON for the official example: workflow steps, shot source paths, edit boundaries, and verification commands. It is read-only and does not write project files.

For a local MCP client, use the CLI command `ai-video-workflow mcp-server --project <project-path>` after building the CLI. The server is scoped to one project, runs over stdio, and exposes read-only resources, prompts, and tools. Do not use `mcp-server` in scripts that must exit; use `mcp-context` for smoke tests.

See `docs/en/contributors/mcp-adapter.md` for the MCP adapter boundary.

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
node apps/cli/dist/index.js media ingest --project <project-path> --target "镜头-001/关键帧-01" --file <downloaded.png> --dry-run
node apps/cli/dist/index.js media prune --project <project-path> --dry-run
node apps/cli/dist/index.js media prune --project <project-path> --yes
```

`media ingest` archives manually downloaded files into the matching `_媒体/` using the current short title and the next round/candidate number, then writes the media record and batch record. The source is "imported", review stays unreviewed, and selection stays false. `media prune` only deletes rejected, unselected local files after a dry-run preview and explicit confirmation; the download status becomes "pruned (no local copy)" while metadata and remote addresses remain. Generated Step 4/5 execution files show a read-only `## 媒体预览` section, and the Obsidian media overview has priority sections for newly landed unreviewed candidates and files changed since review.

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

- `apps/cli` contains the CLI implementation.
- `packs/official-ai-video` contains the flagship workflow pack.
- `docs` contains the bilingual docs site.
- `scaffolds` contains workflow pack starter structures.
- `examples` contains public, non-proprietary examples.
