# Obsidian Vault Projection

The Obsidian vault projection is a reading, creation, and review surface for `ai-video-workflow`. It is not a new workflow source.

## Role

The source of truth remains `packs/official-ai-video/` and the enabled project Step Markdown files. Research mode projects Step 0 through Step 7; script mode projects Step 1 through Step 7. The Obsidian adapter only projects those files into a vault structure that is easier to browse, connect, review, and visualize in Obsidian.

## Recommended In-Project View Layer

The recommended production layout is:

```text
project/
├─ 00_前期研究/ ... 07_发布物料/   # research mode (with 03_分镜与镜头/ as storyboard/prompt source of truth)
└─ _views/
   └─ obsidian/
      ├─ 00_开始审阅/
      ├─ 01_阶段审核/
      ├─ 02_按镜头联查/
      ├─ 03_审阅工具/
      ├─ 04_个人笔记/
      └─ 投影清单.json
```

`project/` remains the AI agent working directory and source root. `_views/obsidian/` is the Obsidian vault root. Start from `00_开始审阅/`; use `01_阶段审核/` as the main stage-by-stage review route, `02_按镜头联查/` only to trace inconsistencies across stages, `03_审阅工具/` for dashboards, handoff, Canvas, Bases, and templates, and `04_个人笔记/` for personal notes. Users should open `_views/obsidian/` in Obsidian, not `project/`.

Run:

```powershell
ai-video-workflow export-obsidian --project <path> --in-project-view
ai-video-workflow verify-obsidian --project <path> --in-project-view
```

External vault mode remains supported with `--out <vault-path>` and `--vault <vault-path>`.

## Inputs

- Project root
- `project.config.yaml`
- enabled Step Markdown files
- Templates, quality gates, and file contracts from `official-ai-video`

## Outputs

- Generated Obsidian vault directory, recommended at `_views/obsidian/`
- Projected Markdown files with properties and tags
- Project home, stage overview, and review dashboard with numbered sections
- Stage review pages arranged by Step, shot group, and shot order
- `03_审阅工具/01_智能体交接.md` that centralizes source paths, edit boundaries, and copy-ready agent prompts
- Immersive cross-stage `02_按镜头联查/单镜头/<shotId>.md` review pages
- Bases `.base` files with Review Queue, Shot Progress, Execution Readiness, and Modified Generated Files views
- `05_素材审阅/00_素材总览.md`, the media overview page: besides the full category lists, it has two read-only priority sections, "待我审阅 / 新落盘未审" and "改过了需要重看". They list recently landed candidates waiting for a human decision, link straight to each single-item page, and show version, download/review/selection states plus a media preview. These are shortcuts into the media records, not a fifth review state
- Canvas `.canvas` files for the workflow map, shot pipeline, and review map under `03_审阅工具/全局画布/`, plus per-shot review canvases under `02_按镜头联查/逐镜头审阅画布/`
- `投影清单.json`
- `04_个人笔记/` user-note entry point
- Optional community plugin recipes

## Sync Direction

v0.3 only supports one-way generation from project files into an Obsidian vault projection. Generated files must record their source paths so users can return to the source files for edits. Do not modify source contracts inside the Obsidian projection, and do not treat projected files as replacements for Step files.

Starting in v0.3.1, `export-obsidian` is a safe incremental export by default. When exporting to the same vault again, the CLI reads `投影清单.json` and updates only generated files that have not been edited by the user. User-created notes are not in the manifest and are preserved; user-edited generated files are skipped and reported as `skipped-user-modified`.

Use `--force` to clear and rebuild the output directory. Use `--dry-run` to print planned operations without writing files.

The current review route is stage-first: start from `00_开始审阅/00_项目首页.md`, open `01_阶段审核/00_阶段总览.md`, then review each stage by shot group and shot order. Enter `02_按镜头联查/` only when an issue crosses stages.

Each generated `02_按镜头联查/单镜头/<shotId>.md` page is an immersive cross-stage review hub. It links and embeds the storyboard, Step 4 image prompt, Step 5 video prompt, execution checks, a user review note target, and its per-shot review Canvas. Shot pages keep only a short edit entry, and durable human comments belong under `04_个人笔记/`.

`03_审阅工具/01_智能体交接.md` centralizes copy-ready agent context, per-shot source paths, edit boundaries, and verification commands. Users can inspect the project in Obsidian, then open the handoff page and copy the relevant context to an agent. Shot review pages no longer expand the full agent prompt, keeping agent-facing text out of the main creator review flow.

Optional `--include-obsidian-ui` suggestions bookmark the project home, stage overview, shot lookup, production board, agent handoff, review map, shot pipeline, and personal-note index, and open the start-review and stage-review areas in the suggested workspace.

Starting in v0.3.6, release hardening treats real-vault QA as an explicit gate. `verify-obsidian` validates optional suggested UI JSON when present, including required Bookmarks and Workspace routes. `pnpm example:obsidian:ui` exports the official sample with `--include-obsidian-ui` and verifies the generated vault. Opening the vault in Obsidian remains a human QA step, not an automated CLI action.

Generated view-layer control pages, stage review pages, single-shot pages, agent handoff pages, and templates use explicit numbered headings, such as `## 1. 打开路线`, `## 2. 审核顺序`, `## 5. 视频提示词`, and `### 4.1 单镜头检查`. The numbering supports Obsidian outlines, scanning, and handoff anchors. Projected Step-file bodies under `01_阶段审核/` still preserve source Markdown headings and are not automatically renumbered.

