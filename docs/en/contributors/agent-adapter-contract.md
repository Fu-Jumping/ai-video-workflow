# Agent Adapter Contract

The agent adapter contract defines how each IDE, agent runtime, vault projection, or future automation layer consumes `ai-video-workflow` without creating a second workflow source.

## Why This Exists

`ai-video-workflow` is centered on one verifiable workflow: the `official-ai-video` pack and the enabled project Step Markdown files. Research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7. Agent platforms can make that workflow easier to read, sync, or execute, but they must not reinterpret the workflow independently.

This contract gives every adapter the same checklist:

- what it reads
- what it writes
- which direction data flows
- where handoff prompts live
- how users verify it
- what it must never write
- how it behaves when files already exist or are modified

## Required Fields

Every adapter description should define these fields:

- `adapterId`: stable lowercase id such as `codex`, `cursor`, `claude-code`, `trae`, `obsidian`, or `mcp`.
- `displayName`: reader-facing name.
- `inputs`: project, pack, and source files read by the adapter.
- `outputs`: generated files, runtime mirrors, or read-only surfaces produced by the adapter.
- `syncDirection`: one of `runtime-mirror`, `one-way-project-to-adapter`, or `read-only-context`.
- `sourceOfTruth`: must be `project-step-files`.
- `handoffSurfaces`: pages, prompts, rules, resources, or generated notes that tell an agent what to inspect or edit.
- `verificationCommands`: commands that prove the adapter is healthy.
- `forbiddenWrites`: paths or file classes the adapter must not edit.
- `failureBehavior`: how the adapter handles conflicts, missing files, stale generated files, and user-owned state.

Optional fields for cross-agent workspaces:

- `sharedEntryPoints`: shared project files every agent should read, such as `AGENTS.md` and `文档/智能体工作区/`.
- `generatedSurfaces`: adapter-owned outputs that may be regenerated.
- `userOwnedSurfaces`: files owned by the user or host platform.
- `privateRuntimeSurfaces`: local platform state, caches, memories, or credentials outside project truth.

## Sync Direction Taxonomy

`runtime-mirror`

The adapter copies pack/runtime guidance into a platform-specific location. Codex, Cursor, Claude Code, and Trae integrations usually fit here.

`one-way-project-to-adapter`

The adapter projects project files into a richer reading or execution surface. Obsidian vault projection fits here.

`read-only-context`

The adapter exposes project files as context without writing project or runtime files by default. MCP resources and prompts should start here.

## Source-of-Truth Rules

- enabled project Step Markdown files remain the creative source.
- `packs/official-ai-video/` remains the workflow pack source.
- Generated adapter output must point back to source Step files when edits are needed.
- Execution state can inform status, but it cannot become upstream creative truth.
- Platform-specific settings must not redefine Step contracts.

## Handoff Rules

Agent handoff surfaces must tell the agent:

- which source Step files to inspect
- which source Step files may be edited
- which generated files must not be edited
- which verification commands to run afterward

For video workflow changes:

- Setting, storyboard, keyframe, and video-prompt source edits go to `02_世界设定/` entity folders and `03_分镜与镜头/` (single source of truth), followed by `content assemble` to refresh `00_设定总表.md`, `完整视频提示词预览`, and the Step 4/5 dispatch sheets
- Centralized external-AI review goes through `review push` (or MCP `review_push`) into Desktop `#/review`; when the director requests revisions, read `文档/智能体工作区/待返修批注.md`, apply fixes, and push again

## Verification Rules

Each adapter must have at least one verification path. A good adapter verification checks:

- required generated or mirrored files exist
- relative links are used
- source paths resolve
- platform-specific output does not redefine the core workflow
- user-owned config is preserved when applicable

## Forbidden Behavior

Adapters must not:

- create another Step workflow
- weaken Step 3 to Step 4 frame alignment
- weaken the Step 4 file contract
- write absolute local links into docs or generated projection files
- overwrite user-owned local platform state by default
- treat Obsidian notes, IDE runtime files, MCP resources, or LibTV execution state as creative source files

## Adapter Examples

### Codex

- Reads: official pack docs and skills.
- Writes: `.codex/ai-video-workflow/` runtime mirror and `.codex/skills/` skill entrypoints.
- Direction: `runtime-mirror`.
- Verify: `ai-video-workflow verify --project <path> --ide codex`.

### Cursor

- Reads: official pack rules and workflow docs.
- Writes: Cursor-readable runtime guidance.
- Direction: `runtime-mirror`.
- Verify: adapter-specific sync plus project verification.

### Claude Code

- Reads: official pack rules and workflow docs.
- Writes: Claude Code-readable guidance.
- Direction: `runtime-mirror`.
- Verify: adapter-specific sync plus project verification.

### Trae

- Reads: official pack rules and workflow docs.
- Writes: Trae-readable guidance.
- Direction: `runtime-mirror`.
- Verify: adapter-specific sync plus project verification.

### Open-Standard Skills & Lightweight Host Pointers (Antigravity / Windsurf / Cline / Gemini CLI / VS Code Copilot / OpenCode)

- Reads: `AGENTS.md`, `文档/智能体工作区/`, and enabled project Step files.
- Writes: `sync` automatically maintains `.agents/skills/` and 4 managed lightweight host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) alongside the 4 native mirrors without overwriting user-authored files that lack the managed marker and without expanding `SUPPORTED_IDES`.
- Direction: `runtime-mirror` (shared guidance and open-standard skill entrypoints only, never project truth).
- Verify: `ai-video-workflow verify --project <path> --ide <id>`, plus Desktop **Project Config → External AI Collaboration** for one-click MCP setup across 11 clients.

### Cherry Studio

- Reads: shared project entrypoints and Step files through the configured working directory.
- Writes: no generated runtime files in v0.6.
- Direction: `read-only-context`.
- Verify: project verification through an existing IDE target.
- Boundary: Cherry Studio persona files, global memory, `@cherry/memory`, and `MEMORY_FILE_PATH` are user-owned or host-owned surfaces, not project truth.

### Obsidian

- Reads: project Step files.
- Writes: generated vault projection files, manifest, Bases, Canvas, dashboards, and optional UI suggestions.
- Direction: `one-way-project-to-adapter`.
- Verify: `verify-obsidian`.

### MCP

- Reads: project Step files, pack metadata, review queue/annotations, media/references library, and offline Dreamina bindings (all read-only paths strictly zero-write).
- Writes: never edits Step source files; exposes 12 static read-only resources, 6 prompts, 12 read-only tools, and the sole controlled `review_push` tool (writing only `.avw/review-queue/`).
- Direction: `read-only-context` for Step source files (external edits are submitted via `review_push`).
- Verify: server contract tests and project verification.

See [MCP adapter](./mcp-adapter.md).
