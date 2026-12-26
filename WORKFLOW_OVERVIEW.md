# CraneFilm Workflow Overview

## 1. Purpose

`cranefilm` packages a reusable, file-first AI film production workflow into canonical rules shared across projects, the Director Desktop Workbench, and external AI coding clients.
It solves three core problems:

- Different AI IDEs and agents use different rule entrypoints, but the production workflow itself must never drift across clients.
- Individual film projects can organize creative stories freely, while step boundaries, artifact contracts, and quality gates remain stable.
- Real production lessons refined during film projects flow back into the canonical workflow pack instead of staying trapped in a single folder.

This workflow covers eight steps:

- Step 0: Research (`00_前期研究/`)
- Step 1: Concept & Script (`01_概念策划/`)
- Step 2: World Settings (`02_世界设定/`)
- Step 3: Storyboard & Shots (`03_分镜与镜头/`)
- Step 4: Keyframe Image Prompts (`04_关键帧生成/`)
- Step 5: Video Prompts (`05_视频生成/`)
- Step 6: Execution Plan & Sequence Export (`06_执行计划/`)
- Step 7: Publish Materials (`07_发布物料/`)

## 2. Pack Structure

### 2.1 Canonical Source

`packs/official-ai-video/` is the canonical source pack.
It defines the authoritative workflow specification, templates, indexes, and quality gates.

Inside `packs/official-ai-video/`, skills are split into two synchronized layers:

- `packs/official-ai-video/skills-longform/*.md`
  - Longform content source defining full responsibilities, boundaries, triggers, and rules.
- `packs/official-ai-video/skills/<skill>/SKILL.md`
  - Adapter-ready skill bundles formatted for IDE and agent discovery.

### 2.2 Adapters

`packs/official-ai-video/ide-integrations/` maps canonical pack rules into each AI client's native surface.
It never defines a second workflow, and clearly distinguishes runtime skill entrypoints from read-only rule mirrors.

### 2.3 Project Binding

`scaffolds/` and project-level `project.config.yaml` bind logical steps to a concrete project directory without altering Step 0–7 contracts. When a project starts with a complete script, set `workflow.research_step.enabled: false` and begin at Step 1.

### 2.4 `.codex/cranefilm` Runtime Mirror

`.codex/cranefilm/` is the Codex runtime mirror (synced into target creative projects by `cranefilm sync`, never a second source of truth, and not stored at the tool repository root).
It mirrors active pack directories using a fixed mapping: `workflow` → `workflow/` (mapped to `specs/cranefilm/` in Trae), `workflow/indexes` → `indexes/`, `templates` → `templates/`, `skills-longform` → `skills/`, and `skills` → `skill-bundles/` (the same mapping applies to `.cursor/`, `.claude/`, and `.trae/` mirrors). Directory names follow the `sync` mapping rather than literal copies.

### 2.5 `.codex/skills` Runtime Skills Layer

`.codex/skills/<skill>/SKILL.md` is the Codex runtime skills layer.
It is distinct from `.codex/cranefilm/`:

- `.codex/skills/` exposes discoverable skill entrypoints.
- `.codex/cranefilm/` holds the full runtime mirror (longform rules, templates, and indexes).

In addition, `cranefilm sync` automatically syncs the open-standard `.agents/skills/` directory (mirroring all 9 official skill bundles) plus 4 lightweight managed host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`, preserving custom files without managed markers) so Antigravity, Windsurf, Cline, Gemini CLI, VS Code (Copilot), and OpenCode share the same rules. None of these mirrors or pointers act as a project source of truth.

## 3. Step Responsibilities

### Step 0: Research

- Build a source-traceable archive for real-world topics, references, interviews, historical facts, anonymized comment samples, and visual evidence.
- Produce research overview, source index, excerpt cards, theme synthesis, and creative brief.
- Tag verifiable real-world facts with `SRC-xxxx` IDs.

### Step 1: Concept & Script

- Establish story, visual, and production baselines.
- Complete the decision log (`01_概念策划/00_决策记录.md`) before drafting the story kernel, script, and baseline constraints.
- When Step 0 is enabled, inherit verified facts and boundaries from `00_前期研究/04_创作简报.md`.

### Step 2: World Settings

- Under the D64 single-entity-per-directory contract, expand the baseline into `02_世界设定/<类别>/<对象名>/00_<对象名>.md` (categories: `角色/`, `场景/`, `道具/`, `风格/`) using six stable ID prefixes (`chr-`, `scn-`, `sta-`, `ang-`, `prop-`, `sty-`).
- Store character turnarounds, scene references, prop images, style references, and variant images directly inside the entity folder (no `_媒体/` subfolder). Top-level `02_世界设定/00_设定总表.md` is auto-generated and read-only via `content assemble`.
- Provide reusable visual anchors and one-image-one-token references for downstream steps.

### Step 3: Storyboard & Shots

- Serve human review and downstream execution. The sole manuscript source of truth lives in `03_分镜与镜头/` (`场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` containing `00_镜头-NNN[_短标题].md` and `分镜-NN.md`, plus top-level `00_镜头总表.md` and `01_分镜总表.md`; optional `workflow.single_file_shot: true` single-file shot mode is also supported).
- Keep primary descriptions grounded in visible facts; default shot soft cap is 15s and standard creative cap is 30s (up to 120s if explicitly set via `platforms.video.max_shot_seconds`), with 1–6 storyboard segments per shot and continuous shot-scoped keyframe headings (`#### 关键帧 NN`).
- Multi-frame shots must declare explicit frame-level state mappings; preserve `(ref:...)` IDs when editing `[@DisplayName](ref:entityId)` entity links.