Projected pages under `01_阶段审核/` rewrite source-relative links that can be mapped to project Step Markdown files into vault-internal links. For example, `../04_关键帧生成/00_图片发片提示词总单.md` from `06_执行计划/00_执行计划.md` points to the real projected file under `01_阶段审核/04_关键帧生成/00_图片发片提示词总单.md`, so Obsidian does not try to create a missing path when users click it. Obsidian wiki links that target Markdown notes use native targets without the `.md` suffix; Canvas and Base links still keep their `.canvas` / `.base` extensions. Project process media lives directly inside matching entity or 3-level shot directories (no `_媒体/` wrapper), while the `05_素材审阅/_素材` asset copies in the view vault are a separate projection whose layout and behavior are unchanged.

`verify-obsidian` also checks these navigation surfaces: Markdown and wiki links must resolve to existing vault files; `#` anchors on Markdown links must land on a real heading; `#` anchors on Base embeds must land on a real view; Canvas file nodes and edge endpoints must resolve; optional `.obsidian` UI suggestions must point at real vault files.

Starting in v0.7, `--in-project-view` is the recommended command path. The exporter writes schema version 2 manifests without local absolute project paths, records source content hashes for generated workflow notes, and `verify-obsidian` reports `obsidian-view-stale` when Step sources changed after export. `--force` refuses to delete an output vault that contains `.git`.

By default, export does not write `.obsidian/`. Use `--include-obsidian-ui` only when you want optional suggested Bookmarks, Workspace, core plugin, and appearance JSON files. Existing user `.obsidian` files are not overwritten; the exporter reports `skipped-user-config-existing` and writes suggested copies under `.obsidian/ai-video-workflow-suggested/`.

## User Notes

`04_个人笔记/` is the user-authored space inside Obsidian. Use it for review notes, meeting notes, research, and temporary ideas. Incremental export does not overwrite new files created there. When upgrading a legacy vault, untracked user notes under `笔记/` are moved here; if the destination conflicts, the legacy source file is retained. Source Step files remain the workflow source of truth, and Obsidian notes are supporting material.

## Obsidian Features Used

- Properties: newly generated notes use Chinese property names such as `标题`, `镜头标题`, `下一步`, `投影生成`, `源文件路径`, `源文件类型`, `步骤`, `镜头ID`, `镜头顺序`, `阶段`, `审阅状态`, `执行状态`, `需要关注`, and `状态`. Default tables now show only the user-approved columns: `标题`, `镜头标题`, `源文件路径`, `源文件类型`, `步骤名称`, `审阅状态`, `执行状态`, `镜头索引`, `审阅画布`, `审阅笔记`, and `最近修改时间` backed by `file.mtime`. Properties such as `下一步`, `镜头ID`, and `投影生成` remain available for filtering, routing, handoff, and diagnostics, but they are no longer part of the default visible columns. `tags`, `ai-video/...` tags, `shot-001` machine IDs, and the `投影清单.json` schema remain machine-readable.
- Tags: use nested tags for steps, file types, shots, and status.
- Markdown internal links: connect generated vault pages with vault-relative links.
- Graph: show workflow relationships derived from internal links.
- Search query blocks: can surface review items when needed; default review pages prioritize Bases and Canvas to avoid exposing technical query text.
- Bases: `.base` files browse review queues, shot progress, execution readiness, modified generated files, shots, files, and production status as tables and cards. Default tables emphasize human-readable fields, while diagnostic views keep source paths and generation markers.
- Canvas: `.canvas` JSON files show enabled Step relationships, shot pipelines, the project-level review route, each single-shot review route, and the agent handoff entry.
- Optional Bookmarks and Workspace: `.obsidian` suggestions are opt-in UI state only.

## Vault QA Checklist

- Build the CLI with `pnpm build`.
- Export and verify the default official sample with `pnpm example:obsidian`.
- Export and verify the optional UI sample with `pnpm example:obsidian:ui`.
- Export and verify the in-project sample with `pnpm example:obsidian:in-project`.
- Open `examples/官方示例-云上早市/_views/obsidian/` manually when doing release QA, not `examples/官方示例-云上早市/`.
- Confirm the project home, stage overview, shot lookup, agent handoff, review map, shot pipeline, and personal notes are easy to reach.
- Confirm the two priority sections on the media overview only list downloaded, unreviewed, or recheck-needed candidates from media records, that each links to its single-item page, and that review and selection are still written back to media records only.
- Confirm generated projection files are used for reading and location only; source edits still happen in Step files.
- Confirm incremental export preserves user notes and does not overwrite user-owned `.obsidian` files.

## Non-Goals

- No Obsidian plugin development.
- No default `.obsidian/` local UI state writes. Optional UI suggestions require `--include-obsidian-ui` and must not overwrite existing user config.
- No reverse sync from Obsidian back to Step files.
- No automatic agent execution from Obsidian; handoff pages only provide copy-ready context.
- No dependency on Dataview, Tasks, Kanban, or Excalidraw.
- No direct image or video generation calls.

## Verification Requirements

- Generated files use relative links only.
- Canvas files parse as JSON.
- `.base` files are valid YAML.
- Review Map, key dashboard markers, and key Bases views exist.
- Key view-layer pages keep numbered headings for Obsidian outlines and in-page navigation.
- Generated Markdown links that target vault files resolve to existing files, except intentional user-note targets.
- Generated Markdown and Base `#` anchors resolve to real headings or views.
- Single-shot review pages and per-shot review canvases exist and use relative vault paths.
- Canvas edges connect to real nodes, and optional `.obsidian` UI paths exist.
- The agent handoff page exists, and shot pages keep a short entry link to it.
- Optional `.obsidian/ai-video-workflow-suggested/*.json` files parse when present and include the required opening routes.
- Every projected file remains traceable to a source project path.
- `投影清单.json` exists, parses, records hashes that match generated files, contains no local absolute paths, and can diagnose stale views through source hashes.
- Step 3 to Step 4 frame alignment and Step 4 fixed contracts remain intact.
