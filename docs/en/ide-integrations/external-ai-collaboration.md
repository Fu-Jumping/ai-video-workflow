# External AI Collaboration (11 Clients & MCP)

`cranefilm` is designed so you can pair **CraneFilm** (visual review, picking, locking, and delivery) with whichever AI coding or writing client you already use. Every supported client shares the same local film project folder as the Single Source of Truth, reads the same open-standard skills, and submits changes through one centralized review loop.

## Supported External AI Matrix (11 Clients)

All **11 external AI clients** are supported out of the box and can be configured with one click from Desktop **Project Config → External AI Collaboration** (`#/project-config?tab=collab`):

### Primary Clients (5 Quick Chips in Desktop)

| Client | Native / Open Rule Layer | One-Click MCP Config Format | Dedicated Guide |
| --- | --- | --- | --- |
| **Cursor** | `.cursor/rules/`, `.cursor/skills/`, `.cursor/cranefilm/` + `AGENTS.md` + `.agents/skills/` | `.cursor/mcp.json` or `~/.cursor/mcp.json` (`mcpServers` JSON) | [Cursor](./cursor.md) |
| **Claude Code** | `CLAUDE.md`, `.claude/commands/`, `.claude/skills/`, `.claude/cranefilm/` + `AGENTS.md` + `.agents/skills/` | `.mcp.json` (`type: "stdio"`) + `claude mcp add` command | [Claude Code](./claude-code.md) |
| **Codex** | `.codex/skills/`, `.codex/cranefilm/` + `AGENTS.md` + `.agents/skills/` | `~/.codex/config.toml` (TOML) + `codex mcp add` command | [Codex](./codex.md) |
| **Trae** | `.trae/rules/`, `.trae/skills/`, `.trae/documents/cranefilm/`, `.trae/specs/cranefilm/` + `AGENTS.md` + `.agents/skills/` | Trae Settings → MCP (`mcpServers` JSON) | [Trae](./trae.md) |
| **Antigravity** | Open standard `AGENTS.md` + `.agents/skills/` | `~/.gemini/antigravity/mcp_config.json` (`mcpServers` JSON) | Covered on this page |

### Additional Clients (6 in Desktop "More Clients" Dropdown)

| Client | Entry & Skill Layer | One-Click MCP Config Format | Notes |
| --- | --- | --- | --- |
| **Windsurf** | Managed `.windsurfrules` pointer + `AGENTS.md` + `.agents/skills/` | `~/.codeium/windsurf/mcp_config.json` (`mcpServers` JSON) | Custom `.windsurfrules` preserved without overwrite |
| **Cline** | Managed `.clinerules` pointer + `AGENTS.md` + `.agents/skills/` | `cline_mcp_settings.json` (`mcpServers` JSON) | Custom `.clinerules` preserved without overwrite |
| **Gemini CLI** | Managed `GEMINI.md` pointer + `AGENTS.md` + `.agents/skills/` | `.gemini/settings.json` / `~/.gemini/settings.json` + `gemini mcp add` | Custom `GEMINI.md` preserved without overwrite |
| **VS Code (Copilot)** | Managed `.github/copilot-instructions.md` pointer + `AGENTS.md` + `.agents/skills/` | `.vscode/mcp.json` (`servers` + `type: "stdio"`) | Custom Copilot instructions preserved without overwrite |
| **OpenCode** | Open standard `AGENTS.md` + `.agents/skills/` | `opencode.json` (`mcp.servers` + `type: "local"`) + `opencode mcp add` | CLI snippet available in Global CLI mode |
| **Cherry Studio** | Shared `AGENTS.md` + `.agents/skills/` | Copyable STDIO form fields (`name`, `type`, `command`, `args`, `env`) | Preserves `SOUL.md`, `USER.md`, `memory/`; see [Cherry Studio](./cherry-studio.md) |

## Desktop One-Click MCP Setup (Dual Launch Modes)

Open any project in CraneFilm and navigate to **Project Config → External AI Collaboration** (`#/project-config?tab=collab`). Desktop probes both available launch mechanisms automatically with zero disk writes:

1. **Bundled Zero-Install MCP (Recommended)**: reuses the Desktop app's own Electron runtime (`ELECTRON_RUN_AS_NODE=1`) and unpacked `out/main/mcp-entry.mjs` over stdio. You do **not** need Node.js, pnpm, or a global `cranefilm` CLI installed on the machine.
2. **Global CLI MCP**: points directly to an installed `cranefilm mcp-server --project <project-path> --ide <ide>` binary (or local workspace `apps/cli/dist/index.js` during development).

Inside the same tab you can also:

- **Batch-sync multiple IDE runtimes** (`codex`, `cursor`, `claude-code`, `trae`) and switch the project's primary IDE under cross-process write locking.
- **Generate step-scoped handoff prompts** across 12 workflow scenarios (`onboarding`, `overview`, `step0`–`step7`, `darkroom`, `review`), automatically embedding project specs, open `ANN-xxx` revision tickets, `.cranefilm/shot-overrides.json` manual lock warnings, and closing verification commands.

