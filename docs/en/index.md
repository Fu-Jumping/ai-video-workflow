# CraneFilm

**CraneFilm** turns scattered chat prompts into a verifiable, version-controlled local film production folder — uniting the **CraneFilm Director Workbench**, a **deterministic CLI & zero-install MCP server**, and **11 external AI clients** from initial concept to rough cut and final delivery.

> **Work Location Rule:** The `cranefilm` repository maintains the workflow toolset (`apps/cli`, `apps/desktop`, `packs/official-ai-video`). Your actual film projects are generated outside this repository and live independently in their own folders.

## Choose Your Starting Path

| Who You Are | Best First Step | What You Get |
| --- | --- | --- |
| **Film Creator / Director** | [CraneFilm Guide](./desktop/index.md) | 6-language visual darkroom workbench (`zh-CN` / `zh-TW` / `en` / `ja` / `fr` / `es`) for Script, World Settings, Storyboard, Media Picking, Reference Library, Centralized Review, and 3-Lane Audio Local MP4 / Jianying Delivery. |
| **External AI User (Cursor / Claude / Codex / etc.)** | [External AI Collaboration (11 Clients)](./ide-integrations/external-ai-collaboration.md) | One-click Bundled or Global MCP setup, `.agents/skills/` (9 skills), 13 tools (12 read-only + 1 controlled `review_push`), 12 static resources + 3 dynamic templates, 6 prompts, and `#/review` centralized diff handoff. |
| **First-Time CLI / Non-Technical User** | [Beginner Agent Start](./quickstart/beginner-agent-init.md) | Copy-ready prompt so your AI assistant sets up the tool repo, runs `init`, and walks you through the Step 1 decision interview. |
| **Scripted / Power User** | [Quickstart](./quickstart/index.md) | Full CLI commands for `init`, `sync`, `content assemble`, `verify`, `review push`, `ref ingest`, `media ingest`, `roughcut`, and Obsidian vault projection. |

## Core Capabilities

- **Official Flagship Pack (`official-ai-video`)**: Steps 0–7 structured film pipeline (optional Step 0 Research or `--start-from script`), agile direct-to-video and per-shot keyframe flexibility (`workflow.profile: standard | agile`, `workflow.keyframe_mode: all | on_demand | skip`), and unified D64 directory layout.
- **Director Desktop Workbench (`CraneFilm v0.1.0`)**: Four-zone darkroom 6-language Electron app (`zh-CN` / `zh-TW` / `en` / `ja` / `fr` / `es`) with Windows x64 zero-elevation installer (bundled LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK), field-level review diffs, `ANN-xxx` revision tickets, `.cranefilm/shot-overrides.json` manual lock protection, and offline 3-lane audio (Dubbing / BGM / SFX) rough-cut timeline delivery.
- **Model-First, Channel-Agnostic**: The generation model decides visual quality; execution channels (LibTV, Dreamina, or manual web upload + `media ingest`) only connect your prompts and assets without locking in creative truth.

## Documentation Map

### Getting Started & Desktop

- [Quickstart](./quickstart/index.md)
- [Beginner Agent Start](./quickstart/beginner-agent-init.md)
- [Verify, Review & Iterate](./quickstart/verify-and-iterate.md)
- [CraneFilm Guide](./desktop/index.md)

### External AI, Workflow & Models

- [External AI Collaboration (11 Clients)](./ide-integrations/external-ai-collaboration.md)
- [Workflow Overview (Steps 0–7)](./workflow/overview.md)
- [Impact Analysis Handbook](./workflow/impact-analysis.md)
- [Source-Layer Rewrite Handbook](./workflow/rewrite-handbook.md)
- [Supported Deviations (`deviations.yaml`)](./workflow/supported-deviations.md)
- [Models & Platforms by Task](./generation-platforms/by-task.md)

### Pack Authoring & Contributors

- [Create a Custom Pack](./creators/create-a-pack.md) · [Write Rules](./creators/write-rules.md) · [Write Skills](./creators/write-skills.md) · [Write Templates](./creators/write-templates.md)
- [Ways to Contribute](./contributors/ways-to-contribute.md)
- [Workflow System Map](./contributors/workflow-system-map.md)
- [Repo Architecture](./contributors/repo-architecture.md)
- [Onboarding & Initialization Notes](./contributors/onboarding-initialization-notes.md)
- [Adapter Boundaries](./contributors/adapter-boundaries.md) · [Agent Adapter Contract](./contributors/agent-adapter-contract.md) · [Cross-Agent Workspace](./contributors/cross-agent-workspace.md)
- [MCP Adapter](./contributors/mcp-adapter.md) · [Obsidian Vault Projection](./contributors/obsidian-vault-projection.md) · [LibTV Asset Adapter](./contributors/libtv-asset-adapter.md)
- [Testing](./contributors/testing.md) · [Release Process](./contributors/release-process.md) · [Milestones Archive (v0.2+)](./contributors/roadmap-v0.2.md)
