# Claude Code

Claude Code uses `CLAUDE.md` as the root entrypoint, `.claude/skills/` as adapter-ready skill bundles, `.claude/commands/` as command-style handoff entries, and `.claude/ai-video-workflow/` as the generated runtime mirror.

`CLAUDE.md` is Claude-specific. It should point back to `AGENTS.md` and `文档/智能体工作区/`, which define the cross-agent shared boundary.

## Generated outputs

`sync --ide claude-code` writes:

- `CLAUDE.md`
- `.claude/skills/`
- `.claude/commands/ai-video-workflow.md`
- `.claude/ai-video-workflow/WORKFLOW_OVERVIEW.md`
- `.claude/ai-video-workflow/workflow/`
- `.claude/ai-video-workflow/skills/`
- `.claude/ai-video-workflow/skill-bundles/`
- `.claude/ai-video-workflow/templates/`
- `.claude/ai-video-workflow/indexes/`

Claude Code should read the root entry first, then follow the mirror and skill bundle links. When changing the project, edit the source Step files (including `02_世界设定/` entity folders and `03_分镜与镜头/`), not the generated runtime mirror or Obsidian projection files. After running `content assemble` + `verify`, push a centralized review batch with `ai-video-workflow review push --project <path> --title "<title>" --summary "<summary>"` (or MCP `review_push`); if the director requests revisions in Desktop, read `文档/智能体工作区/待返修批注.md`, apply the fixes, and push again.

## Adapter Contract

- Reads: `packs/official-ai-video/`, `project.config.yaml`, and the enabled project Step files; research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7.
- Writes: `CLAUDE.md`, `.claude/skills/`, `.claude/commands/`, and `.claude/ai-video-workflow/`.
- Must not write: source Step files, generated Obsidian projection files, user `.obsidian/` config, or absolute links.
- Sync direction: `runtime-mirror`.
- Source of truth: `project-step-files`.
- Verify with `ai-video-workflow verify --project <path> --ide claude-code`.
