# 02 Workflow Map

Full lifecycle of a CraneFilm creative project. Authoritative rules live in `packs/official-ai-video/workflow/workflow-spec.md` §3–§5; human-oriented architecture overview is in [../en/contributors/workflow-system-map.md](../en/contributors/workflow-system-map.md); step guides are in [../en/workflow/overview.md](../en/workflow/overview.md).

## 1. Two Starter Modes `[CraneFilm-Specific]`

- **Research Mode (default)**: Step 0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7. Best for real-world topics or reference-heavy films.
- **Script Mode**: When starting with a complete script, pass `init --start-from script` or disable `workflow.research_step.enabled` to begin at Step 1 (`workflow-spec.md` §3).

## 2. Step Summary Table

| Step | Name | Folder | Upstream Inputs | Canonical Outputs | Key Review Gates |
| --- | --- | --- | --- | --- | --- |
| 0 | Research | `00_前期研究/` | Real-world sources, news, interviews, history, comment samples, visual refs | Research overview, source index, excerpt cards, themes, creative brief | Tag verifiable facts with `SRC-xxxx`; separate facts / inferences / creative adaptations |
| 1 | Concept & Script | `01_概念策划/` | User intent + (if enabled) Step 0 creative brief | `00_决策记录.md`, story kernel, original script, baseline constraints | Complete P0 decisions before drafting; never jump ahead to settings or prompts |
| 2 | World Settings | `02_世界设定/` | Step 1 | `00_设定总表.md` (auto read-only) + `<角色|场景|道具|风格>/<对象名>/00_<对象名>.md` | Primary characters declare `@角色名三视图`; special scenes declare `@场景名场景图`; store ref images directly inside entity folders (no `_媒体/`) |
| 3 | Storyboard & Shots | `03_分镜与镜头/` | Step 1 + Step 2 | `00_镜头总表.md`, `01_分镜总表.md`, scene/group overviews, `00_镜头-NNN[_短标题].md` (with `完整视频提示词预览`), `分镜-NN.md` | Ground descriptions in visible facts; explicit frame-level mappings for multi-frame shots |
| 4 | Keyframes | `04_关键帧生成/` | Step 2 + Step 3 | `00_图片发片提示词总单.md` (auto read-only, no per-shot `.md`) + symmetric 3-level shot image folders | Pure visual facts, single stable state, 3-section contract intact; images sit directly in shot folders (no `_媒体/`) |
| 5 | Video Generation | `05_视频生成/` | Step 3 + Step 4 (plus Step 2 when needed) | `00_视频发片提示词总单.md` (auto read-only, no per-shot `.md`) + symmetric 3-level shot video folders + `_衔接帧/` | Consume Step 4 copyable prompts; 5-section contract; standard 30s shot creative cap; explicit "no music, no subtitles" |
| 6 | Execution & Sequence Export | `06_执行计划/` (Desktop includes Sequence & Export) | Completed upstream steps | Desktop: sequence timeline, still holds, bilingual subtitles, MP4 / OTIO / FCP XML / CapCut export (zero video transitions, 24fps default); CLI: execution plans & rough-cut tables | Every item traces to Step 3/4/5; never silently mutate upstream prose |
| 7 | Publish Materials | `07_发布物料/` | Step 1 + Step 3 (read-only) | Publish master sheet, titles, descriptions, hashtags, cover copy & cropped covers | Never fabricate claims absent from the film or promote unlocked shots |

See [03-step-contracts.md](./03-step-contracts.md) for per-step contracts, verification commands, failure modes, and forbidden edits.

### 2.1 D64 Directory Contract `[CraneFilm-Specific]`

When `project.config.yaml` declares `content.format_version: 1`, Steps 2–5 follow the D64 layout (`workflow-spec.md` §9.3):

- **Step 2 single-entity folders**: `02_世界设定/00_设定总表.md` (auto read-only) + `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md`, with all reference and variant images directly inside the entity folder (no `_媒体/`).
- **Step 3 single text source (`03_分镜与镜头/`)**: `00_镜头总表.md`, `01_分镜总表.md`, `场-XXX_<场名>/00_场总览.md`, `镜头组-XXX_<组名>/00_镜头组总览.md`, `镜头-NNN_<镜头短标题>/00_镜头-NNN[_短标题].md` (including read-only `完整视频提示词预览`), and `分镜-NN.md`.
- **Step 4/5 top-level read-only master sheets**: `04_关键帧生成/00_图片发片提示词总单.md` and `05_视频生成/00_视频发片提示词总单.md` are assembled from `03_分镜与镜头/` (plus read-only `.cranefilm/shot-overrides.json` overrides/locks). Process media live in symmetric 3-level shot folders (and `05_视频生成/_衔接帧/`), with no `_媒体/`.
- **Coexistence guard**: legacy + content-tree coexistence raises `content-legacy-and-tree-coexist`; `已迁移/` snapshots are read-only and excluded from active checks.
- **Commands**: `content assemble` refreshes master sheets, auto blocks, and video previews; `content check` verifies consistency.

## 3. Inheritance Chain `[CraneFilm-Specific]`

