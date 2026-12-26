# 03 Step Contracts

One contract section per active workflow step plus Desktop cross-step file and security contracts. **This document is a map, not a second specification**: complete rule text lives in `packs/official-ai-video/workflow/workflow-spec.md` and `packs/official-ai-video/workflow/quality-gates.md`. Step-by-step user guides live in [../en/workflow/step-00-research.md](../en/workflow/step-00-research.md) through [../en/workflow/step-07-publish-materials.md](../en/workflow/step-07-publish-materials.md).

Verification commands use `cranefilm <cmd> --project <path>` (equivalent to `node apps/cli/dist/index.js <cmd>` after `pnpm build`). `verify --step N` validates a project currently at Step N.

---

## Step 0: Research (Skill: `film-researcher`)

- **Goal**: Build a source-traceable research archive (overview, source index, excerpt cards, theme synthesis, creative brief).
- **Upstream inputs**: Real-world topics, articles, interviews, historical material, anonymized comment samples, visual references.
- **Readable scope**: All of `00_前期研究/` and local materials managed via `research ingest` / `research inbox`.
- **Outputs**: `00_前期研究/00_研究总览.md`, `01_资料索引.md`, `02_摘录卡片.md`, `03_主题归纳.md`, `04_创作简报.md`, and source cards `SRC-xxxx` (`metadata.json`, `source-card.md`, anonymized `comment-sample.md`).
- **Structural constraints**: Tag real-world facts with `SRC-xxxx`; separate verified facts, reasonable inferences, and creative adaptations; never store cookies, tokens, credentials, phone numbers, DMs, or browser login state.
- **Human review gate**: Fact/inference/adaptation boundaries and adaptation limits in the creative brief.
- **Change propagation**: Update source cards and index -> check whether Step 1 story kernel facts drifted.
- **Downstream**: Step 1 inherits only sourced facts and declared boundaries from `04_创作简报.md`.
- **Verification**: `verify --step 0`; `research inbox --project <path>`.
- **Common failures**: Unsourced claims presented as facts; privacy/auth leaks; drafting scripts prematurely.
- **Forbidden**: Promoting inferences into confirmed Step 1 facts; tracking raw captures/media in Git or Obsidian projections.
- **Desktop extension (D58/D59/D67)**: External reference images/videos ingest into `assets/library/references/`; reference documents ingest into `00_前期研究/_资料库/SRC-xxxx/` (when Step 0 is enabled) or `assets/library/docs/DOC-xxxx/` (when Step 0 is disabled), synced via `.cranefilm/references.json`.

## Step 1: Concept & Script (Skill: `film-planner`)

- **Goal**: Establish story, visual, and production baselines.
- **Upstream inputs**: User intent plus `00_前期研究/04_创作简报.md` (when Step 0 is enabled).
- **Outputs**: `01_概念策划/00_决策记录.md` (Step 1 decision log), `01_概念策划/故事内核.md` (including asset list: characters, locations, anchors, color discipline, disambiguation criteria), original script, and baseline constraints.
- **Structural constraints**: Complete the decision interview (`00_决策记录.md`) before drafting; do not write story kernel or script prose until P0 decisions are confirmed or delegated; mark unconfirmed items with `[assumption]`. Never jump ahead to settings, storyboards, prompts, or execution sheets.
- **Human review gate**: Confirmation of all P0 decisions, story kernel, and structural anchors.
- **Change propagation**: Propagate across Steps 2–6 ([02-workflow-map.md](./02-workflow-map.md) §4); report impact analysis before editing.
- **Verification**: `verify --step 1`.
- **Forbidden**: Contradicting confirmed Step 0 facts.

## Step 2: World Settings (Skill: `film-setter`)

- **Goal**: Build reusable character, scene, prop, and style visual masters and consistency anchors.
- **Upstream inputs**: Step 1 outputs.
- **Outputs (D64 single-entity folders)**: `02_世界设定/00_设定总表.md` (auto-generated read-only index via `content assemble`) + `02_世界设定/<角色|场景|道具|风格>/<对象名>/00_<对象名>.md`.
- **Structural constraints**: Single-entity files use `# <对象名>` H1 headings with stable IDs (`chr-`, `scn-`, `prop-`, `sty-`); child states/angles use `## 状态：<名称>` / `## 角度：<名称>` (`sta-`, `ang-`). Primary characters declare `主角色：是` + `@<角色名>三视图`; special scenes declare `@<场景名>场景图`. Store all reference and variant images directly inside `02_世界设定/<类别>/<主对象名>/` (no `_媒体/` subfolder).
- **Human review gate**: Alignment with Step 1 asset list and anchor choices.
- **Change propagation**: Replacing characters/settings requires auditing Step 3 asset requirements and Step 4/5 `@` references ([../en/workflow/impact-analysis.md](../en/workflow/impact-analysis.md)).
- **Verification**: `verify --step 2`.
- **Forbidden**: Splitting shots or authoring final generation prompts; hand-editing `00_设定总表.md`.
- **Desktop extension (D54–D67)**: Inline references use dual-format `[@DisplayName](ref:entityId)` across all 6 entity categories (clickable pills in Desktop, ID-safe renames, `[[DisplayName]]` in Obsidian, stripped `(ref:...)` before prompt submission). User-supplied images can be set directly as master looks (`accepted`, 0 credits) after magic-byte and `sha256` verification, with 6 reference intent tags, 3 strength levels, and non-destructive crops under `.cranefilm/cache/crops/`.

