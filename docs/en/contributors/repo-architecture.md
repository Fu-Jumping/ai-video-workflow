# Repo Architecture

`ai-video-workflow` uses a pnpm workspace monorepo organized around one core separation: **this repository builds and verifies the workflow toolset**, while actual creative film projects are generated outside this repository in their own portable folders.

## Workspace Layout

| Directory | Responsibility |
| --- | --- |
| `packs/official-ai-video/` | Canonical flagship workflow pack (`workflow/` specs & quality gates, `checks/` YAML validators, dual-layer `skills-longform/` + `skills/*/SKILL.md`, `templates/`, `starters/`, and `workflow/indexes/`). |
| `apps/cli/` | TypeScript CLI & MCP server package exposing the complete command set: `init`, `sync`, `verify`, `doctor`, `impact`, `deviation`, `research`, `ref` (`ingest` / `list`), `content` (`assemble` / `check`), `media` (`ingest` / `import-batch` / `mark-generated` / `prune`) & `media-list`, `backup-media` / `verify-media-backup` / `restore-media-backup` / `check-media-references`, `dreamina` (`status` / `bind` / `unbind` / `lookup-upload` / `record-upload`), `review` (`baseline-init` / `push` / `annotations`), `roughcut` (`plan` / `pack` / `draft`), `export-obsidian` / `verify-obsidian` / `clean-view` / `rebuild-view`, `mcp-context` / `mcp-server`, `libtv`, and `new-pack`. |
| `apps/desktop/` | Electron + React director companion workbench (`AVW Desktop`) covering Steps 1–7 visual editing, Darkroom media picking (`#/generation`), Reference Library (`#/library`), Centralized Review (`#/review`), 11-client External AI Collaboration (`#/project-config?tab=collab`), bundled zero-install MCP launcher, rough-cut timeline, and offline LGPL FFmpeg / Jianying / OTIO / FCP7XML export. |
| `docs/` | Bilingual VitePress documentation site (`docs/en/` and `docs/zh/` in 1:1 file parity, plus `docs/public/` and `docs/.vitepress/`). Agent-facing context-engineering materials under `docs/context-engineering/` remain in the repository for internal development and are excluded from the published docs site. |
| `scaffolds/workflow-pack/` | Minimal starter layout mirrored by `ai-video-workflow new-pack`. |
| `examples/` | Public end-to-end sample film project (`examples/官方示例-云上早市/`) validated by `pnpm example:verify` and Obsidian QA scripts. |
| `schemas/` | Shared configuration and contract schemas. |
| `scripts/` | Repository maintenance and release-compliance scripts, including `scripts/audit-public-release.mjs` (`pnpm audit:public-release:strict`). |

## Further Reading

- Human-oriented end-to-end panorama: [Workflow System Map](./workflow-system-map.md)
- Adapter boundaries & rules: [Adapter Boundaries](./adapter-boundaries.md)
- Contribution tracks & local gates: [Ways to Contribute](./ways-to-contribute.md) · [Testing & Quality Gates](./testing.md)
- For internal repository agent routing and decision logs, inspect `docs/context-engineering/00-project-context.md` directly in the repository.
