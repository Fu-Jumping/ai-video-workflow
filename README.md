<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src=".github/assets/banner.png" alt="AI Video Workflow — File-First AI Film Production Studio & External AI Collaboration Workbench" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0e7490?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/Fu-Jumping/ai-video-workflow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fu-Jumping/ai-video-workflow/ci.yml?branch=master&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node-24%2B%20%7C%20pnpm%2010%2B-10b981?style=flat-square" alt="Node 24+ and pnpm 10+" /></a>
  <a href="docs/en/desktop/index.md"><img src="https://img.shields.io/badge/Desktop-Electron%20Workbench-00a8b5?style=flat-square" alt="Desktop Electron Workbench" /></a>
  <a href="docs/en/workflow/overview.md"><img src="https://img.shields.io/badge/Pipeline-Steps%200%E2%80%937-3b82f6?style=flat-square" alt="Steps 0-7 Pipeline" /></a>
  <a href="docs/en/index.md"><img src="https://img.shields.io/badge/Docs-EN%20%7C%20%E4%B8%AD%E6%96%87-475569?style=flat-square" alt="Bilingual Docs" /></a>
</p>

**AI Video Workflow** turns scattered chat prompts into a structured, version-controlled film production folder — uniting a **Human Director Desktop Workbench**, a **CLI & zero-install MCP Server**, and **11 external AI coding/writing agents** from initial concept to rough cut and final delivery.

---

## Why AI Video Workflow?

Making a multi-shot AI short film usually breaks down in three predictable ways:

1. **Context collapses inside long chat threads** — character designs, camera angles, prop details, and durations drift from shot to shot once a conversation grows past a few turns.
2. **External AI edits and human director tweaks collide** — letting an AI assistant rewrite scripts or prompts often overwrites carefully tuned lines, while reviewing large changes across dozens of files feels blind.
3. **Reference files and generated assets scatter everywhere** — inspiration notes, reference images, keyframes, and clips pile up across random folders with no record of which model, platform, or prompt produced them.

AI Video Workflow solves all three with a **file-first architecture**:

- **Your local film folder is the Single Source of Truth.** Scripts, world settings (1 entity per folder with stable IDs), storyboard trees, and prompt sheets live as clean Markdown and YAML files you own forever.
- **Work with your favorite external AI — safely.** Connect **11 external AI clients** through the open `.agents/skills/` standard and a built-in zero-install MCP server (13 tools: 12 read-only + 1 controlled `review_push`, 12 static resources + 3 dynamic templates, 6 prompts — strict zero secret/path leakage and zero unapproved credit spend).
- **Review like a director, never overwrite locked work.** External AI edits go through a centralized Desktop Review workbench with field-level diffs, one-click partial keep/revert, structured revision tickets (`ANN-xxx`), and manual prompt lock protection (`.avw/shot-overrides.json`).
- **Ingest, rough-cut, and deliver locally.** Copy external documents, images, and clips into your project with SHA-256 deduplication and provenance metadata, assemble a rough cut on the built-in timeline, and export MP4 with CJK subtitles (bundled LGPL FFmpeg), Jianying native drafts, or OTIO / FCP7XML.

---

## System Architecture Panorama

<p align="center">
  <img src="docs/en/contributors/assets/ai-video-workflow-detailed-process.svg" alt="AI Video Workflow System Architecture Panorama" width="100%" />
</p>

> **Work Location Rule:** This repository maintains the workflow toolset (`apps/cli`, `apps/desktop`, `packs/official-ai-video`). Your actual film projects are generated outside this repository and live independently in their own folders.

---

## Core Capabilities at a Glance

| Pillar | What You Get | Learn More |
| --- | --- | --- |
| **Director Desktop Workbench** | Darkroom-styled Electron app with visual Script, World Settings, Storyboard, Darkroom Media Picking, Reference Library, Centralized Review, and Rough-Cut Timeline. | [Desktop Guide](docs/en/desktop/index.md) |
| **Steps 0–7 Structured Pipeline** | Optional Research (`Step 0`) through Concept & Script (`Step 1`), World Settings (`Step 2`), Storyboard Tree (`Step 3`), Auto-Assembled Image/Video Prompt Sheets (`Steps 4–5`), Execution & Rough Cut (`Step 6`), and Multi-Platform Publish Kit (`Step 7`). | [Workflow Overview](docs/en/workflow/overview.md) |
| **11 External AI Clients & MCP** | Automatic `.agents/skills/` (9 skills) + 4 lightweight host pointers + 1-click bundled/global MCP configs inside Desktop Project Settings. 13 tools (12 read-only + 1 controlled `review_push`, including `analyze_impact`, `check_project_freshness`, `lint_project_prompts`, `get_review_queue_status`, `list_media_status`, `get_dreamina_status`) + 12 static resources + 3 dynamic templates + 6 prompts. | [External AI Collaboration](docs/en/ide-integrations/external-ai-collaboration.md) |
| **Centralized Review & Lock Guard** | Field-level red/green diff, dual disk/baseline preview, per-field partial keep/revert, structured `ANN-xxx` revision tickets, cross-process write locking, live dual-screen watcher, and `.avw/shot-overrides.json` manual lock visibility. | [Verify & Iterate](docs/en/quickstart/verify-and-iterate.md) |
| **Asset Ingest & Local Delivery** | `ref ingest` & `media ingest` with SHA-256 dedupe and provenance metadata (platform, model, prompt, note), offline Dreamina canvas binding sharing, read-only Obsidian vault projection, local LGPL FFmpeg MP4 export, and Jianying draft export. | [Execution & Delivery](docs/en/workflow/step-06-execution-plan.md) |

