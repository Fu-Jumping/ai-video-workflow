# Adapter Boundaries

`ai-video-workflow` is not centered on one platform. It is centered on a verifiable AI video creation workflow.

## Mother Source

The default mother source is `packs/official-ai-video/`.

It defines:

- the enabled Step workflow; research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7
- templates
- skills
- quality gates
- the default enhanced flow
- file contracts

Platform adapters must not redefine these rules.

## What an Adapter Does

An adapter maps the same workflow into a platform-specific readable or executable location.

Examples:

- Codex, Cursor, Claude Code, and Trae place rules and skills into native runtime locations; `sync` also automatically maintains the open-standard `.agents/skills/` mirror and 4 lightweight host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) for Antigravity, Windsurf, Cline, Gemini CLI, VS Code (Copilot), OpenCode, and similar clients.
- Cherry Studio uses the project working directory and shared docs as context without generating host memory or persona files in v0.6.
- Obsidian projects the files into a vault view for creation, review, and navigation.
- LibTV projects Step 4, Step 5, and Step 6 execution information into canvases, nodes, groups, or batch execution flows.
- MCP exposes the project as 12 static read-only resources, 6 prompts, and 13 tools (12 read-only query/diagnostics tools plus the sole controlled `review_push` tool for centralized Desktop review), with one-click setup for 11 clients in Desktop; see [MCP adapter](./mcp-adapter.md) for boundaries.

## What an Adapter Must Not Do

- Create a second Step workflow.
- Promote platform-specific fields into universal pack rules.
- Bypass Step 3 and Step 4 frame alignment.
- Weaken the fixed Step 4 file contract.
- Use absolute paths, drive-letter paths, `file://`, or IDE-specific URI links for documentation.
- Treat execution state as upstream creative truth.
- Copy host-level memory, persona files, platform caches, or credentials into shared project truth.

## Suggested Integration Order

v0.2 should first complete the mainline demo loop.

Suggested later order:

1. Obsidian vault projection.
2. LibTV execution projection.
3. MCP server.
4. Cross-agent workspace consistency.
5. More AI IDE and agent platform adapters.

Before an adapter enters the mainline, it must define inputs, outputs, sync direction, rollback behavior, and verification commands.

Use the [Agent adapter contract](./agent-adapter-contract.md) as the required checklist before adding or expanding platform-specific integrations.

## LibTV Asset Adapter

`ai-video-workflow libtv ...` is the LibTV asset execution adapter.

Scope:

- Upload Step 2 anchor images (character tri-views and scene images) to LibTV as image nodes.
- Create Step 4 keyframe image nodes with reference edges to anchor assets.
- Create Step 5 video nodes with reference edges to keyframes and anchor assets.
- Run image/video generation through LibTV HTTP API and record results in `.libtv/state.json`.
- Download generated assets directly into the matching entity or 3-level shot directory (no `_媒体/` wrapper): Step 2 reference images to `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`, Step 4 keyframes to `04_关键帧生成/<场>/<镜头组>/<镜头>/`, and Step 5 videos to `05_视频生成/<场>/<镜头组>/<镜头>/` (transition frames to `05_视频生成/_衔接帧/`).
- Auto-write `素材记录/` and `素材记录/生成批次/` for every download outcome (saved, no URL, local save failed); never write review status or selection on behalf of a human.
- Support image review and two-stage refine: `libtv review` (direct/refine/regenerate) → `libtv refine` (GPT Image 2 / `lib-image-2` refine nodes) → `libtv approve` (the refined image joins the main chain via `finalNodeId`, status `final_approved`).
- Manually downloaded files are imported into the same entity/3-level shot directories and media records with `media ingest`; disposable large files are cleaned by `media prune` after preview and confirmation, with download status "pruned (no local copy)", while review and selection stay human-only. Shot-group renames never move landed files: candidates keep a frozen directory and lookup falls back by group-number prefix.

Out of scope:

- Story/plot/shooting design.
- `script storyboard` or any canvas-side script/storyboard logic.
- Editing Step source files from canvas state.

Boundary rules:

- Step files remain the only creative source of truth.
- `.libtv/` is a gitignored local execution surface; image/video files under `02_世界设定/`, `04_关键帧生成/`, and `05_视频生成/` are ignored by the `.gitignore` template (`**/_媒体/` is kept only for legacy protection) and are never deleted or overwritten by `content assemble`; `outputs/` holds only the Step 6 final export and roughcut material package.
- Keyframes must be manually approved (`libtv approve`) before video generation is allowed; when refine rounds exist, the main chain uses the latest refined image.
- `libtv refine` triggers real generation; the CLI requires an explicit `--allow-generation` flag and refuses to run without it.
- Edge order is written to `imageListOrder` / `mixedListOrder` in `--left` order, and `libtv verify-order` checks the Step 5 upload-order contract; `&#123;&#123;Node "name"&#125;&#125;` placeholders are rewritten to `&#123;&#123;Image n&#125;&#125;` / `&#123;&#123;Mixed n&#125;&#125;` by reference order (see the [LibTV asset adapter](./libtv-asset-adapter.md)).
