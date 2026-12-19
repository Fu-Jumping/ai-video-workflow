# Repo Architecture

This repo uses a pnpm workspace structure with CLI, desktop workbench, docs, packs, scaffolds, examples, schemas, and tests.

- `packs/official-ai-video/` is the canonical workflow pack source (rules, templates, dual-layer skills, quality gates, checks).
- `apps/cli/` is the TypeScript CLI (`init` / `sync` / `verify` / `doctor` / `impact` / `deviation` / `research` / `content` / `media` / `review` / `roughcut` / `obsidian` / `mcp` / `libtv`).
- `apps/desktop/` is the Electron + React desktop director workbench (covering Steps 1–7 editing, media review, rough-cut sequencing, delivery, and centralized external-AI review `#/review`).
- `docs/` contains the bilingual VitePress site; agent-facing context-engineering materials remain in the repository but are not published on the site.

For the full agent-facing structure, task routing, and verification gates, see `docs/context-engineering/00-project-context.md` (Chinese) in the repository; the human-oriented system map is available at [workflow-system-map.md](../../zh/contributors/workflow-system-map.md).
