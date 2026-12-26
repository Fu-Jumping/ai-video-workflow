# Adapter Boundaries

`cranefilm` is not centered on one platform or vendor. It is centered on a verifiable, file-first AI video creation workflow.

## Mother Source

The default mother source is `packs/official-ai-video/`.

It defines:

- the enabled Step workflow (research mode: Steps 0–7; script mode: Steps 1–7)
- templates
- dual-layer skills (`skills-longform/` and `skills/<skill>/SKILL.md`)
- quality gates
- the default enhanced flow and agile profile rules
- file contracts

Platform adapters must never redefine these rules.

## What an Adapter Does

An adapter maps the same workflow into a platform-specific readable, reviewable, or executable location:

- **Native IDE mirrors & open-standard skills**: Codex, Cursor, Claude Code, and Trae place rules and skills into native runtime locations; `sync` also maintains the open-standard `.agents/skills/` mirror (9 skills) and 4 managed-marker lightweight host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) for Antigravity, Windsurf, Cline, Gemini CLI, VS Code (Copilot), OpenCode, and similar clients.
- **Cherry Studio**: uses the project working directory, `AGENTS.md`, and `.agents/skills/` without generating or overwriting host memory/persona files (`SOUL.md`, `USER.md`, `memory/`).
- **Obsidian**: projects Step files into a one-way, read-only vault view (`_views/obsidian/`) for browsing, cross-shot inspection, and personal notes (`04_个人笔记/`).
- **MCP**: exposes the project as **12 static read-only resources** (+ 3 dynamic templates), **6 prompts**, and **13 tools** (12 read-only diagnostics/query tools plus the sole controlled `review_push` tool writing to `.cranefilm/review-queue/`), with one-click setup for **11 clients** inside CraneFilm (see [MCP Adapter](./mcp-adapter.md) and [External AI Collaboration](../ide-integrations/external-ai-collaboration.md)).
- **LibTV & Dreamina**: LibTV projects Step 2/4/5/6 assets into canvases with explicit credit-spend confirmation; Dreamina shares local canvas bindings and SHA-256 reference fingerprints via `.cranefilm/dreamina-bindings.json` offline with zero secrets.

## What an Adapter Must Not Do

- Create a second Step workflow or competing creative database.
- Promote platform-specific fields into universal pack rules.
- Bypass Step 3 and Step 4 frame alignment or weaken the fixed Step 4/5 prompt contracts.
- Hand-edit the three read-only auto-generated dispatch sheets (`02_世界设定/00_设定总表.md`, `04_关键帧生成/00_图片发片提示词总单.md`, `05_视频生成/00_视频发片提示词总单.md`) or tamper with `.cranefilm/shot-overrides.json`.
- Use absolute paths, drive-letter paths, `file://`, or IDE-specific URI links in project documentation.
- Treat execution state (`.libtv/`, `.cranefilm/`) as upstream creative truth.
- Copy host-level memory, persona files, platform caches, or credentials into shared project truth.

## Landed Adapter Stack & New-Adapter Onboarding Checklist

All core adapters planned in the early roadmap — **Obsidian vault projection**, **native IDE runtime mirrors + open-standard `.agents/skills/`**, **MCP server (13 tools / 12 static resources / 6 prompts)**, **cross-agent workspace consistency**, **11-client Desktop collaboration**, **offline Dreamina binding sync**, and **LibTV asset execution** — are implemented and verified in the mainline.

Before introducing **any new adapter** or expanding an existing one, it must explicitly specify:

1. Inputs and outputs (strictly project-relative paths).
2. `syncDirection` — agent adapters conforming to `schemas/agent-adapter-contract.schema.json` must declare one of the three schema enum values (`runtime-mirror`, `one-way-project-to-adapter`, or `read-only-context`); execution-layer adapters (such as the LibTV asset adapter below) follow the dedicated LibTV Asset Adapter boundary rather than `*.contract.json`.
3. Failure and rollback behavior (zero silent overwrites of user files).
4. Automated verification commands and zero-credit tests.
5. Full compliance with the [Agent Adapter Contract](./agent-adapter-contract.md).

## LibTV Asset Adapter

`cranefilm libtv ...` is the optional LibTV asset execution adapter.

### Scope

- Upload Step 2 anchor images (character tri-views and scene images) to LibTV as image nodes.
- Create Step 4 keyframe image nodes with reference edges to anchor assets.
- Create Step 5 video nodes with reference edges to keyframes and anchor assets.
- Run image/video generation through the LibTV HTTP API (with explicit generation confirmation) and record execution state in `.libtv/state.json`.
- Download generated assets directly into the matching entity or symmetric 3-level shot directory (no `_媒体/` wrapper): Step 2 reference images to `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`, Step 4 keyframes to `04_关键帧生成/<场>/<镜头组>/<镜头>/`, and Step 5 videos to `05_视频生成/<场>/<镜头组>/<镜头>/` (transition frames to `05_视频生成/_衔接帧/`).
- Auto-write `素材记录/` and `素材记录/生成批次/` for every download outcome (saved, no URL, local save failed); never write human review status or selection automatically.
- Support two-stage image review and refine: `libtv review` (`direct` / `refine` / `regenerate`) → `libtv refine` (requires explicit `--allow-generation`) → `libtv approve` (`finalNodeId`, status `final_approved`).
- Manually downloaded files enter the same directories and media records via `media ingest` / `media import-batch`; rejected, unselected local files are pruned via `media prune`.

### Out of Scope & Boundary Rules

- Out of scope: story/plot/shot design, `script storyboard`, or rewriting Step source files from canvas state.
- Step files remain the sole creative source of truth; `.libtv/` is a gitignored local execution surface; `outputs/` holds only Step 6 final exports and rough-cut material packages.
- Keyframes must be manually approved (`libtv approve`) before video generation is allowed; edge order writes to `imageListOrder` / `mixedListOrder` and is verified by `libtv verify-order` (see [LibTV Asset Adapter](./libtv-asset-adapter.md)).
