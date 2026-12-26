# 00 Project Context

## 1. What This Repository Is

`cranefilm` is an open-source **tool repository** that turns a reusable AI film production workflow into a local-first product. It consists of six parts:

- `packs/official-ai-video/` — Canonical workflow pack: rules, templates, skills, quality gates, and checks.
- `apps/cli/` — TypeScript CLI (`cranefilm`): `init`, `sync`, `verify`, `doctor`, `impact`, `deviation`, `research`, `ref`, `export-obsidian`, `verify-obsidian`, `clean-view`, `rebuild-view`, `mcp-context`, `mcp-server`, `new-pack`, `libtv`, `dreamina`, `content`, `media` (`ingest`, `import-batch`, `mark-generated`, `prune`), top-level media lifecycle commands (`media-list`, `backup-media`, `verify-media-backup`, `restore-media-backup`, `check-media-references`), `roughcut`, and `review` (`baseline-init`, `push`, `annotations`).
- `apps/desktop/` — Electron + React Director Desktop Workbench (`cranefilm-desktop`) covering Step 1–7 editing, Darkroom media picking, Step 6 rough-cut sequence assembly with 3-lane multi-track audio (`Dubbing / BGM / SFX`) & local LGPL FFmpeg mixing/export, centralized external AI review (`#/review`), bundled zero-install MCP launcher, and 6-language UI (`zh-CN` / `zh-TW` / `en` / `ja` / `fr` / `es`).
- `docs/` — Bilingual VitePress documentation site (`docs/en/`, `docs/zh/`) + this context-engineering directory.
- `examples/` — Public example creative projects (`官方示例-云上早市/` is verified in CI; plus `libtv/` adapter reference samples).
- `scaffolds/workflow-pack/` — Starter scaffold for authoring new workflow packs.

`[CraneFilm-Specific]` This repository is **not a creative project**. Creative projects are initialized outside this repository via `cranefilm init` (see `docs/en/quickstart/beginner-agent-init.md`). Never create Step folders or run `init` inside the tool repository.

## 2. Dual-Repo Model & Source-of-Truth Layers `[CraneFilm-Specific]`

Plainly put: this repository is the **workshop** (only edited when maintaining CraneFilm itself); every film is an independent **creative project directory** created elsewhere via `init`.

| Layer | Location | Role |
| --- | --- | --- |
| Canonical pack | `packs/official-ai-video/` | Sole authoritative source for rules, templates, skills, quality gates, and checks |
| Project manuscript files | `00_前期研究/` through `07_发布物料/` (`02_世界设定/<类别>/<对象名>/`, `03_分镜与镜头/` as Step 3–5 single text source) | Authoritative creative source of truth (`project-step-files`) |
| IDE runtime mirrors | `.codex/`, `.cursor/`, `.claude/`, `.trae/`, `.agents/skills/`, plus 4 managed host pointers | Generated runtime surfaces via `sync`; **never a second rule source** (`WORKFLOW_OVERVIEW.md` §2.4) |
| Desktop & review runtime state | `.cranefilm/` (`review-baseline/`, `review-queue/`, `review-annotations.json`, `shot-overrides.json`, `sequence.json`, `references.json`, `dreamina-bindings.json`) + managed `文档/智能体工作区/待返修批注.md` | Gitignored runtime & external-AI review state; **never a second manuscript source** |
| Obsidian view layer | `_views/obsidian/` | Generated read/review vault projection; **not a source of truth**; open this folder in Obsidian |
| LibTV execution state | `.libtv/` | Gitignored local execution state; **not a source of truth** |
| Process media | `02_世界设定/<角色|场景|道具|风格>/<主对象名>/`, `04_关键帧生成/<场>/<组>/<镜>/`, `05_视频生成/<场>/<组>/<镜>/`, `05_视频生成/_衔接帧/` (no `_媒体/` wrapper since D64) | Gitignored working images/videos stored next to the entity/shot that uses them |
| Final exports & rough-cut packs | `outputs/` (and `<project>/导出/`) | Step 6 final exports and rough-cut media packs only; gitignored |
| Host agent surfaces | `SOUL.md`, `USER.md`, `memory/` (Cherry Studio, etc.) | Preserved host files; never treated as project source of truth |

Dual-layer skills: `packs/official-ai-video/skills-longform/*.md` is the longform content source; `packs/official-ai-video/skills/<skill>/SKILL.md` is the packaged bundle. Longform takes precedence (`workflow-spec.md` §2.1).

## 3. Lifecycle Summary

Maintain canonical pack, CLI, and Desktop -> create an external film project via `cranefilm init` -> execute Steps 0–7 ([02-workflow-map.md](./02-workflow-map.md)) -> verify, review, and produce via Desktop, CLI, MCP, Obsidian, Dreamina, or LibTV -> feed proven lessons back into the canonical pack.

## 4. Generated Artifacts & Uncommitted Paths `[CraneFilm-Specific]`

Per root `.gitignore` and project `.gitignore`:

