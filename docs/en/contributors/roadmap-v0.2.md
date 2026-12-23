# Historical Milestones Archive (v0.2 → Current)

> **Archive Notice:** This page preserves the public milestone evolution from the initial v0.2 mainline demo loop through the current Desktop + 11-Client External AI Workbench architecture. **Every early milestone previously marked as future work (Obsidian projection, IDE adapters, MCP server, cross-agent workspace, LibTV asset adapter, and AVW Desktop) has now landed.** For the current architecture, see [Workflow System Map](./workflow-system-map.md) and [AVW Desktop Guide](../desktop/index.md).

## Milestone Status Overview

| Milestone | Scope | Current Status |
| --- | --- | --- |
| **v0.2 — Mainline Demo Loop** | Non-interactive `init`, official example project, `verify`, `doctor`, adapter boundaries, bilingual quickstart | **Landed** |
| **v0.3 — Obsidian Vault Projection** | One-way incremental export, dashboards, Bases & Canvas maps, single-shot review pages, agent handoff notes, `--in-project-view`, `clean-view` / `rebuild-view` | **Landed** ([v0.3 Release Notes](./release-notes-v0.3.md)) |
| **v0.4 — Agent Adapter Contract & IDE Hardening** | Platform-neutral adapter contract plus runtime mirror sync & verification for Codex, Cursor, Claude Code, and Trae | **Landed** ([Agent Adapter Contract](./agent-adapter-contract.md)) |
| **v0.5 — MCP Server & Read-Only Diagnostics** | Project-scoped stdio MCP server: 12 static read-only resources (+ 3 dynamic templates), 6 prompts, 12 read-only diagnostic/query tools (`analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, `get_dreamina_status`, etc.) + 1 controlled `review_push` tool, zero-scan fault-tolerant startup | **Landed** ([MCP Adapter](./mcp-adapter.md)) |
| **v0.6 — Cross-Agent Workspace & 11-Client Ecosystem** | Shared `AGENTS.md` + `文档/智能体工作区/`, open-standard `.agents/skills/` (9 skills), 4 managed-marker lightweight host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`), Cherry Studio host-surface preservation, and 11-client one-click MCP setup in Desktop | **Landed** ([External AI Collaboration](../ide-integrations/external-ai-collaboration.md)) |
| **LibTV & Dreamina Bridges** | One-way `ai-video-workflow libtv ...` execution adapter with explicit `--allow-generation` gate, `libtv verify-order`, two-stage refine, `media ingest` / `import-batch` / `prune`, plus offline `.avw/dreamina-bindings.json` sharing | **Landed** ([LibTV Asset Adapter](./libtv-asset-adapter.md)) |
| **Steps 0–7, D63 Agile Direct-to-Video & D64 Directory Contract** | Optional Step 0 Research (`SRC-xxxx`), Step 2 single-entity folders with 6 stable IDs, Step 3 `03_分镜与镜头/` single source of truth, auto-assembled Step 4/5 dispatch sheets, Step 7 Publish Kit, `workflow.profile: standard \| agile`, and `workflow.keyframe_mode: all \| on_demand \| skip` | **Landed** ([Workflow Overview](../workflow/overview.md)) |
| **AVW Desktop (`v0.1.0`) & Centralized Review** | Electron + React darkroom director workbench, Windows x64 zero-elevation NSIS installer with pure LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK, `#/review` field-level partial keep/revert & `ANN-xxx` tickets, `.avw/shot-overrides.json` manual lock guard, Reference Library (`#/library`), Darkroom Picking (`#/generation`), and offline MP4 / Jianying / OTIO / FCP7XML delivery | **Landed** ([AVW Desktop Guide](../desktop/index.md)) |

## Historical v0.2 Baseline Record

When v0.2 kicked off the repository, the initial goal was focused strictly on proving the file-first core before adding visual or external integrations:

- `init` with deterministic non-interactive options
- Official sample film demonstrating the smallest reproducible production loop
- `verify` enforcing structural file contracts and link safety
- `doctor` turning failures into actionable next steps
- Explicit adapter boundaries so future surfaces would never create a second source of truth

Keeping that original discipline intact is what allowed Obsidian projection, 11 external AI clients, MCP diagnostics, LibTV/Dreamina asset bridges, and AVW Desktop to compose cleanly on top of the exact same local Markdown project folder.

## Looking Ahead

Interested in shaping what comes next (additional workflow packs, new model specs, macOS/Linux Desktop builds, or community example films)? See [Ways to Contribute](./ways-to-contribute.md).
