# Quickstart

Choose the path that matches how you work — both operate on the **exact same portable local film project folder**, so you can switch or combine them at any time.

## Two Recommended Ways to Start

### Path 1: Director Desktop Workbench (Zero CLI Required)

Best for creators and directors who prefer a visual darkroom studio:

1. Download the Windows x64 zero-elevation installer (`AVW-Desktop-0.1.0-x64-Setup.exe`, bundled with pure LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK) from GitHub Releases (verify against `SHA256SUMS.txt`), or launch from source with `pnpm install && pnpm --filter ./apps/cli build && pnpm desktop:dev`.
2. On the Start page (`#/open`), click **New Project** (defaults to `workflowProfile: "standard"` and `keyframeMode: "on_demand"`) or import an existing script directly.
3. When you want an AI assistant to draft or revise alongside you, open **Project Config → External AI Collaboration** (`#/project-config?tab=collab`) to copy one-click **Bundled Zero-Install MCP** configs for **11 external AI clients**.
4. Read the full [AVW Desktop Guide](../desktop/index.md).

### Path 2: CLI + 11 External AI Clients

Best for creators who live inside Cursor, Claude Code, Codex, Trae, Antigravity, Windsurf, Cline, Gemini CLI, VS Code (Copilot), OpenCode, or Cherry Studio:

- **New to local CLI tools?** Start with [Beginner Agent Start](./beginner-agent-init.md) — paste one prompt and let your AI assistant build the CLI, ask your choices, and run `init` for you.
- **Want full 11-client MCP & review loop setup?** Read [External AI Collaboration](../ide-integrations/external-ai-collaboration.md).

---

## Manual CLI Setup & Initialization

Requires **Node.js 24+** and **pnpm 10+**:

1. Inside the `ai-video-workflow` tool repository, run `pnpm install`.
2. Run `pnpm build` (or `pnpm --filter ./apps/cli build`).
3. `cd` into the parent directory where you want your creative project stored (outside the `ai-video-workflow` tool repository, e.g. `mkdir -p ../my-film-projects && cd ../my-film-projects`).
4. Initialize interactively or via scripted flags using `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init ...` (when working in a sibling folder such as `../my-film-projects`, `<repo-path>` is `../ai-video-workflow`).
5. Verify with `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify --project <project-path> --ide <ide>`.
6. If verification fails, diagnose with `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs doctor --project <project-path> --ide <ide>`.
7. If IDE runtime files or `.agents/skills/` are missing, run `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs sync --project <project-path> --ide <ide>`.
8. By default, start from `00_前期研究/00_研究总览.md`. If you already have a complete script, initialize with `--start-from script` and begin from `01_概念策划/00_决策记录.md` → `故事内核.md` / `剧本.md`.

Interactive initialization (run from your chosen parent directory outside the tool repository):

```powershell
# Replace <repo-path> with your local tool repo path (e.g. ../ai-video-workflow)
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init
```

Scripted initialization:

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-ai-video-project --ide codex --image openai --video runway
```

> `init` creates the project as a subdirectory of your **current working directory** (e.g. `./my-ai-video-project/`). Always `cd` into your chosen parent directory first so the project is never nested inside the tool repository.

Complete-script & agile direct-to-video initialization examples:

```powershell
# Start from an existing script (skips Step 0)
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-script-project --ide codex --image openai --video runway --start-from script

# Agile direct-to-video profile with on-demand or skipped keyframes (D63)
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-agile-short --ide cursor --image gpt-image-2 --video seedance --start-from script --profile agile --keyframe-mode on_demand
```

Switching `workflow.profile` (`standard | agile`) or `workflow.keyframe_mode` (`all | on_demand | skip`) later only updates rules and UI display and never deletes existing prompts or media.

## Step 0 Research, Cross-Client Reference Ingest & Dreamina Sharing

```powershell
ai-video-workflow research ingest --project <project-path> --source <url-or-file> --platform auto --with-comments --comment-limit 10
ai-video-workflow research inbox --project <project-path>
ai-video-workflow ref ingest <local-file-or-dir> --project <project-path> --platform <name> --note "<note>"
ai-video-workflow ref list --project <project-path>
ai-video-workflow dreamina status --project <project-path>
```

- `research ingest` creates traceable `SRC-xxxx` source cards without storing cookies, tokens, browser profiles, or raw comment dumps in project truth.
- `ref ingest` / `ref list` unify cross-client archiving of images/videos (`assets/library/references/`) and reference documents (`00_前期研究/_资料库/SRC-xxxx/` when Step 0 is enabled, or `assets/library/docs/DOC-xxxx/` when disabled) synced via `.avw/references.json`.
- `dreamina status|bind|unbind|lookup-upload|record-upload` read/write `.avw/dreamina-bindings.json` offline with zero credits and zero credentials.

## After External AI Edits: Assemble, Verify & Push to Review

After any external AI edits Step files (including `02_世界设定/` entity folders and `03_分镜与镜头/`), run:

```powershell
ai-video-workflow content assemble --project <project-path>
ai-video-workflow verify --project <project-path> --ide <ide>
ai-video-workflow review push --project <project-path> --title "<title>" --summary "<summary>"
```

> When the director requests revisions in Desktop `#/review`, inspect open tickets via `ai-video-workflow review annotations --project <project-path>`, MCP `list_open_annotations`, or `文档/智能体工作区/待返修批注.md`, apply fixes, and re-run `review push --resolves <ANN-xxx>`. For legacy projects without `.avw/review-baseline/`, run `ai-video-workflow review baseline-init --project <project-path>` **before** editing.

## Export an Obsidian Vault Projection (Optional Viewing Layer)

Build and export the official example into the recommended in-project Obsidian viewing layer:

```powershell
pnpm build
pnpm example:obsidian:in-project
```

Keep your AI agent's working directory at the project root and open only `<project-path>/_views/obsidian/` as the Obsidian vault (never open `<project-path>/` itself as the vault):

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs export-obsidian --project <project-path> --in-project-view
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify-obsidian --project <project-path> --in-project-view
```

External vault mode remains available via `--out <path>` / `--vault <path>`. Default export is safe and incremental: it reads `投影清单.json`, updates only unchanged generated files, and preserves hand-written notes under `04_个人笔记/`.

Common options (run from inside the tool repository root):

```powershell
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --dry-run
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --force
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --include-obsidian-ui
```

`--dry-run` previews without writing. `--force` rebuilds the output vault and refuses to delete any vault containing `.git`. `--include-obsidian-ui` adds optional suggested Bookmarks and Workspace without overwriting existing user config. See [Obsidian Vault Projection](../contributors/obsidian-vault-projection.md) for full boundaries.

## Clean and Rebuild the In-Project View

If `_views/obsidian/` contains stale projection files, use the manifest-safe maintenance commands:

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path>
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path>
```

Filtered maintenance is also supported (`--kind workflow-notes|shot-pages|canvas|base|dashboard|obsidian-ui`, `--step 0..7`, `--shot shot-002`, `--dir <vault-relative-path>`, `--property field=value`, and `--skip-sync`):

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --step 4 --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path> --shot shot-002
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --kind canvas --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --dir "01_阶段审核/04_关键帧生成" --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path> --property 源文件类型=图片提示词
```

Prefer filtered `rebuild-view` for routine maintenance so the viewing layer stays complete and verifiable.

## Local Contributor & Release Checks

```powershell
pnpm desktop:test
pnpm audit:public-release:strict
```