- Build outputs: `node_modules/`, `dist/`, `out/`, `docs/.vitepress/cache|dist/`, `coverage/`.
- Scratch/temp: `tmp/`, `.tmp/`, `temp/`, `*.log`.
- Project local surfaces: `_views/`, `.obsidian/`, `.libtv/`, `.cranefilm/`, `.avw/`, media extensions under `02_世界设定/`, `04_关键帧生成/`, `05_视频生成/`, `outputs/`, `SOUL.md`, `USER.md`, `memory/`. `content assemble` never deletes or overwrites media files.
- Research raw captures: raw downloads, media dumps, un-anonymized comments, browser profiles, cookies (Step 0 boundary).
- Local planning & scratch docs live in gitignored directories (see root `.gitignore` for the full ignore list).

Canonical vs. Example: `packs/` is the specification; `examples/官方示例-云上早市` is a CI-verified example fixture checked by `pnpm example:verify`.

## 5. Modification Boundaries

### 5.1 Tool Repository Boundaries `[Universal]`

1. After editing rules, templates, indexes, model policies, skills, or quality gates, keep runtime mirrors consistent (`workflow-spec.md` §10).
2. Always update both `skills-longform/*.md` and `skills/<skill>/SKILL.md` together (`quality-gates.md` §1.1).
3. Never hardcode project-specific IDs, scene names, or one-off statistics into canonical pack rules.
4. Use relative links only — never absolute paths, drive letters, `file://`, or IDE URIs (`quality-gates.md` §7).
5. Files inside `docs/` must **never** use Markdown links to targets outside `docs/` (VitePress dead-link check fails); use backtick repo-root relative paths instead. `[CraneFilm-Specific]`

### 5.2 Creative Project Boundaries `[CraneFilm-Specific]`

1. Keep Step 3 and Step 4 frame-aligned, keep Step 4/5 contracts intact, default to enhanced flow, and use relative links only.
2. Downstream steps must never invent facts contradicting upstream steps; fix upstream errors at the source (`workflow-spec.md` §3).
3. Never leak internal codenames or lazy "see above" inheritance into external delivery prose (`quality-gates.md` §1).
4. Adapters (Obsidian / LibTV / Dreamina / MCP / IDEs) never create a second workflow or bypass Step 3/4 alignment (`docs/en/contributors/adapter-boundaries.md`).
5. **Desktop readonly onboarding exception**: In Desktop `readonly` mode, mutations to existing projects are blocked, while initializing a brand-new project in an empty folder (`POST /api/project/create`) is deliberately allowed as an onboarding exception.

## 6. Mandatory User Confirmation Points `[Universal]`

1. **Credit-spending operations**: any image/video generation or real LibTV / Dreamina execution. All five credit-spending LibTV commands (`libtv apply`, `libtv refine`, `libtv node create --run`, `libtv node --run`, and `libtv group create --run`) require explicit `--allow-generation`. Note: `~/.libtv/credentials.json` (overridable via `LIBTV_CONFIG_DIR`) is machine-global; CLI prints a credential-source notice to stderr before real calls (silent under `--mock`).
2. **Destructive operations**: `export-obsidian --force`, non-dry-run `clean-view`, deleting/resetting/overwriting user files.
3. **Editing completed steps**: run impact analysis first and report results before editing (`docs/en/workflow/impact-analysis.md`).
4. **Deviations / relaxed defaults**: writing `deviations.yaml` or relaxing Step 5 duration/model caps.
5. **Git commit / push**: never commit or push without explicit user request.
6. **Reversing validator authority**: templates and docs obey validator contracts; relaxing a validator to accommodate a template requires confirmation.

## 7. Hard-Gate Quick Check (`WORKFLOW_OVERVIEW.md` §7 & `quality-gates.md`)

- Internal codenames in delivery text or headings -> Hard failure.
- Psychological terms, director commentary, context dependencies, or template leftovers in Step 4 -> Hard failure.
- Two incompatible visual states mixed in one Step 4 keyframe block -> Hard failure.
- Drift across Step 3 tables, Step 3 shot/segment files, and Step 4/5 master sheets -> Hard failure.
- Lazy inheritance replacing visible facts -> Hard failure.
- One-off statistics written into canonical rules -> Hard failure.

## 8. Supported Generation Platforms (`SUPPORTED_PLATFORMS`, 13 Values)

`SUPPORTED_PLATFORMS` enumerates 13 values: `openai`, `gpt-image-2`, `dreamina`, `veo`, `runway`, `luma`, `minimax`, `seedance`, `midjourney`, `libtv`, `nanobanana`, `gpt-image`, `none` (terminology in `packs/official-ai-video/workflow/workflow-spec.md` §5). `gpt-image-2` executes via LibTV (`lib-image-2`); `dreamina` connects to Dreamina Canvas (`dreamina-canvas`) for image generation and Seedance video (`packs/official-ai-video/workflow/indexes/platform-dreamina-canvas.md`); `midjourney` is config-registered for official platform runs; `none` explicitly skips a default stage platform. Default video model is Seedance (`2.0` omni-reference, configurable to `Seedance 2.5`). Do not invent unlisted platform IDs. `[CraneFilm-Specific]`
