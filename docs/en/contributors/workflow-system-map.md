# Workflow System Map

This page gives creators and contributors a bird's-eye view of the current **CraneFilm** architecture — showing how the **Human Director Desktop**, **11 External AI Clients + MCP/CLI**, the **Centralized Review Bridge**, the **Steps 0–7 File-First Pipeline**, and the **Three Local Delivery Pillars** fit together around one portable project folder.

> Normative rules live in `packs/official-ai-video/workflow/workflow-spec.md`, `packs/official-ai-video/workflow/quality-gates.md`, and the 9 step skills. This map explains how the pieces interact in practice.

![CraneFilm System Architecture Panorama](./assets/cranefilm-detailed-process.svg)

## Reading the Architecture Panorama

The diagram is organized into four functional tiers anchored on one invariant: **the local film project directory is the Single Source of Truth**.

### 1. Top Left — Human Director Desktop Workbench (`apps/desktop/`)

The Electron + React darkroom studio where the director makes visual and editorial decisions:

- Visual editors for Script (`#/planning`), World Settings (`#/settings`), Storyboard Tree (`#/storyboard`), Keyframes (`#/images`), Videos (`#/videos`), Rough-Cut Production (`#/production`), and Publish Materials (`#/publish`).
- **Darkroom Media Picking (`#/generation`)** and **Reference Library (`#/library`)** with source provenance badges and SHA-256 deduplication.
- **Centralized Review (`#/review`)** with field-level red/green diff, Current/Baseline toggle, per-field partial keep/revert, and structured `ANN-xxx` revision tickets.
- **Manual Prompt Lock Protection** via `.cranefilm/shot-overrides.json` and **Built-In Bundled MCP Launcher** (zero-install stdio entry) for one-click client setup.
- Protected by cross-process file locking and live dual-screen change detection.

### 2. Top Right — 11 External AI Clients + MCP & CLI (`apps/cli/`)

External AI assistants work directly against the same project folder without inventing a second workflow:

- **11 clients configured in one click**: Cursor, Claude Code, Codex, Trae, Antigravity (primary) + Windsurf, Cline, Gemini CLI, VS Code (Copilot), OpenCode, Cherry Studio (more).
- **Open-standard discovery**: `AGENTS.md`, `文档/智能体工作区/`, `.agents/skills/` (9 synced skills), plus 4 managed-marker lightweight host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`).
- **Project-scoped MCP server**: 12 read-only inspection/diagnostics tools + 1 controlled `review_push` tool, 12 static read-only resources (+ 3 dynamic templates), and 6 workflow prompts — zero startup scan, full path redaction, and zero unapproved credit spend.

### 3. Center Hub — Human ↔ AI Collaboration & Review Bridge

Every AI edit flows through a transparent, reversible four-step handoff:

1. External AI inspects project state (via MCP read-only tools or CLI) and edits canonical Markdown source files, then runs `content assemble` and `verify`.
2. External AI pushes a review batch via MCP `review_push` or CLI `review push`, recording diffs against `.cranefilm/review-baseline/` into `.cranefilm/review-queue/`.
3. The director inspects field-level diffs in Desktop `#/review`, accepts or partially keeps changes (advancing the baseline), or issues structured `ANN-xxx` tickets into `.cranefilm/review-annotations.json` (mirrored to `文档/智能体工作区/待返修批注.md`).
4. External AI reads open tickets via `list_open_annotations` / `review annotations`, applies revisions while respecting `.cranefilm/shot-overrides.json` manual locks, and closes tickets with `resolves: ["ANN-xxx"]`.

### 4. Middle Layer — File-First Pipeline (Steps 0–7)