---

## Supported External AI Ecosystem (11 Clients)

All 11 clients are configurable with one click from Desktop **Project Settings → External AI Collaboration** (supporting both **Bundled Zero-Install MCP** and **Global CLI MCP**):

| Client | Rule / Skill Layer | One-Click MCP Config Format |
| --- | --- | --- |
| **Cursor** | Native `.cursor/` + `AGENTS.md` + `.agents/skills/` | Standard `mcpServers` JSON |
| **Claude Code** | Native `CLAUDE.md` / `.claude/` + `AGENTS.md` + `.agents/skills/` | `.mcp.json` + `claude mcp add` |
| **Codex** | Native `.codex/` + `AGENTS.md` + `.agents/skills/` | `config.toml` + `codex mcp add` |
| **Trae** | Native `.trae/` + `AGENTS.md` + `.agents/skills/` | Standard `mcpServers` JSON |
| **Antigravity** | Open standard `AGENTS.md` + `.agents/skills/` | Standard `mcpServers` JSON |
| **Windsurf** | `.windsurfrules` pointer + `AGENTS.md` + `.agents/skills/` | Standard `mcpServers` JSON |
| **Cline** | `.clinerules` pointer + `AGENTS.md` + `.agents/skills/` | Standard `mcpServers` JSON |
| **Gemini CLI** | `GEMINI.md` pointer + `AGENTS.md` + `.agents/skills/` | `.gemini/settings.json` + `gemini mcp add` |
| **VS Code (Copilot)** | `.github/copilot-instructions.md` + `AGENTS.md` + `.agents/skills/` | `.vscode/mcp.json` (`servers` + `stdio`) |
| **OpenCode** | Open standard `AGENTS.md` + `.agents/skills/` | `opencode.json` (`mcp.servers` + `local`) |
| **Cherry Studio** | Shared `AGENTS.md` + `.agents/skills/` (preserves `SOUL.md`/`USER.md`/`memory/`) | Copyable STDIO form fields |

---

## Three Ways to Get Started

### 1. For Creators — Use the Desktop Workbench

Download the packaged Windows x64 installer (`AVW-Desktop-0.1.0-x64-Setup.exe`, zero-elevation per-user install, bundled LGPL FFmpeg 7.1.1 + Noto Sans CJK) from GitHub Releases, or build it locally:

```bash
pnpm install
pnpm --filter ./apps/cli build
pnpm desktop:dev
```

Inside the app: click **New Project**, pick your aspect ratio, generation models, and primary AI editor, then open **Project Settings → External AI Collaboration** to copy a zero-install MCP config straight into your favorite AI client.

### 2. For External AI & CLI Users — Create a Project in 60 Seconds

Requires **Node.js 24+** and **pnpm 10+**:

```bash
git clone https://github.com/Fu-Jumping/ai-video-workflow.git
cd ai-video-workflow
pnpm install
pnpm --filter ./apps/cli build

# Move outside the tool repository and initialize a new film project
mkdir -p ../my-film-projects && cd ../my-film-projects
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs init \
  --name "Rainy Alley Bookstall" \
  --ide codex \
  --image gpt-image-2 \
  --video seedance \
  --start-from script

# Assemble read-only prompt sheets, run verification, and push for review
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs content assemble --project "./Rainy Alley Bookstall"
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs verify --project "./Rainy Alley Bookstall" --ide codex
node ../ai-video-workflow/apps/cli/bin/ai-video-workflow.mjs review push --project "./Rainy Alley Bookstall" \
  --title "Initial storyboard draft" \
  --summary "Completed Steps 1-5 and verified frame alignment"
```

> Want to try the full project layout before writing your own? Inspect the bundled sample film in [`examples/官方示例-云上早市/`](examples/官方示例-云上早市/README.md) or run `pnpm run example:verify`.

