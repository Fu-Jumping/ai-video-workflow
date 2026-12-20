# MCP Adapter

The MCP adapter exposes an `ai-video-workflow` project to agent clients as read-only context, alongside an explicit `review_push` tool for submitting external edit summaries to Desktop review.

MCP adapter work starts with resources, prompts, and read-only tools. Except for `review_push` (which writes only to `.avw/review-queue/`), it must not become another workflow source, and it must not edit project Step files.

## Purpose

The adapter helps an agent understand the project without guessing the repository layout:

- which workflow pack is active
- which enabled Step files define the project; research mode includes Step 0 through Step 7, while script mode includes Step 1 through Step 7
- which shots exist
- which Step 3, Step 4, Step 5, and Step 6 files belong to each shot
- which source file should be edited for story, image prompt, motion, or execution-plan changes
- which verification commands should run after edits
- where the generated `_views/obsidian/` viewing layer can be opened

The Step files remain the source of truth.

## Read-Only Source Boundary

The MCP adapter is a context, diagnostics, and review handoff surface. It is not a Step-file editor, an Obsidian sync layer, or a LibTV execution layer.

The adapter contract uses `syncDirection: "read-only-context"` for Step source files. That means:

- read project Step files and pack metadata
- expose stable resources and prompts
- keep query and diagnostics tools read-only, reporting invalid or missing files instead of repairing them
- leave all Step-file edits to normal workspace tools and source Step files
- point users to `_views/obsidian/` only as a generated viewing layer
- keep `review_push` as the sole write tool, writing only to `.avw/review-queue/` without editing Step source files

## Resources

Resources should expose stable, project-relative context. Suggested resources include:

- `ai-video-workflow://project/summary`
- `ai-video-workflow://project/config`
- `ai-video-workflow://pack/official-ai-video/overview`
- `ai-video-workflow://workflow/step/0`
- `ai-video-workflow://workflow/step/1`
- `ai-video-workflow://workflow/step/2`
- `ai-video-workflow://workflow/step/3`
- `ai-video-workflow://workflow/step/4`
- `ai-video-workflow://workflow/step/5`
- `ai-video-workflow://workflow/step/6`
- `ai-video-workflow://workflow/step/7`
- `ai-video-workflow://shots/index`
- `ai-video-workflow://shots/{shotId}`
- `ai-video-workflow://handoff/project`
- `ai-video-workflow://verification/commands`

Resource bodies should use project-relative paths. Do not expose drive-letter paths, `file://` links, IDE URIs, or machine-local absolute paths.

MCP context may mention `_views/obsidian/` so users know where to inspect the generated view, but generated Obsidian files must not be fed back as source files.

## Prompts

Prompts should be copy-ready handoff templates for common agent tasks:

- `review_project`
- `inspect_shot`
- `revise_storyboard`
- `revise_image_prompt`
- `revise_video_prompt`
- `verify_project`

Prompt text must tell the agent:

- read source Step files first
- edit only source Step files when changes are needed
- do not edit Obsidian projections, IDE runtime mirrors, or MCP resources as source files
- treat `_views/obsidian/04_个人笔记/` as user observations only; it does not replace Step files
- run verification after edits

For content changes:

- story and frame changes belong in Step 3
- visual prompt and consistency changes belong in Step 4
- motion and camera behavior changes belong in Step 5
- execution logistics belong in Step 6
- publishing copy changes belong in Step 7

## Tools

Read-only query and diagnostics tools:

- `get_project_summary`
- `get_libtv_status`
- `list_shots`
- `get_shot_context`
- `run_project_verify`

`run_project_verify` may call the existing verifier and return issues. It must not repair files, sync runtime mirrors, export Obsidian vaults, or trigger generation platforms.

Centralized review push tool (`readOnly: false`):

