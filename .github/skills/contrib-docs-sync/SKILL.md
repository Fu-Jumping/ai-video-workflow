---
name: contrib-docs-sync
description: Guide external AI assistants to keep English and Simplified Chinese public documentation 1:1 synchronized across README, CONTRIBUTING, and VitePress docs, and pass bilingual parity, dead-link, and public compliance gates.
---

# contrib-docs-sync

Maintain strict 1:1 English (`en`) and Simplified Chinese (`zh`) parity across all public documentation in **`ai-video-workflow`**.

## Scope of Bilingual Public Docs

Every public documentation pair must stay synchronized in both structure and technical facts:

1. `README.md` ↔ `README.zh-CN.md` (must cross-link each other at the top)
2. `CONTRIBUTING.md` ↔ `CONTRIBUTING.zh-CN.md` (must cross-link each other at the top)
3. `docs/en/**` ↔ `docs/zh/**` (100% 1:1 relative file path parity for every `.md` and `.svg`, no orphan pages, no stub files)
4. Single-file bilingual anchor docs: `CODE_OF_CONDUCT.md` and `SECURITY.md` (`#english` and `#简体中文` sections updated together)

> Note: Internal repository contributor guides under `docs/context-engineering/` are excluded from VitePress publishing (`srcExclude` in `docs/.vitepress/config.ts`) and are not part of the `docs/en/` ↔ `docs/zh/` mirror.

## Step-by-Step Workflow

### 1. Audit Diff & Facts First

- Inspect which public documents changed or need new pages.
- Verify every command, flag, MCP tool/resource count, file path, and version number directly against repository source files (`package.json`, `apps/cli/src/`, `apps/desktop/package.json`, `packs/official-ai-video/`) — never guess.
- If adding a new page under `docs/zh/<path>.md`, create the exact matching `docs/en/<path>.md` (and vice versa), and update both `/en/` and `/zh/` sidebars in `docs/.vitepress/config.ts`.

### 2. Preserve Link, Asset & Privacy Rules

- **Relative links or VitePress root-relative links only** in Markdown docs; never use `file://`, `vscode://`, `cursor://`, or OS drive-letter paths.
- **Zero symbolic links**: Copy or author real files; never symlink shared diagrams across `docs/en/` and `docs/zh/`.
- **Register new images/SVGs**: Any new `.png`, `.svg`, `.webp`, or font file under `docs/` or `.github/assets/` must be registered in `REGISTERED_ASSETS` inside `scripts/audit-public-release.mjs` (or `PUB-07` will fail).
- **Use VitePress static root cleanly**: Assets placed under `docs/public/<name>` may be referenced as `/<name>` in VitePress docs.
- **Zero private leaks**: Use placeholders (`<project-path>`, `~`, `%APPDATA%`); avoid referencing gitignored local workspaces or remote shell pipe install commands.

### 3. Translate for Natural Clarity (No Stubs)

- Keep terminology consistent across EN and ZH (e.g., `Director Desktop Workbench` / `导演伴侣桌面工作台`, `Centralized Review` / `集中审核`, `Single Source of Truth` / `唯一事实源`, `Story Kernel` / `故事内核`, `Storyboard` / `分镜`).
- Ensure every `.md` page has substantive body content (> 80 characters after stripping frontmatter) and preserves all tables, command snippets, and warnings on both sides.

### 4. Run All Documentation Verification Gates

Run these three commands and fix every reported issue until all exit `0`:

```bash
pnpm docs:check-bilingual
pnpm docs:build
pnpm audit:public-release:strict
```

Confirm:
- `pnpm docs:check-bilingual` reports 0 missing mirror files, 0 stub pages, 0 symlinks, and valid `.github/skills/*/SKILL.md` frontmatter.
- `pnpm docs:build` completes VitePress build with zero dead links.
- `pnpm audit:public-release:strict` reports 0 blocking and 0 deferred findings.