## Open-Standard `.agents/skills/` and Managed Host Pointers

Every `init` and `sync` automatically maintains two platform-neutral discovery surfaces in your project root:

### 1. `.agents/skills/` (9 Open-Standard Workflow Skills)

Synced directly from `packs/official-ai-video/skills/`:

- `film-workflow` — global router, impact analysis, and revision guidance
- `film-researcher` — Step 0 traceable research (`SRC-xxxx`)
- `film-planner` — Step 1 decision interview, sandbox, story kernel, and script
- `film-setter` — Step 2 per-entity world settings and stable IDs
- `film-storyboarder` — Step 3 four-level storyboard tree and keyframes
- `film-image-prompter` — Step 4 image prompt authoring and model specs
- `film-video-prompter` — Step 5 Seedance / Dreamina video prompt authoring
- `film-producer` — Step 6 execution plans, asset ingest, and rough-cut delivery
- `film-publisher` — Step 7 multi-platform publishing materials

### 2. Four Managed-Marker Lightweight Host Pointers

To make additional clients automatically discover `AGENTS.md` and `.agents/skills/`, `sync` writes four short pointer files tagged on line 1 with `<!-- cranefilm:managed-host-pointer -->`:

- `GEMINI.md` (Gemini CLI)
- `.windsurfrules` (Windsurf)
- `.clinerules` (Cline)
- `.github/copilot-instructions.md` (GitHub Copilot)

**Custom-file safety guarantee:** if any of these four files already exists **without** the `<!-- cranefilm:managed-host-pointer -->` marker, `sync` never overwrites it and explicitly prints which custom host files were preserved.

## Complete MCP Surface (13 Tools, 12 Static Resources, 6 Prompts)

The project-scoped MCP server (`cranefilm mcp-server --project <project-path>`) uses zero-scan startup and fault-tolerant diagnostics — even if `project.config.yaml` is damaged, it completes the MCP handshake so an external AI can diagnose and help repair the project.

### 13 MCP Tools (12 Read-Only + 1 Controlled Review Push)

| Tool Name | Mode | What It Does |
| --- | --- | --- |
| `get_project_summary` | Read-only | Lightweight project overview (`workflow`, `shotCount`, `lockedShotCount`, `libtvSummary`, `steps`, `verificationCommands`, `editBoundaries`, `viewLayers`, `mcpCapabilities`). |
| `get_libtv_status` | Read-only | Reads `.libtv/state.json` directly with path sanitization and zero storyboard scanning. |
| `list_shots` | Read-only | Paginated shot list (`offset`, `limit` up to 200) with filters (`sceneId`, `groupId`, `query`, `hasOverrides`) and `detail: "summary" \| "full"`. |
| `get_shot_context` | Read-only | Full context for one `shotId`, including `storyboards`, `effectiveKeyframeSkipped`, and lightweight `.cranefilm/shot-overrides.json` lock flags. |
| `run_project_verify` | Read-only | Runs structural and contract verification (`step`, `strict`, `includeAdvice` for `doctor` guidance) without modifying any files. |
| `list_open_annotations` | Read-only | Reads director revision tickets (`ANN-xxx`) directly from `.cranefilm/review-annotations.json` (`includeResolved` optional). |
| `analyze_impact` | Read-only | Traces downstream affected files and shots by `keyword` or LibTV `imageNode` (mutually exclusive, zero disk writes). |
| `check_project_freshness` | Read-only | Checks upstream-to-downstream mtime freshness across Step 1/2/3 and Obsidian projection (`thresholdSeconds`, default `2`). |
| `lint_project_prompts` | Read-only | Runs Prompt Linter quality checks across Step 3/4/5 (`step: 3 \| 4 \| 5`) with per-rule counts and suggestions. |
| `get_review_queue_status` | Read-only | Reads review baseline status, pending/resolved batches (paginated), archive count, and unpushed edits (`includeChecks`, `includeDiffs`). |
| `list_media_status` | Read-only | Summarizes keyframes, videos, transitions, setting images, `.cranefilm/references.json` (`includeReferences`), and Step 2 setting coverage (`includeSettings`). |
| `get_dreamina_status` | Read-only | Offline, zero-write view of `.cranefilm/dreamina-bindings.json` canvas binding and uploaded SHA-256 reference registry. |
| `review_push` | Controlled write (`.cranefilm/review-queue/` only) | Pushes formal file diffs vs `.cranefilm/review-baseline/` with verify/lint/freshness checks into Desktop `#/review`; accepts `resolves: ["ANN-001"]` to close matching revision tickets. |

### 12 Static Read-Only Resources (+ 3 Dynamic Templates)

- `cranefilm://project/summary`
- `cranefilm://project/config`
- `cranefilm://libtv/status`
- `cranefilm://review/annotations`
- `cranefilm://review/queue`
- `cranefilm://media/status`
- `cranefilm://dreamina/status`
- `cranefilm://pack/<pack>/overview`
- `cranefilm://workflow/steps`
- `cranefilm://shots/index`
- `cranefilm://handoff/project`
- `cranefilm://verification/commands`
- Dynamic templates: `cranefilm://workflow/step/{step}`, `cranefilm://workflow/step/{step}/{directory}`, `cranefilm://shots/{shotId}`.

