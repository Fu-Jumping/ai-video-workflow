# Codex

Codex keeps two runtime layers:

- `.codex/ai-video-workflow/` as the full runtime mirror (including `WORKFLOW_OVERVIEW.md`, `workflow/`, `skills/`, `skill-bundles/`, `templates/`, and `indexes/`)
- `.codex/skills/` as runtime skill entrypoints

Read `AGENTS.md` and `文档/智能体工作区/` before using the Codex runtime mirror. After editing formal Step files and running `content assemble` + `verify`, push a centralized review batch with `ai-video-workflow review push --project <path> --title "<title>" --summary "<summary>"` (or MCP `review_push`) for Desktop review; if the director requests revisions, read `文档/智能体工作区/待返修批注.md`, apply the fixes, and push again.

## Adapter Contract

- Reads: `packs/official-ai-video/`, `project.config.yaml`, and the enabled project Step files; research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7.
- Writes: `.codex/ai-video-workflow/` (including `workflow/`) and `.codex/skills/`.
- Must not write: source Step files, generated Obsidian projection files, user `.obsidian/` config, or absolute links.
- Sync direction: `runtime-mirror`.
- Source of truth: `project-step-files`.
- Verify with `ai-video-workflow verify --project <path> --ide codex`.