## Step 3: Storyboard & Shots (Skill: `film-storyboarder`)

- **Goal**: Human-readable shot structure and single manuscript source of truth for Steps 3–5.
- **Upstream inputs**: Step 1 + Step 2.
- **Outputs (D64 `03_分镜与镜头/`)**: `00_镜头总表.md`, `01_分镜总表.md`, `场-XXX_<场名>/00_场总览.md`, `镜头组-XXX_<组名>/00_镜头组总览.md`, `镜头-NNN_<镜头短标题>/00_镜头-NNN[_短标题].md` (including read-only `<!-- avw:auto:start name=完整视频提示词预览 -->`), and `分镜-NN.md` (segment prose + keyframe blocks + video prompt snippet). Optional `workflow.single_file_shot: true` single-file shot mode is also supported.
- **Structural constraints**: Globally unique `镜头-NNN` IDs (folder short titles may change without losing identity); 1–6 consecutive segments per shot; shot-scoped continuous `#### 关键帧 NN` headings (capped at `min(4, max(segments, 1))`); segment durations 1–30s integer seconds with shot total within `platforms.video.max_shot_seconds` (15s default / 30s standard creative cap / up to 120s explicit config); explicit frame-level mappings for multi-frame shots; required `@` reference assets listed.
- **Verification**: `verify --step 3` (interim Step 4 missing-link warnings are expected before Step 4 exists; see [../en/quickstart/verify-and-iterate.md](../en/quickstart/verify-and-iterate.md)).
- **Forbidden**: Psychological essays replacing shootable visual facts; internal codenames in delivery tables; stripping `(ref:...)` IDs.

## Step 4: Keyframes (Skill: `film-image-prompter`)

- **Goal**: Self-contained single-frame image prompts for image models.
- **Upstream inputs**: Step 2 + Step 3.
- **Outputs (D64 top-level read-only master sheet)**: `04_关键帧生成/00_图片发片提示词总单.md` (auto-assembled from `03_分镜与镜头/` + read-only `.cranefilm/shot-overrides.json`; no per-shot `.md` files). Process keyframe images live directly in symmetric shot folders `04_关键帧生成/<场>/<镜头组>/<镜头>/` (no `_媒体/`).
- **File contract (3 required blocks)**: `快速导读`, `中文完整版本`, and `可复制提示词` (both full versions describe one stable visual state and end with `避免:`), carrying all Step 3 declared reference assets. Platform parameters live in `## 平台执行参数`:
  - `midjourney`: `--v 8.2`, `--ar`, `--style raw`, English copyable prompt <= 1024 chars, no `--cref`/`--cw`/`--q`/`::`, `--stylize` 0–1000.
  - `gpt-image-2`: `平台：gpt-image-2` and `LibTV 模型：lib-image-2`, natural-language Chinese copyable prompt, no Midjourney flags.
  - `dreamina`: Dreamina Canvas parameters and Chinese natural-language copyable prompt.
- **Verification**: `verify --step 4`. Keyframe gating follows `workflow.keyframe_mode` (`all` / `on_demand` / `skip`).
- **Forbidden**: Hand-editing `00_图片发片提示词总单.md`; mixing two incompatible states; lazy "same as above" inheritance; leaking secrets or local paths.

## Step 5: Video Generation (Skill: `film-video-prompter`)

- **Goal**: Continuous shot action chains for video models (1 shot = 1 core action chain).
- **Upstream inputs**: Step 3 + Step 4 (plus Step 2 as needed).
- **Outputs (D64 top-level read-only master sheet)**: `05_视频生成/00_视频发片提示词总单.md` (assembled from `03_分镜与镜头/` + read-only `.cranefilm/shot-overrides.json`; matches `00_镜头-NNN.md` preview verbatim unless overridden). Shot videos live in `05_视频生成/<场>/<镜头组>/<镜头>/`; tail continuity frames live in `05_视频生成/_衔接帧/` (`@名称衔接帧`); no `_媒体/`.
- **File contract (5 required blocks)**: `元信息`, `可复制提示词`, `负面约束`, `平台执行设置`, `参考素材映射` (`workflow-spec.md` §3.2). Explicit "no music, no subtitles" (`无配乐` / `无字幕`) required by default; segment count matches Step 3 (max 6); no image-model flags (`--v 8.2`, `--ar`, `--style raw`, `--stylize`).
- **Verification**: `verify --step 5`; `libtv verify-order --project <path>` for LibTV projects.
- **Forbidden**: Hand-editing `00_视频发片提示词总单.md`; omitting inherited `@` references; storing credentials or local paths.