### 6 Built-In Workflow Prompts

`review_project`, `inspect_shot`, `revise_storyboard`, `revise_image_prompt`, `revise_video_prompt`, `verify_project`.

## Collaboration Safety Boundaries (D1 / D4 / D5)

1. **Single Source of Truth & Read-Only Auto Sheets**: External AIs edit only canonical step Markdown sources (`00_前期研究/`–`03_分镜与镜头/`, `06_执行计划/`, `07_发布物料/`). They must **never** hand-edit the three auto-generated read-only sheets (`02_世界设定/00_设定总表.md`, `04_关键帧生成/00_图片发片提示词总单.md`, `05_视频生成/00_视频发片提示词总单.md`) — refresh them via `content assemble`.
2. **Desktop Manual Lock Guard**: `.cranefilm/shot-overrides.json` belongs exclusively to Desktop manual overrides/locks. External AIs must never edit or delete it; when `review push` detects a locked-override conflict, the director resolves it in `#/review`.
3. **Zero Silent Writes, Zero Path/Secret Leakage**: All 12 read-only MCP tools perform zero disk writes (never creating `.cranefilm/` or `.bak` files even on corrupt JSON), sanitize machine-local paths to project-relative paths, and strip query strings / credentials from external URLs.
4. **Zero Unapproved Credit Spend**: Neither MCP nor standard CLI commands spend image/video generation credits without explicit human confirmation.
5. **No Local Drive Paths in Formal Docs**: Any external image, clip, or document adopted by the project must be copied into the project via `ref ingest` or `media ingest` — never reference personal drive paths in Markdown.

## Cross-Client Asset Ingest & Offline Dreamina Sharing Cheatsheet

### Reference & Media Ingest with Provenance Tracking

```powershell
# Copy external reference images, videos, or documents into the project (.cranefilm/references.json)
cranefilm ref ingest <local-file-or-dir> --project <project-path> `
  --title "Rainy neon alley mood" --platform "Midjourney" --model "v8.2" `
  --prompt "wet cobblestone alley at dusk" --note "color palette reference" --tags "lighting,alley"

# List archived project references (all | image | video | document)
cranefilm ref list --project <project-path> --kind all

# Ingest generated keyframes, videos, setting anchors, or reference files with provenance
cranefilm media ingest --project <project-path> `
  --target "镜头-001/关键帧-01" --file "<local-image>" `
  --platform "Midjourney" --model "v8.2" --note "candidate v1"

# Batch import a local folder (auto detects characters/scenes/props/style/transitions/keyframes/videos)
cranefilm media import-batch "<local-folder>" --project <project-path> `
  --category auto --skip-duplicates --platform "Dreamina" --model "Seedream"
```

### Offline Dreamina Canvas Binding Sharing (Zero Credits, Zero Network)

Both CraneFilm and external AI clients share `.cranefilm/dreamina-bindings.json` so uploaded reference SHA-256 fingerprints are never duplicated across tools:

```powershell
# Read current canvas binding and uploaded reference fingerprint count (zero disk writes)
cranefilm dreamina status --project <project-path>

# Bind a Dreamina canvas locally (pure local write, no network call)
cranefilm dreamina bind --project <project-path> --canvas-id "<canvas-id>" --title "<canvas-title>"

# Look up whether a local file or SHA-256 hash was already uploaded to the canvas
cranefilm dreamina lookup-upload --project <project-path> --file "<local-file>"

# Record an uploaded reference mapping locally
cranefilm dreamina record-upload --project <project-path> `
  --file "<local-file>" --canvas-id "<canvas-id>" --resource-id "<resource-id>" --media-type image

# Unbind canvas and clear reference mapping locally
cranefilm dreamina unbind --project <project-path>
```

## Standard External AI Editing & Review Loop

```powershell
# 1. Check any open director revision tickets before editing
cranefilm review annotations --project <project-path>

# 2. (Legacy projects without .cranefilm/review-baseline/ only) Initialize baseline BEFORE editing
cranefilm review baseline-init --project <project-path>

# 3. After editing canonical Markdown sources, assemble read-only sheets and verify
cranefilm content assemble --project <project-path>
cranefilm verify --project <project-path> --ide <ide>

# 4. Push review batch to Desktop #/review (auto-resolving handled ANN-xxx tickets)
cranefilm review push --project <project-path> `
  --title "Revise Scene 01 pacing" `
  --summary "Updated shot-002 dialogue and synced prompts" `
  --resolves ANN-001
```

## Related Guides

- [CraneFilm Workbench Guide](../desktop/index.md)
- [MCP Adapter Contract & Troubleshooting](../contributors/mcp-adapter.md)
- [Cross-Agent Workspace Boundaries](../contributors/cross-agent-workspace.md)
- [Verify, Review & Iterate](../quickstart/verify-and-iterate.md)