| Step | Directory | Canonical Source vs Generated Sheet | Key Responsibilities |
| --- | --- | --- | --- |
| **Step 0 (Optional)** | `00_前期研究/` | Editable sources (`00_研究总览.md` – `04_创作简报.md`) | Traceable real-world research with `SRC-xxxx` source cards and archived reference docs (`_资料库/SRC-xxxx/`). Skipped when initialized with `--start-from script`. |
| **Step 1** | `01_概念策划/` | Editable sources (`00_决策记录.md`, `01_自由抽卡沙盒.md`, `故事内核.md`, `剧本.md`) | P0 decision interview before writing, agile sandbox drafting, story baseline, and scene-by-scene full script. |
| **Step 2** | `02_世界设定/` | Per-entity folders (`角色/`, `场景/`, `道具/`, `风格/`); auto read-only `00_设定总表.md` | One folder per entity (`00_<name>.md` + reference images), 6 stable IDs (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`), and `@` consistency anchors. |
| **Step 3 (Core)** | `03_分镜与镜头/` | **Single Source of Truth** for Storyboard + Keyframe + Video prompt prose | 4-level tree (`Scene / Shot Group / Shot / Storyboard`), bidirectional entity tags `` `[@DisplayName](ref:id)` ``, `#### 关键帧 NN`, auto/manual HTML comment blocks. |
| **Step 4** | `04_关键帧生成/` | Auto read-only `00_图片发片提示词总单.md` + symmetric 3-level image folders | Copy-ready keyframe prompts assembled from Step 3 (+ Desktop overrides); supports `keyframe_mode: all \| on_demand \| skip`. |
| **Step 5** | `05_视频生成/` | Auto read-only `00_视频发片提示词总单.md` + symmetric 3-level video folders + `_衔接帧/` | 4-part Seedance / Dreamina video prompts assembled from Step 3, respecting Desktop manual locks in `.cranefilm/shot-overrides.json`. |
| **Step 6** | `06_执行计划/` | `00_执行计划.md`, `01_图片执行计划.md`, `02_视频执行计划.md`, auto `03_剪映后期剪辑清单.md`, `00_粗剪顺序表.md` | Production coordination, media ingest/prune/backup, rough-cut sequencing, and multi-target delivery. |
| **Step 7** | `07_发布物料/` | Editable 5-file kit (`00_发布总表.md` – `04_封面文案.md`) | Platform-specific titles, descriptions, hashtags, and cover copy derived from Step 1 & Step 3 highlights. |

### 5. Bottom Layer — Three Delivery & Asset Pillars

1. **Reference Library & Asset Ingest**: `ref ingest` and `media ingest` / `media import-batch` copy external documents, images, and videos into the project with SHA-256 deduplication and full provenance metadata (platform, model, prompt, note), eliminating personal drive-path leaks.
2. **Multi-Model Generation & Sync**: Model-agnostic workflow supporting GPT Image 2, Midjourney, Seedream, Seedance, Veo, Runway, Kling, and more; offline Dreamina canvas binding sharing (`.cranefilm/dreamina-bindings.json`, zero credits/secrets); optional LibTV canvas execution gated behind explicit confirmation.
3. **Review Views & Final Delivery**: Read-only Obsidian vault projection (`_views/obsidian/`), offline Desktop MP4 rendering with CJK subtitles via bundled pure LGPL FFmpeg 7.1.1, native Jianying draft export, and cross-platform OTIO / FCP7XML + roughcut media packs.

## Change Propagation & Verification Loop

Whenever an upstream file changes, impact propagates downstream along the fixed inheritance chain:

```text
Step 0 Research (SRC-xxxx) → Step 1 Concept & Script → Step 2 World Settings (Stable IDs & @ Anchors)
→ Step 3 Storyboard Tree → Step 4/5 Auto Prompt Sheets → Step 6 Execution & Rough Cut → Step 7 Publish Kit
```

- Run `cranefilm impact <keyword> --project <path>` (or MCP `analyze_impact`) before editing completed steps.
- Run `content assemble` + `verify` + `doctor --freshness` (or MCP `run_project_verify`, `lint_project_prompts`, `check_project_freshness`) after editing.
- Push external AI changes through `review push` / MCP `review_push` so the director confirms or partially keeps edits in `#/review`.

## Related Reading

- [CraneFilm Workbench Guide](../desktop/index.md)
- [External AI Collaboration (11 Clients)](../ide-integrations/external-ai-collaboration.md)
- [Workflow Overview](../workflow/overview.md)
- [Repo Architecture](./repo-architecture.md)
- [Adapter Boundaries](./adapter-boundaries.md)
- [Ways to Contribute](./ways-to-contribute.md)