## Step 6: Execution Plan & Sequence Export (Skill: `film-producer`)

- **Goal**: CLI human execution control plane (`06_执行计划/00_执行计划.md`, `01_图片执行计划.md`, `02_视频执行计划.md`, auto-generated `03_剪映后期剪辑清单.md`) + Desktop sequence rough-cut, multi-track audio mixing, & export workbench (zero video transitions, 24fps default, aligned with `project.config.yaml`).
- **Desktop rough-cut toggle (D60)**: `workflow.rough_cut.enabled` (default `false`) toggles the built-in rough-cut sequence timeline & A/B player per project; sequence data persists in `.cranefilm/sequence.json` (`schemaVersion: 2`, `usageId` multi-use video clips, bilingual subtitles, backward-compatible `audioTracksExtension`, 60-step unified undo/redo).
- **Multi-track audio (`dubbing` / `bgm` / `sfx`)**:
  - **Portable project-local audio library**: imported audio files (`.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, `.flac`) are magic-byte validated, size-capped at 100 MB, SHA-256 deduplicated, atomically stored under `assets/library/audio/` (referenced strictly via POSIX relative paths; zero absolute host paths persisted), and deleted only via safe trash.
  - **Schema & real-time preview**: backward-compatible `schemaVersion: 2` `audioTracksExtension` stores optional per-clip fields (`kind`, `relativePath`, `startSeconds`, `endSeconds`, `trimStartSeconds`, `sourceDurationSeconds`, `volume` 0..2, `muted`, `fadeInSeconds`/`fadeOutSeconds` 0..30, `loop`, `label`). Desktop provides a 3-lane horizontal audio timeline (`dubbing` / `bgm` / `sfx`) with lane Mute/Solo, pointer drag/trim, inspector, and real-time multi-track Web Audio (`AudioContext` + `GainNode` with `HTMLAudioElement` fallback) playback synced with the A/B video player.
  - **Non-blocking audio preflight**: missing, unreadable, unbound, or zero-duration audio clips surface non-blocking warnings and are skipped cleanly during export without blocking video delivery.
- **Three zero-transition export routes (to `<project>/导出/` snapshots)**:
  1. Cross-platform edit pack (`.otio` with Audio `Track.1` lanes + FCP 7 XML `<audio>` tracks + `音频素材/` staged audio media + bilingual `.srt`/`.ass` + numbered video media + manifest/instructions).
  2. Direct MP4 via bundled pure-LGPL shared FFmpeg (`h264_mf` hardware accel / `libopenh264` fallback + bundled open-source CJK fonts; multi-track `filter_complex` audio mixing with `atrim`/`afade`/`volume`/`adelay`/`amix`/`alimiter` over ASCII-staged audio inputs; optional external FFmpeg path in Settings).
  3. Optional Windows Jianying/CapCut draft export (including `materials.audios`, `materials.audio_fades`, deduplicated `materials/audio/` copies, and `type: "audio"` tracks with bounded loop tiling and overlap sub-tracks).
- **Verification**: Full `verify`; `deviation list`.
- **Forbidden**: Rewriting upstream creative prose or silently altering Step 5 model specs.

## Step 7: Publish Materials (Skill: `film-publisher`)

- **Goal**: Platform-ready publish copy and cover crops derived purely from Step 1 + Step 3 (read-only; strictly decoupled from Step 6 `.cranefilm/sequence.json`).
- **Outputs**: `07_发布物料/00_发布总表.md`, `01_标题.md`, `02_简介正文.md`, `03_话题标签.md`, `04_封面文案.md`, plus `07_发布物料/封面素材/` (`master-16x9.png`, `master-3x4.png`, `cover-{16x9,3x4,4x3,6x7}.png`, with crop coordinates recorded in `04_封面文案.md`).
- **Structural constraints**: `来源亮点`, platform subsections (`## <Platform>`, Douyin & Kuaishou split as independent switches), trailing `避免:`, and internal-ID leak scanning (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`/`shot-`/`group-`/`scene-`/`seg-`).
- **Verification**: Full `verify`.

---

## Desktop Cross-Step Contracts & Runtime Boundaries (Approved: C-01–C-28, D59–D69)

All ratified contracts are tracked in [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md):

1. **Project Config & Clean Format (`C-01`–`C-05`, `D62`, `D63`)**: `project.config.yaml` uses `formatVersion: 1`, `minAppVersion: "0.1.0"`, optional `workflow.profile` (`standard` | `agile`), `workflow.keyframe_mode` (`all` | `on_demand` | `skip`), `workflow.rough_cut.enabled`, and `ide`. All pre-public versions stay at `0.1.0`.
2. **Visible Library & Freestyle Sandbox (`C-06`–`C-09`, `D59`, `D67`)**: `assets/library/references/` (images/videos, SHA-256 deduplicated), `assets/library/audio/` (project-local audio assets `.mp3`/`.wav`/`.m4a`/`.aac`/`.ogg`/`.flac`, magic-byte validated, SHA-256 deduplicated), `assets/library/docs/DOC-xxxx/` (reference docs when Step 0 is off), and `assets/library/drafts/` (freestyle generations). Strict relative POSIX paths only; atomic file writes (`tmp` -> verify -> `fsync` -> `rename`).
3. **Single Hidden State Directory `.cranefilm/` (`C-10`–`C-16`, `D60`, `D61`, `D64`, `D65`, `D66`, `D67`, `D69`)**:
   - `.cranefilm/project.lock` — single-instance heartbeat lock.
   - `.cranefilm/.write.lock` (Level 1) -> `.cranefilm/.review.lock` (Level 2) — cross-process strict ordered locking (`apps/cli/src/lib/project-file-lock.ts`).
   - `.cranefilm/review-baseline/`, `.cranefilm/review-queue/<batch-id>.json` (+ `archive/<YYYY-MM>/`), `.cranefilm/review-annotations.json` (+ managed projection `文档/智能体工作区/待返修批注.md`).
   - `.cranefilm/shot-overrides.json` — Desktop per-shot overrides & manual prompt locks (read-only to CLI `content assemble`; never edited by external agents).
   - `.cranefilm/sequence.json`, `.cranefilm/media-review.json`, `.cranefilm/tasks.jsonl`, `.cranefilm/references.json`, `.cranefilm/dreamina-bindings.json` (zero credentials/tokens/signed URLs permitted), `.cranefilm/cache/`, `.cranefilm/session-events.jsonl`.
   - Retired in `D66`: legacy V5 `.cranefilm/external-refs.json` and `/api/project/external-refs*`; absolute-path leak prevention remains active in `external-path-leak.ts` and CLI `verify.ts`.
4. **Electron Security, Packaging & Zero-Install MCP (`C-21`–`C-28`, `D65`, `D66`, `D67`, `D69`)**:
   - `preload.cjs` with `sandbox: true`, strict **9-key** preload surface (including read-only `onProjectFilesChanged`), `will-navigate` whitelist, `avw-media://project/<rel>` streaming protocol with `realpath` containment, OS `safeStorage` encryption for LibTV secrets, and `providerFetch` SSRF guards.
   - Bundled zero-install stdio MCP entry `out/main/mcp-entry.mjs` (`asarUnpack: ["out/main/**"]`) invoked via `ELECTRON_RUN_AS_NODE=1`.
   - MCP server exposes **13 tools** (12 `readOnly: true` + `review_push`), **12 static resources** (`cranefilm://...`), **3 resource templates**, and **6 prompts** — zero startup scan, zero writes on read paths, full path & query-param redaction.
   - Open-standard `.agents/skills/` (9 official skills) + 4 managed host pointers (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) + 11-client one-click MCP config in Desktop.
   - Local app settings (`settings.json` in OS app data, never inside projects) include `writeMode`, `themeMode`, `localeMode` (`"system" | "zh-CN" | "zh-TW" | "en" | "ja" | "fr" | "es"`, D69), `externalFfmpegPath`, `defaultWorkspaceDir`, and optional `generationExtension` (`enabled: false` by default).
   - Pure-LGPL bundled FFmpeg + `packaging-audit` + `pnpm audit:public-release:strict` release gate (`PUB-01`–`PUB-07`).

---

## Cross-Step Hard Reminders

1. Step 3/4/5 layers must point to the exact same visual state (`[CraneFilm-Specific]`).
2. Reference tokens support `@xx三视图`, `@xx场景图`, and entity-ID references (`sta-`, `ang-`, `prop-`, `sty-`) (`[CraneFilm-Specific]`).
3. Passing `verify` does **not** guarantee creative quality — psychological phrasing, director commentary, lazy inheritance, shortened prompts, and semantic fidelity still require human/agent review (`quality-gates.md` §1.3) (`[Universal]`).
