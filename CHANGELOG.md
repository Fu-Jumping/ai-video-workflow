# Changelog

## Unreleased

### Desktop v0.1.0 (First Public Windows x64 Release)

- Shipped the AVW Desktop V6 director workbench covering Steps 1–7, media review, rough-cut sequencing, delivery export, and centralized external-AI review (`#/review`).
- Added agile direct-to-video & keyframe flexibility: skip reference keyframes project-wide or toggle per shot between direct-to-video and keyframe-assisted generation while keeping canonical storyboard sync intact.
- Completed pure-LGPL FFmpeg 7.1.1 shared library Windows CI build pipeline with standalone MP4 + Chinese ASS subtitle smoke testing, strict packaging compliance audit (`--require-ffmpeg-binaries`), NSIS per-user installer packaging, `SHA256SUMS.txt`, matching `ffmpeg-7.1.1.tar.xz` source tarball archival, and draft-only GitHub Release staging.
- Fixed the desktop in-app update feed URL (`DEFAULT_UPDATE_FEED_URL`) to point to `Fu-Jumping/ai-video-workflow/releases/latest` instead of the legacy placeholder repo.
- Upgraded GitHub Actions workflows (`ci.yml` and `build-ffmpeg-lgpl.yml`) to Node 24-native major versions (`actions/checkout@v7`, `actions/setup-node@v7`, `pnpm/action-setup@v6`, `actions/upload-artifact@v7`) and removed the duplicate `pnpm` version specifier that conflicted with `packageManager`.
- Added Desktop `v0.1.0` Windows x64 download and installation sections to `README.zh-CN.md` and `README.md`.

### Earlier Unreleased Changes

- Added a confirmation gate for `libtv project delete`: non-interactive runs require an explicit `--yes`, TTY runs get a confirm prompt (default false).
- Added a stderr credential-source notice (environment variable or credentials file path with a masked account identity) before any real LibTV backend call; `--mock` stays silent.
- Added a `--allow-generation` hard gate to `libtv node create --run`, the default `libtv node [node] --run` usage, and `libtv group create --run`, matching the refine gate.
- Added a tool-repository guard to `new-pack` with an explicit `--allow-in-tool-repo` escape hatch for official pack development.
- Moved init static target checks (name safety, nested project, existing target, `.git`, non-empty) before any interactive prompt; closed or non-TTY prompts now exit with a single readable error instead of leaking internal warnings.
- Added the resolved absolute target directory to init success output and a doctor/deviation-add hint to non-interactive verify failures.
- Made `libtv project list` fail loudly with a readable error when the API response lacks the expected `projectMetaList` field (e.g. an empty 200 body for invalid credentials), instead of reporting a silent empty success.
- Extended the Step 5 forbidden image-platform-parameter scan to all Step 5 files, including shot-group template files without a shot id; the issue code and message are unchanged.
- Added `media ingest` to import manually downloaded local images/videos into the matching `_媒体/` with stable numbering, media records, and batch records; review and selection stay human-only.
- Added `media prune` with mandatory `--dry-run` support and explicit confirmation: only rejected, unselected local files are deleted, and their download status becomes "pruned (no local copy)" while metadata stays traceable.
- Added a read-only `## 媒体预览` section maintained by content assemble at the end of generated Step 4/5 execution files, with a text-only placeholder when no media is downloaded; it is not part of the required block contracts.
- Added priority sections to the Obsidian media overview for newly landed unreviewed candidates and candidates changed since review, as read-only shortcuts into media records.
- Hardened cross-shot-group rename traceability: candidate directories are frozen with each candidate, and lookup falls back by group-number prefix instead of losing old files.

## 0.3.0

- Added Obsidian vault projection for the official AI video workflow.
- Added safe incremental export with `Projection Manifest.json` and generated-file hash protection.
- Added Graph-friendly internal links, Obsidian Bases, and JSON Canvas navigation.
- Added immersive single-shot review pages and per-shot review canvases.
- Added project-level and shot-level Agent Handoff pages for copy-ready source editing context.
- Added optional `--include-obsidian-ui` Bookmarks and Workspace suggestions without overwriting user `.obsidian` files.
- Added `verify-obsidian` checks for dashboards, Bases, Canvas, manifest consistency, source paths, and optional UI suggestions.
- Added `pnpm example:obsidian:ui` for real-vault QA of the optional opening experience.

## 0.1.0

- First-stage refactor from the internal mother package to `ai-video-workflow`
- Added official pack, CLI scaffold, docs site scaffold, and validation rules
