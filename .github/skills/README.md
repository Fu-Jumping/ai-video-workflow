# Open-Source Contributor Skills (`.github/skills/`) / 开源协作技能库

This directory provides reusable **Agent Skills** for external AI coding assistants contributing to the **`ai-video-workflow` tool repository**.

本目录存放面向外部 AI 编程助手的**本仓库开源维护与贡献专用技能**。

---

## Strict Boundary Isolation / 职责严格隔离

| Location | Audience & Purpose | Synced into User Projects? |
| --- | --- | --- |
| **`.github/skills/`** (this folder) | Open-source maintainers and contributors working on **`ai-video-workflow` itself** (PRs, Issues, bilingual docs, release compliance, workflow pack authoring). | **No** — physically isolated from user projects. |
| **`packs/official-ai-video/skills/`** | Filmmakers and external AI agents working inside a **generated film project** (Steps 0–7 production skills). | **Yes** — synced by `init` / `sync` into `<film-project>/.agents/skills/`. |

> Never create symbolic links between `.github/skills/` and `packs/official-ai-video/skills/`. Keep both directories as real files for Windows compatibility and clean separation of concerns.

---

## Available Contributor Skills / 可用协作技能一览

| Skill | Path | When to Use / 适用场景 |
| --- | --- | --- |
| **`contrib-create-pr`** | `.github/skills/contrib-create-pr/SKILL.md` | Preparing a Pull Request: branch hygiene, Simplified Chinese Conventional Commits, local gates, and filling `.github/PULL_REQUEST_TEMPLATE.md` (never auto-commits/pushes). |
| **`contrib-create-issue`** | `.github/skills/contrib-create-issue/SKILL.md` | Drafting a bug report, feature request, proposal, or docs feedback: duplicate search, matching `.github/ISSUE_TEMPLATE/*.yml`, and automatic secret/path sanitization. |
| **`contrib-docs-sync`** | `.github/skills/contrib-docs-sync/SKILL.md` | Synchronizing EN/ZH public documentation (`README*`, `CONTRIBUTING*`, `docs/en/**` ↔ `docs/zh/**`) and passing `pnpm docs:check-bilingual`, `pnpm docs:build`, and `pnpm audit:public-release:strict`. |
| **`contrib-public-release-audit`** | `.github/skills/contrib-public-release-audit/SKILL.md` | Running pre-PR and pre-release public compliance audits (`PUB-01`–`PUB-07`), `REGISTERED_ASSETS` checks, LGPL packaging verification, and zero-credit-spend verification. |
| **`contrib-author-pack`** | `.github/skills/contrib-author-pack/SKILL.md` | Creating or extending workflow packs and model adapters while preserving the 9 dual-layer skills (7 aligned H2 headings), `template-index.md` 1:1 parity, and link-safety rules. |

---

## How to Invoke in Popular AI Clients / 在常用 AI 客户端中使用

All skills follow the open `SKILL.md` YAML frontmatter specification (`name` + `description`):

- **Cursor**: Reference `.github/skills/<skill-name>/SKILL.md` with `@` in Chat/Composer (e.g. `@.github/skills/contrib-create-pr/SKILL.md`), or ask Cursor to read the target `SKILL.md` before executing the task.
- **Claude Code**: Ask Claude Code to read `.github/skills/<skill-name>/SKILL.md` before preparing a PR, syncing docs, or auditing a release.
- **Codex**: Point Codex at `.github/skills/<skill-name>/SKILL.md` in your task prompt; Codex natively understands the frontmatter and step checklists.
- **Antigravity**: Mention the skill path `.github/skills/<skill-name>/SKILL.md` or instruct the agent to load the matching contributor skill for the task.
- **GitHub Copilot (VS Code)**: Attach `.github/skills/<skill-name>/SKILL.md` as chat context (`#file:.github/skills/<skill-name>/SKILL.md`) before generating PR text, issues, or doc updates.

> **Human Accountability Reminder / 人工把关提醒:** AI assistants accelerate drafting and verification, but human contributors must always review diffs, verify real command outputs, and explicitly authorize any `git commit`, `git push`, or PR submission.
