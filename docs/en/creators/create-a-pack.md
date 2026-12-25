# Create a Pack

Use `cranefilm new-pack --name my-pack` (equivalent: `node apps/cli/dist/index.js new-pack --name my-pack`) to create a workflow pack scaffold in the **current directory**, for example `my-pack/`.

## Generated structure

```
my-pack/
├── pack.yaml                      # name / version / displayName (name and displayName take the pack name)
├── checks/
│   ├── required-files.yaml        # Required project files (aligned with official pack schema)
│   ├── link-rules.yaml            # Relative-path and forbidden-prefix rules
│   ├── sync-rules.yaml            # Shared workspace and 4-IDE sync targets
│   └── project-structure.yaml     # Step directories, Step 0 files, and Step 4 contract
└── templates/
    ├── 06_执行计划/
    │   ├── 00_执行计划.md
    │   ├── 01_图片执行计划.md
    │   └── 02_视频执行计划.md
    └── 07_发布物料/
        ├── 00_发布总表.md
        ├── 01_标题.md
        ├── 02_简介正文.md
        ├── 03_话题标签.md
        └── 04_封面文案.md
```

`new-pack` validates the pack name with the same safe directory-name check as `init --name`, and refuses a symbolic link, non-directory, or non-empty existing target directory. Template directory and file names match what the workflow consumes (`06_执行计划/00_执行计划.md`, `07_发布物料/00_发布总表.md`, etc.), and the starter scaffold passes `init` + `verify` out of the box.

## Relationship to existing structures

- `scaffolds/workflow-pack/` is the single in-repo pack scaffold source (`pack.yaml`, four `checks/` rule files, three `templates/06_执行计划/` templates, and five `templates/07_发布物料/` templates); `new-pack` copies this scaffold directly and writes `pack.yaml` with the user-provided pack name.
- `packs/official-ai-video/` is the flagship pack with the same structure and full content (workflow/, checks/, all step templates/, skills/, starters/), and is the reference when extending custom checks and templates.

## Making a custom pack usable

Place the pack under the repository `packs/<name>/` directory (with `pack.yaml`), then:

- `init --pack <name>` seeds a project from that pack (default `official-ai-video`); templates the custom pack does not provide fall back to the official pack, and so does `starters/`, so a partial custom pack still produces a runnable skeleton.
- The `pack` field in `project.config.yaml` accepts any safe directory name; `verify` / `mcp-context` / `mcp-server` read it, and `sync` mirrors the IDE runtime from it (mirroring the official pack baseline first and overlaying custom pack directories on top, so partially overridden templates and skills keep valid relative links across all 4 IDE mirrors).
- If the referenced pack directory does not exist (during `init --pack` or `sync`), a clear error is reported.
- See `docs/en/creators/write-rules.md`, `docs/en/creators/write-templates.md`, and `docs/en/creators/write-skills.md` for the full rule/template/skill authoring guides.
