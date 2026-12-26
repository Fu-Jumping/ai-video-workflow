# Changelog

All notable changes to **CraneFilm** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Versioning Note:** Historical CLI & workflow-pack milestones (`0.1.0` → `0.3.0`) were tracked before the Desktop workbench joined the monorepo. The Desktop application ships its first public Windows x64 release as **Desktop `v0.1.0`** under the current `Unreleased` consolidation line.

---

## [Unreleased]

### Added

#### Open-Source Governance, Bilingual Docs & Contributor Skills
- Completed root open-source governance suite: full copyright notice in `LICENSE`, bilingual `CONTRIBUTING.md` & `CONTRIBUTING.zh-CN.md`, bilingual `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), four-surface `SECURITY.md`, comprehensive `THIRD-PARTY-NOTICES.md`, and structured `CHANGELOG.md`.
- Added GitHub community automation & templates under `.github/`: 4 bilingual Issue Forms (`0_bug_report.yml`, `1_feature_request.yml`, `2_pack_or_adapter_proposal.yml`, `3_docs_feedback.yml`) + `config.yml`, 6-section `PULL_REQUEST_TEMPLATE.md`, `CODEOWNERS`, `labeler.yml`, `dependabot.yml`, and `workflows/docs-pages.yml` for VitePress GitHub Pages deployment.
- Added repository-internal open-source contributor skills under `.github/skills/` (`README.md`, `contrib-create-pr`, `contrib-create-issue`, `contrib-docs-sync`, `contrib-public-release-audit`, `contrib-author-pack`), physically isolated from user film-production skills in `packs/official-ai-video/skills/`.
- Added `scripts/check-bilingual-docs.mjs` (`pnpm docs:check-bilingual`) enforcing 1:1 EN/ZH parity across `README`, `CONTRIBUTING`, and `docs/en/**` ↔ `docs/zh/**`, zero symlinks, and valid `.github/skills/*/SKILL.md` YAML frontmatter; wired into `.github/workflows/ci.yml`.
- Upgraded `scripts/audit-public-release.mjs` to register all new public visual assets (`REGISTERED_ASSETS`) and resolve VitePress `docs/public/` root-relative paths cleanly under `PUB-06`.
- Adopted **D68** English-only Conventional Commits policy across repository commits and PR titles, enforced by `.github/workflows/pr-title.yml`.
- Completed the **D69** brand rename to **CraneFilm** (`cranefilm`) and migrated project local runtime state to `.cranefilm/` (retaining read/detection fallback for legacy `.avw/` projects).
- Added root `pnpm typecheck` and split Desktop TypeScript environment configs (`tsconfig.node.json`, `tsconfig.web.json`, `tsconfig.tests.json`) alongside Docs `docs/tsconfig.json`, wired into CI.

#### External AI Collaboration Ecosystem (11 Clients, Zero-Install MCP & Centralized Review)
- Introduced universal open-standard `.agents/skills/` (9 workflow skills) plus 4 lightweight host pointers (`.windsurfrules`, `.clinerules`, `GEMINI.md`, `.github/copilot-instructions.md`) and 1-click MCP configuration inside Desktop **Project Settings → External AI Collaboration** covering **11 external AI clients** (Cursor, Claude Code, Codex, Trae, Antigravity, Windsurf, Cline, Gemini CLI, VS Code Copilot, OpenCode, Cherry Studio).
- Shipped bundled zero-install MCP STDIO entry (`mcp-entry.mjs`) alongside global CLI MCP mode, expanding MCP capabilities to **13 tools** (12 read-only inspection tools including `analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, `get_dreamina_status`, plus 1 controlled `review_push` tool), **12 static read-only resources + 3 dynamic resource templates**, and **6 workflow prompts** with path sanitization and bad-config fault tolerance.
- Built centralized external-AI review (`#/review`) with field-level red/green diffs, dual disk/baseline preview, per-file field-level partial keep/revert, structured revision tickets (`ANN-xxx`) with CLI/MCP/Desktop resolution sync, automatic review batch summarization and paged history archival (D65), cross-process two-level ordered project file locking, live dual-screen file watching, and bidirectional visibility for manually locked prompts in `.cranefilm/shot-overrides.json`.
- Added `--json` structured output across core CLI commands and eliminated interactive hang risks in non-TTY environments.

#### Asset Ingestion, Provenance Tracking & Dreamina Cross-Client Sharing
- Added `ref ingest` for one-click ingestion of external documents, images, and clips into `assets/library/` with SHA-256 deduplication, cross-client reference index, and editable provenance metadata.
- Added `media ingest` and `media prune` (`--dry-run` + explicit confirmation) with full provenance tracking (source platform, model, prompt, note) while keeping review selection strictly human-only.
- Added local cross-client Dreamina canvas & reference-image fingerprint sharing via strict-whitelist `.cranefilm/dreamina-bindings.json` (zero credentials persisted) with real-time file watching.