### Step 4: Keyframe Image Prompts

- Target image models directly with pure visual facts, one stable visual state per prompt, and self-contained descriptions.
- Keyframe source text lives inside `03_分镜与镜头/` and is assembled by `content assemble` into the read-only master sheet `04_关键帧生成/00_图片发片提示词总单.md` (no per-shot `.md` files; never hand-edit the master sheet).
- Process keyframe images live directly in symmetric shot folders `04_关键帧生成/<场>/<组>/<镜>/` (no `_媒体/`). Keyframe gating is governed by `workflow.keyframe_mode` (`all` / `on_demand` / `skip`), and the default image model comes from `platforms.image.default`.

### Step 5: Video Prompts

- Target video models with continuous action chains; by default consume Step 4 copyable prompts (or multi-reference direct-to-video under `on_demand` / `skip`).
- Full shot video prompts are assembled from `03_分镜与镜头/` shot summary blocks and ordered segment video snippets into the read-only master sheet `05_视频生成/00_视频发片提示词总单.md` (no per-shot `.md` files; never hand-edit the master sheet).
- Process shot videos live in symmetric shot folders `05_视频生成/<场>/<组>/<镜>/` (no `_媒体/`); tail continuity frames live in `05_视频生成/_衔接帧/` (`@名称衔接帧`).

### Step 6: Execution Plan & Sequence Export

- Consolidate execution tasks, missing gaps, lock order, and collaboration tables; store packaging assets in `06_执行计划/包装物料/` and keep `06_执行计划/03_剪映后期剪辑清单.md` synced via `content assemble`.
- Optionally track recurring subjects, anchor coordination, and lead lock checklists.
- For multi-person generation runs, assign contiguous scenes or shot ranges with explicit owners, sample approval status, and batch release gates.

### Step 7: Publish Materials

- Transform Step 1 story kernel and Step 3 visual highlights into platform-ready publish copy (master sheet, titles, descriptions, hashtags, cover copy, grouped by platform).
- Focus purely on material authoring; do not track post-publish platform analytics.

## 4. Step 3 vs. Step 4 Separation

Step 3 is written for **human directors** — concise narrative intent is allowed, but theme essays, internal psychology, or author justifications must not replace visible facts.

Step 4 is written for **image models** — era, environment, subjects, frozen action instant, foreground/midground/background, lighting, key props, and negative constraints must be stated explicitly without relying on prior story context or internal codes.

Step 3 and Step 4/5 must remain frame-aligned across four layers:

- Step 3 summary tables (`03_分镜与镜头/00_镜头总表.md`, `01_分镜总表.md`)
- Step 3 shot summaries and segment source files (`03_分镜与镜头/.../00_镜头-NNN[_短标题].md`, `分镜-NN.md`)
- Step 4 master sheet keyframe blocks (`04_关键帧生成/00_图片发片提示词总单.md`)
- Step 5 master sheet shot action chains and inherited references (`05_视频生成/00_视频发片提示词总单.md`)

All four layers must describe the same stable state. Edit visual facts in `03_分镜与镜头/` and re-run `content assemble` rather than patching generated sheets.

## 5. Step 4 / Step 5 Delivery Contracts

Markdown files driven from `03_分镜与镜头/` and projected into the two top-level read-only master sheets via `content assemble` are the canonical delivery layer. Do not introduce custom intermediate formats unless a project explicitly opts in.

Every formal keyframe block in `04_关键帧生成/00_图片发片提示词总单.md` must contain:

- `快速导读` (visual quick-read)
- `中文完整版本` (complete natural-language visual prompt ending with `避免:`)
- `可复制提示词` (copyable prompt matching the same visual facts, ending with `避免:`)

Every formal shot block in `05_视频生成/00_视频发片提示词总单.md` must contain in order: `元信息`, `可复制提示词`, `负面约束`, `平台执行设置`, and `参考素材映射`.

`content assemble` appends read-only `媒体预览` blocks (plus `画布执行卡` and `自检` in Step 5) showing relative paths when media exists or plain-text placeholders otherwise. These are non-authoritative read-only views and must never be hand-edited.

Step 5 consumes Step 4 `可复制提示词` by default (or direct multi-image references under `on_demand` / `skip`).

## 6. Reusable Anchor System

Consistency anchors are a general pack capability without project-specific IDs:

- Primary character anchors & three-view turnarounds
- Primary location / space anchors
- Secondary consistency anchors
- Prop, hand, or composite-action anchors
- Real-photo reference priorities for high-precision modern geometry