- `review_push`: After editing formal Step files via normal workspace tools and running `content assemble` + `verify`, pushes the diff summary against `.avw/review-baseline/` and check results into `.avw/review-queue/<batch-id>.json` (equivalent to `ai-video-workflow review push --project <path> --title "<title>" --summary "<summary>"`).
  - Newly initialized projects already create `.avw/review-baseline/`; for legacy projects without a baseline, run `review baseline-init` **before** editing (never after editing). If `review_push` runs without a baseline, it auto-initializes the baseline and emits a prominent warning rather than silently hiding prior edits.
  - When the director requests revisions in Desktop, read `文档/智能体工作区/待返修批注.md`, apply the revisions, re-run `content assemble` + `verify`, and push a new batch.

## Forbidden Writes

The MCP adapter must not write:

- `00_前期研究/` when Step 0 is enabled
- `01_概念策划/`
- `02_世界设定/`
- `03_分镜与镜头/`
- `04_关键帧生成/`
- `05_视频生成/`
- `06_执行计划/`
- `07_发布物料/`
- generated Obsidian projection folders under `_views/obsidian/`, including `00_开始审阅/`, `01_阶段审核/`, `02_按镜头联查/`, `03_审阅工具/`, and `投影清单.json`
- `.obsidian/`
- `.codex/`
- `.cursor/`
- `.claude/`
- `.trae/`
- LibTV execution state
- local absolute links

Any future write tool needs a separate implementation plan, explicit opt-in behavior, source-file boundaries, conflict handling, and tests.

## Verification

The adapter should be verified in layers:

1. Contract fixture: `mcp.contract.json` uses `read-only-context` for Step file boundaries (with explicit `review_push` writing only `.avw/review-queue/`).
2. Context builder: project summary and shot mapping are deterministic.
3. Server registry: resources, prompts, and tools expose the expected names and `readOnlyHint` annotations (`false` for `review_push`, `true` for all read-only tools).
4. Safety checks: output uses project-relative paths and never edits Step files.
5. Project verification: existing workflow checks still pass.

Implemented commands:

```bash
ai-video-workflow mcp-context --project <path>
ai-video-workflow mcp-server --project <path>
```

`mcp-server` should be a long-running stdio server. Do not put it in scripts that must exit.

## Local Setup

Build the CLI first:

```bash
pnpm build
```

Use the smoke-test command when you need a command that exits:

```bash
pnpm example:mcp-context
```

Use the server command only from an MCP client configuration or an interactive terminal where a long-running stdio server is expected:

```bash
ai-video-workflow mcp-server --project <project-path>
```

Client configuration should point to the built CLI or package binary and pass:

```text
mcp-server --project <project-path>
```

The server is project-scoped. Start one server per project path.

## Troubleshooting

If the client does not show resources, prompts, or tools:

- run `ai-video-workflow mcp-context --project <project-path>` first and confirm it exits successfully
- check that the project has `project.config.yaml`
- check that all enabled Step directories exist
- run `ai-video-workflow verify --project <project-path> --ide codex`

If a shot is missing from MCP resources:

- for D64 projects (`content.format_version: 1`), confirm the shot has `00_镜头-NNN[_短标题].md` and `分镜-NN.md` under `03_分镜与镜头/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/` and run `ai-video-workflow content assemble --project <project-path>` to refresh `00_设定总表.md`, `完整视频提示词预览`, and the Step 4/5 dispatch sheets
- for legacy pre-v1 projects without `content.format_version`, confirm the shot has a Markdown file under legacy `03_分镜脚本/` linking to its legacy Step 4 image prompt and Step 5 video prompt
- rerun `mcp-context` and inspect the `shots` array

If verification reports issues:

- edit the source Step files
- do not edit MCP resources, generated Obsidian projection files, or IDE runtime mirrors
- rerun verification after edits

## Future Step-File Write Tools

Write tools that directly edit Step files are deliberately out of scope. Before adding them, define:

- which Step files each tool may edit
- how conflicts are detected
- how user edits are preserved
- whether changes are patches or full rewrites
- how verification runs after edits
- how the tool reports that generated surfaces must be regenerated

Until that exists, MCP remains read-only for Step source files (only the explicit `review_push` tool writes to `.avw/review-queue/`).