#### Director Desktop Workbench V6 & Local LGPL FFmpeg Delivery (`Desktop v0.1.0`)
- Shipped the **CraneFilm V6** Electron director workbench with 6-language UI switching (`zh-CN`, `zh-TW`, `en`, `ja`, `fr`, `es`), covering Steps 1–7, visual world settings, storyboard tree, darkroom media picking, rough-cut timeline sequencing, centralized external-AI review (`#/review`), and delivery export (local MP4 with multi-track audio & CJK subtitles, Jianying native drafts, OTIO / FCP7XML).
- Added Step 6 3-lane multi-track audio timeline (**Dubbing**, **BGM**, **SFX**) with project-local `assets/library/audio/` SHA-256 audio library, real-time Web Audio mixing synced to A/B playback, and pure-LGPL FFmpeg multi-track audio mixing (`atrim`, `asetpts`, `afade`, `adelay`, `alimiter`, `aloop`, `tpad`) alongside Jianying / OTIO / FCP7XML audio export.
- Added agile direct-to-video & keyframe flexibility (`workflow.profile: agile`, `keyframe_mode: on_demand` / per-shot toggles) while preserving canonical storyboard alignment.
- Added Reference Library Safe-Trash drawer with 30-day soft-delete retention under `.cranefilm/trash/`, one-click restore, and explicit permanent purge.
- Completed pure-LGPL **FFmpeg 7.1.1** shared-library Windows x64 CI build pipeline (`.github/workflows/build-ffmpeg-lgpl.yml`) with Cisco OpenH264 `2.6.0`, Noto Sans CJK SC (`SIL OFL-1.1`), standalone MP4 + Chinese ASS subtitle smoke testing, strict packaging compliance audit (`--require-ffmpeg-binaries`), zero-elevation NSIS per-user installer packaging, `SHA256SUMS.txt`, matching `ffmpeg-7.1.1.tar.xz` source tarball archival, and draft-only GitHub Release staging.

#### D64 Unified Directory Contract & Safety Gates
- Adopted the **D64** unified directory contract: per-entity folders under `02_世界设定/` with auto-generated `00_设定总表.md`, unified `03_分镜与镜头/` scene/group/shot/storyboard tree, and read-only auto-assembled top-level prompt sheets (`04_关键帧生成/00_图片发片提示词总单.md` and `05_视频生成/00_视频发片提示词总单.md`).
- Hardened LibTV safety gates: `--allow-generation` required before real runs (`apply`, `refine`, `node create --run`, `node --run`, `group create --run`), explicit `--yes` / TTY confirmation for `libtv project delete`, masked credential-source stderr notices before live API calls, and loud failure when `libtv project list` receives malformed responses.
- Added a tool-repository guard to `new-pack` (`--allow-in-tool-repo` escape hatch) and moved `init` static target validation ahead of interactive prompts.

### Changed

- Fixed Desktop in-app update feed URL (`DEFAULT_UPDATE_FEED_URL`) to point to `Fu-Jumping/cranefilm/releases/latest` with HTTPS-only and redirect-rejection hardening.
- Upgraded GitHub Actions workflows (`ci.yml` and `build-ffmpeg-lgpl.yml`) to Node 24-native major versions (`actions/checkout@v7`, `actions/setup-node@v7`, `pnpm/action-setup@v6`, `actions/upload-artifact@v7`).
- Slimmed newly generated shared agent workspace docs to two focused files (`入口说明.md` and `边界与交接.md`) while retaining compatibility for legacy 6-file projects.
- Added a read-only `## 媒体预览` section in generated Step 4/5 execution sheets, priority unreviewed-candidate sections in Obsidian media overview, and frozen candidate directory tracking across shot-group renames.

### Fixed

- Resolved all 10 issues discovered in isolated end-to-end testing (`I-01` through `I-10`) plus multi-round independent cold-review P0/P1/P2 findings across CLI, Desktop, Obsidian projection, and MCP.
- Unified CommonMark multi-backtick inline-code stripping in both `verify` and `verify-obsidian` to eliminate false-positive link and placeholder warnings.
- Normalized cross-platform backslash handling in Jianying draft path generation.
- Extended Step 5 forbidden image-platform-parameter scanning to cover all Step 5 files, including shot-group templates without an explicit shot ID.

---

## [0.3.0]

### Added

- Added read-only **Obsidian vault projection** for the official AI video workflow (`export-obsidian`, `verify-obsidian`).
- Added safe incremental export with `Projection Manifest.json` and generated-file hash protection.
- Added Graph-friendly internal links, Obsidian Bases, JSON Canvas navigation, immersive single-shot review pages, and per-shot review canvases.
- Added project-level and shot-level Agent Handoff pages for copy-ready source editing context.
- Added optional `--include-obsidian-ui` Bookmarks and Workspace suggestions without overwriting user `.obsidian` files.
- Added `pnpm example:obsidian:ui` for real-vault QA of the optional opening experience.

---

## [0.2.0]

### Notes

- Internal milestone tracked via `docs/en/contributors/roadmap-v0.2.md` and gated by `pnpm verify:v0.2`; never published as a standalone tag and consolidated into the `0.3.0` Obsidian projection and adapter milestone above.

---

## [0.1.0]

### Added

- First-stage refactor from the internal prototype into the `cranefilm` open repository.
- Added the `official-ai-video` workflow pack, CLI scaffold, VitePress documentation site scaffold, and initial verification rules.
