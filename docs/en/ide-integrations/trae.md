# Trae

Trae natively uses `.trae/skills/` as skill bundles, `.trae/rules/` as runtime rule entries, `.trae/specs/cranefilm/` as generated workflow specs, and `.trae/documents/cranefilm/` as the readable runtime mirror (Trae itself does not rely on `.agents/skills/`; `sync` also automatically maintains the open-standard `.agents/skills/` mirror and 4 lightweight host pointers for other compatible clients).

`AGENTS.md` is the shared cross-agent entry. Trae-specific guidance belongs in `.trae/rules/`.

## Generated outputs

`sync --ide trae` writes:

- `AGENTS.md`
- `.trae/skills/`
- `.trae/rules/cranefilm.md`
- `.trae/specs/cranefilm/`
- `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md`
- `.trae/documents/cranefilm/skills/`
- `.trae/documents/cranefilm/skill-bundles/`
- `.trae/documents/cranefilm/templates/`
- `.trae/documents/cranefilm/indexes/`

It does not write `CLAUDE.md`; use the Claude Code adapter when Claude Code needs a root entrypoint.

Trae should read `AGENTS.md`, then `.trae/rules/cranefilm.md`, then the documents mirror and skill bundles. When changing the project, edit the source Step files (including `02_世界设定/` entity folders and `03_分镜与镜头/`), not the generated Trae mirror or Obsidian projection files. After running `content assemble` + `verify`, push a centralized review batch with `cranefilm review push --project <path> --title "<title>" --summary "<summary>"` (or MCP `review_push`); if the director requests revisions in Desktop, read `文档/智能体工作区/待返修批注.md`, apply the fixes, and push again.

## Adapter Contract

- Reads: `packs/official-ai-video/`, `project.config.yaml`, and the enabled project Step files; research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7.
- Writes: `AGENTS.md`, `.trae/skills/`, `.trae/rules/`, `.trae/specs/cranefilm/`, and `.trae/documents/cranefilm/`.
- Must not write: source Step files, generated Obsidian projection files, user `.obsidian/` config, `CLAUDE.md`, or absolute links.
- Sync direction: `runtime-mirror`.
- Source of truth: `project-step-files`.
- Verify with `cranefilm verify --project <path> --ide trae`.
