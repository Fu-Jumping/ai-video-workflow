# Beginner Start With An Agent

If you are starting your first AI video project, do not write scripts inside the `ai-video-workflow` tool repository. Use the tool repository (or [AVW Desktop](../desktop/index.md) for a zero-CLI visual start) to create a separate creative project directory, then open that creative project in your AI agent. Default projects run Step 0 through Step 7; complete-script projects can skip Step 0.

## Copyable First Prompt for Your AI Agent

Copy this prompt to Cursor, Claude Code, Codex, Trae, Antigravity, or another agent that can run local commands:

```text
I want to create a new AI video creative project with the current ai-video-workflow tool.
Please first check whether this tool repository has dependencies installed and the CLI built. If not, help me run the required setup.
Then ask me for the project name, parent folder, AI IDE target, default image model, default video model (the CLI questions keep the historical "image/video platform" wording; the model decides the output, the channel only connects), and whether I should start from research or already have a complete script.
Use my answers to run the initialization command. After the project is created, tell me which directory to open. By default, guide me from Step 0 research; if I clearly already have a complete script, add --start-from script and guide me from Step 1 planning.
Before any writing, run the Step 1 decision interview with me: ask questions group by group, record answers in 01_概念策划/00_决策记录.md, and write the story core only after the P0 decisions are confirmed.
I do not have programming experience. Do not ask me to assemble complex commands myself; ask me only for the choices you need.
```

The agent should run the CLI for you rather than hand-copying templates. The CLI remains the authoritative initializer because it creates `AGENTS.md`, `文档/智能体工作区/`, `.agents/skills/`, Step folders, templates, config, `.avw/review-baseline/`, and IDE runtime files consistently.

## After Initialization: Three Handoff Essentials

After initialization, open the **generated creative project directory** — do not continue writing creative work inside the tool repository. By default, start from `00_前期研究/00_研究总览.md`; complete-script projects start from `01_概念策划/故事内核.md`. Either way, Step 1 starts with a decision interview recorded in `01_概念策划/00_决策记录.md` before any script prose is written (skipping the interview violates the workflow contract and triggers a warning during verification).

Keep three handoff rules in mind:

1. **New session, new directory**: open your AI agent (Cursor, Claude Code, Codex, Trae, etc.) inside the **generated creative project directory** and start a fresh chat; rules are now governed by the project's own `AGENTS.md`, `.agents/skills/`, and runtime mirror rather than the tool repository's `AGENTS.md`.
2. **Self-contained rules**: every rule, template, skill, and quality gate needed for creation is already mirrored inside your project folder — you do not need to jump back into the tool repository while creating.
3. **External CLI commands**: commands like `verify`, `sync`, `doctor`, `content assemble`, and `review push` come from the tool repository. After building, install globally with `npm install -g apps/cli` so you can run `ai-video-workflow <command> --project <project-path>` from anywhere (or open the project in [AVW Desktop](../desktop/index.md) and connect via Bundled Zero-Install MCP).

For Obsidian review, open only `<project-path>/_views/obsidian/` as the vault — never open the project root itself as an Obsidian vault. External vault mode remains available via `--out <path>`.

## Manual CLI Reference

Manual CLI remains available for advanced or scripted use. First `cd` into the parent folder where you want your creative project stored (outside the tool repository, e.g. `mkdir -p ../my-film-projects && cd ../my-film-projects`), then invoke the CLI via `<repo-path>` (for a sibling folder, `<repo-path>` is `../ai-video-workflow`):

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-ai-video-project --ide codex --image openai --video runway
```

> `init` creates the project as a subdirectory of your **current working directory**. Always `cd` into your chosen parent folder first so the project is never nested inside the tool repository.

For a project that already has a complete script:

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-script-project --ide codex --image openai --video runway --start-from script
```

Then verify (either with the global `ai-video-workflow` binary or via `<repo-path>`):

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify --project <project-path> --ide <ide>
```