```text
Step 0 (SRC cards) -> Step 1 Story Kernel -> Step 2 Character/Scene Settings -> Step 3 Storyboard
-> Step 4 Keyframe Prompts -> Step 5 Video Prompts -> Step 6 Execution & Sequence
Step 7 <- Step 1 + Step 3 (read-only)
```

- Step 1's asset list (characters, locations, structural anchors, color discipline, disambiguation rules) is the downstream master switch.
- Step 2's `@三视图` / `@场景图` tokens flow through Steps 3 -> 4 -> 5.
- Step 3's linked Step 4 keyframes are selected facts consumed by Step 5.
- **Downstream steps must never invent facts contradicting upstream steps; fix upstream errors at the source.**

## 4. Change Propagation

| Edited Step | Default Impact Scope | Typical Action |
| --- | --- | --- |
| Step 1 | Steps 2–6 (Step 7 read-only) | Re-check settings, shot goals, prompt baselines, execution plans |
| Step 2 | Steps 3–6 | Re-check character/location anchors and visual continuity |
| Step 3 | Steps 4–6 | Re-check keyframes, video action chains, execution mappings |
| Step 4 | Steps 5–6 | Re-check video prompts and image execution sheets |
| Step 5 | Step 6 | Re-check video execution sheets, blockers, release status |
| Step 6 | Rarely flows upstream | Update execution state; report creative issues upstream |

Editing completed steps requires impact analysis first (`quality-gates.md` §1). Structural checks run via `verify`; semantic checks follow [../en/workflow/impact-analysis.md](../en/workflow/impact-analysis.md); `cranefilm impact` provides automated text and LibTV image-node traceability. Desktop applies 4-level impact tiers (Tier 0 silent notes -> Tier 1/2 targeted recheck flags -> Tier 3 cross-scene/core confirmation gate, pausing stale queued generation jobs).

## 5. Review Loop `[CraneFilm-Specific]`

- Enhanced flow is on by default (`packs/official-ai-video/workflow/indexes/capability-index.md`): human review + automated `verify`/`doctor`, impact propagation, repair back-links, and delivery control.
- **V6 external-AI centralized review loop**: Fresh projects initialize `.cranefilm/review-baseline/` automatically (run `cranefilm review baseline-init --project <path>` before editing legacy projects). After editing + `content assemble` + `verify`, external AI runs `cranefilm review push --project <path> --title "<title>" --summary "<summary>"` (or MCP `review_push`) to enqueue `.cranefilm/review-queue/`. Directors review per-file or per-field in Desktop `#/review`, and revision tickets write to `.cranefilm/review-annotations.json` + managed `文档/智能体工作区/待返修批注.md` for AI follow-up with `--resolves ANN-xxx`.
- Suggested review log fields: original feedback / disposition / rationale / edited files ([templates/step-review-record.md](./templates/step-review-record.md)).

## 6. Deviations & Exceptions `[CraneFilm-Specific]`

When a project intentionally departs from the standard contract, register it explicitly in `deviations.yaml` ([../en/workflow/supported-deviations.md](../en/workflow/supported-deviations.md)) using modes (`standard` / `scene-basis` / `minimal-video` / `hybrid`), per-rule `deviations`, or per-shot `shots`. Unregistered violations fail `verify`; never bypass validation silently.

## 7. Execution & Viewing Surfaces (Beyond Step 6) `[CraneFilm-Specific]`

- **LibTV adapter**: Uploads Step 2 anchors, creates Step 4 keyframe and Step 5 video nodes with reference edges; keyframes require human `libtv approve` before video generation. Supports two-stage GPT Image 2 (`lib-image-2`) refinement via `libtv review --decision direct|refine|regenerate` and `libtv refine --instruction ...` (credit-spending, requires `--allow-generation`), plus image-node reverse impact lookup via `impact --image <node>`.
- **Dreamina Canvas (`dreamina` / `dreamina-canvas`)**: Supports image generation, Seedance omni-reference (`m2v`), and first/last-frame (`first_last_frame`) video with mandatory quote-before-confirm gates, shared local canvas bindings (`.cranefilm/dreamina-bindings.json`), and `media ingest` / `cranefilm dreamina` commands.
- **Director Desktop Workbench (`apps/desktop/`)**: Local Electron + React workbench for Steps 1–7, Darkroom selection, Step 6 rough-cut timeline with 3-lane multi-track audio (`Dubbing / BGM / SFX` + `assets/library/audio/`), local LGPL FFmpeg export, centralized review (`#/review`), bundled zero-install MCP launcher, and 6-language UI (`zh-CN` / `zh-TW` / `en` / `ja` / `fr` / `es`).
- **Media management**: `media ingest` (with provenance flags), `media import-batch`, `media mark-generated`, `media prune` (`--dry-run` first), and top-level `media-list`, `backup-media`, `verify-media-backup`, `restore-media-backup`, and `check-media-references`.
- **Obsidian view layer**: `export-obsidian` / `verify-obsidian` / `clean-view` / `rebuild-view` targeting `_views/obsidian/` (read-only projection, never a source of truth).
- **MCP**: `mcp-context` (read-only JSON) and `mcp-server` (single-project stdio server exposing 12 read-only tools, 1 controlled `review_push` tool, 12 static read-only resources, 3 resource templates, and 6 prompts).