### 3. For Contributors — Verify Everything Locally

```bash
pnpm audit:public-release:strict   # Zero-exemption privacy, link & asset registry audit
pnpm docs:check-bilingual          # 1:1 EN/ZH documentation parity & zero-symlink check
pnpm verify:v0.2                   # CLI build + VitePress docs build + CLI test suite + example verify
pnpm desktop:build                 # Build Electron main, preload, bundled MCP & renderer
pnpm desktop:test                  # Full Desktop automated test suite
```

---

## What a Generated Film Project Looks Like

```text
<your-film-project>/
├── project.config.yaml                  # Project specs, default models & workflow profile
├── AGENTS.md                            # Shared entry point for all external AI agents
├── .agents/skills/                      # 9 open-standard workflow skills (auto-synced)
├── 00_前期研究/                          # Optional Step 0: sources (SRC-xxxx) & research brief
├── 01_概念策划/                          # Step 1: decision log, story kernel & full script
├── 02_世界设定/                          # Step 2: 1 folder per entity + auto 00_设定总表.md
├── 03_分镜与镜头/                        # Step 3: Scene / Shot Group / Shot / Storyboard tree
├── 04_关键帧生成/                        # Step 4: auto read-only image prompt sheet + keyframes
├── 05_视频生成/                          # Step 5: auto read-only video prompt sheet + clips
├── 06_执行计划/                          # Step 6: execution plan, rough-cut order & EDL
├── 07_发布物料/                          # Step 7: multi-platform titles, copy, tags & covers
├── assets/library/                      # Copied-in external images, videos & reference docs
├── 素材记录/ & 工作记录/                 # Provenance records, batch ledgers & handoff notes
└── _views/obsidian/                     # Optional read-only Obsidian review vault
```

---

## Documentation Map

| Topic | English | 简体中文 |
| --- | --- | --- |
| Docs Home & Quickstart | [Quickstart](docs/en/quickstart/index.md) · [Beginner Init](docs/en/quickstart/beginner-agent-init.md) | [快速开始](docs/zh/quickstart/index.md) · [新手智能体建项](docs/zh/quickstart/beginner-agent-init.md) |
| Director Desktop Guide | [AVW Desktop Guide](docs/en/desktop/index.md) | [桌面工作台指南](docs/zh/desktop/index.md) |
| External AI Collaboration | [11 Clients & Review Loop](docs/en/ide-integrations/external-ai-collaboration.md) · [MCP Adapter](docs/en/contributors/mcp-adapter.md) | [外部 AI 协作与审核闭环](docs/zh/ide-integrations/external-ai-collaboration.md) · [MCP 适配说明](docs/zh/contributors/mcp-adapter.md) |
| Workflow Steps 0–7 | [Workflow Overview](docs/en/workflow/overview.md) · [Impact Analysis](docs/en/workflow/impact-analysis.md) | [工作流总览](docs/zh/workflow/overview.md) · [改前影响分析](docs/zh/workflow/impact-analysis.md) |
| Models & Platforms | [By-Task Model Guide](docs/en/generation-platforms/by-task.md) | [按任务选择生成模型](docs/zh/generation-platforms/by-task.md) |
| Pack Authoring | [Create a Pack](docs/en/creators/create-a-pack.md) | [创建工作流包](docs/zh/creators/create-a-pack.md) |
| Architecture & Contributing | [System Map](docs/en/contributors/workflow-system-map.md) · [Ways to Contribute](docs/en/contributors/ways-to-contribute.md) | [系统全景图](docs/zh/contributors/workflow-system-map.md) · [参与贡献方式](docs/zh/contributors/ways-to-contribute.md) |

---

## Contributing, Governance & Security

We welcome bug reports, workflow packs, model adapters, bilingual documentation improvements, and code pull requests!

- **Contribution Guide**: [CONTRIBUTING.md](CONTRIBUTING.md) | [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)
- **Open-Source Collaborator Skills (for AI coding assistants working on this repo)**: [`.github/skills/README.md`](.github/skills/README.md)
- **Code of Conduct**: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security Policy**: [SECURITY.md](SECURITY.md)
- **Third-Party Licenses & FFmpeg LGPL Notices**: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
- **Changelog**: [CHANGELOG.md](CHANGELOG.md)

## Star History

<a href="https://www.star-history.com/#Fu-Jumping/ai-video-workflow&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Fu-Jumping/ai-video-workflow&type=Date" width="100%" />
 </picture>
</a>

## License

Released under the [MIT License](LICENSE). Bundled third-party components (such as LGPL FFmpeg and OpenH264) retain their respective licenses as documented in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