Anchors reinforce visual consistency; they never replace self-contained prompt descriptions.

## 7. Global Hard Gates

The following violations are hard failures:

- Internal project codenames appearing in external delivery prose or headings.
- Psychological jargon, director meta-commentary, context dependencies, or template leftovers in Step 4 prompts.
- Mixing two incompatible visual states inside one Step 4 keyframe block.
- Drift between Step 3 tables, Step 3 shot/segment sources, and Step 4/5 master sheets.
- Hand-editing the three auto-generated read-only master sheets (`02_世界设定/00_设定总表.md`, `04_关键帧生成/00_图片发片提示词总单.md`, `05_视频生成/00_视频发片提示词总单.md`) or stripping `(ref:...)` IDs from `[@DisplayName](ref:entityId)`.
- Lazy inheritance phrases ("same as above", "see previous shot") instead of visible visual facts.
- Hardcoding project-specific counts or one-off stats into canonical pack rules.

## 8. Desktop Collaboration, Centralized Review & Manual Lock Boundaries

- **Centralized review push & revision tickets (D60 / D65 / D67)**: Fresh projects initialize `.cranefilm/review-baseline/` automatically; for legacy projects without a baseline, run `cranefilm review baseline-init --project <path>` **before** editing. External agents can inspect project health via 13 MCP tools (12 read-only tools such as `analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, `get_dreamina_status`, `list_open_annotations`, plus 1 controlled `review_push`), 12 static read-only resources + 3 dynamic resource templates, and 6 workflow prompts. After editing source Markdown files, run `cranefilm content assemble --project <path>` -> `cranefilm verify --project <path> --ide <id>` -> `cranefilm review push --project <path> --title "<title>" --summary "<summary>"` (adding `--resolves <ANN-xxx>` when addressing tickets, or calling MCP `review_push`) to enqueue changes into `.cranefilm/review-queue/`. When the director requests revisions in Desktop, read tickets via `cranefilm review annotations --project <path>`, MCP `list_open_annotations` / `cranefilm://review/annotations`, or the managed projection `文档/智能体工作区/待返修批注.md`, revise, and re-push with `--resolves`.
- **Desktop manual prompt locks (`.cranefilm/shot-overrides.json`)**: Hand-tuned locked keyframe/video prompts, skipped keyframes, and reference ordering from the Desktop prompt workbenches live in `.cranefilm/shot-overrides.json`. External agents **must never modify, overwrite, or delete** this file. Re-running `content assemble` preserves locked desktop prompts and reports lock notices in CLI/MCP outputs; include those notices in your `review push` summary so the director can merge or unlock in Desktop.
- **Reference ingestion, provenance & Dreamina sharing**: Ingest external reference images, videos, and documents via `cranefilm ref ingest` / `ref list` (SHA-256 deduplicated into `.cranefilm/references.json`, `assets/library/references/`, and `00_前期研究/_资料库/SRC-xxxx/` or `assets/library/docs/DOC-xxxx/`). Ingest generated/downloaded shot media via `cranefilm media ingest` (with `--platform`/`--model`/`--prompt`/`--note`/`--source-url`/`--target reference`) or `media import-batch` (`--category style`, `--skip-duplicates`) into entity/shot folders and `素材记录/` rather than dumping into `outputs/`. Share Dreamina canvas bindings and upload deduplication locally with zero credits via `cranefilm dreamina status|bind|unbind|lookup-upload|record-upload` or read-only MCP `get_dreamina_status`.

## 9. Optional Step 6 Collaboration Docs

Default Step 6 execution documents include the master execution plan, image execution sheet, and video execution sheet. Optional enhancements include image reference coordination sheets, lead lock checklists, and recurring-subject anchor lists.

## 10. Maintenance Rules

- `packs/official-ai-video/` is the canonical source pack.
- `.codex/cranefilm/` inside creative projects is a generated runtime mirror (see §2.4).
- `.codex/skills/` inside creative projects is the Codex runtime skills layer.
- Run `cranefilm sync` on projects after modifying rules, templates, indexes, platform specs, skills, or quality gates.
- Any custom structured intermediate layer must remain project-specific, never pack default.
- Use relative paths for all intra-pack and intra-project document links.

## 11. Document Link Rules

- Use relative paths whenever linking to another document.
- Never use absolute paths, drive letters, `file://`, `vscode://`, or IDE-specific URIs.
- Always supply explicit relative paths rather than vague "see previous file" references.

## 12. Recommended Reading Order

1. Start with this file (`WORKFLOW_OVERVIEW.md`).
2. Read `packs/official-ai-video/workflow/workflow-spec.md`.
3. Read `packs/official-ai-video/workflow/quality-gates.md`.
4. Open the relevant longform skill in `packs/official-ai-video/skills-longform/`.
5. Inspect IDE skill bundles in `packs/official-ai-video/skills/` when updating adapters.
6. Consult `packs/official-ai-video/templates/` and template indexes before authoring new templates.
