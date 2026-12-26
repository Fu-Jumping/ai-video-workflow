<p align="center">
  <strong>English</strong> | <a href="CONTRIBUTING.zh-CN.md">简体中文</a>
</p>

# Contributing to CraneFilm

Thank you for your interest in contributing to **CraneFilm**! Whether you are fixing a bug, refining documentation, contributing a new workflow pack or model adapter, or improving the Desktop workbench and MCP server, this guide explains how the repository works and what checks every pull request must pass.

---

## 1. Repository Boundary: Tool Repository vs. User Film Projects

Please keep this boundary clear before making any changes:

- **This repository (`cranefilm`) is the toolset repository.** It maintains the CLI (`apps/cli`), the Electron Director Desktop workbench (`apps/desktop`), the official workflow pack (`packs/official-ai-video`), public documentation (`docs/`), and one curated public sample project (`examples/官方示例-云上早市/`).
- **Actual film production projects live outside this repository.** Never commit personal short-film projects, generated images/videos, private research drafts, or local state directories (`.cranefilm/`, `.libtv/`) into this repository.

---

## 2. Development Prerequisites & Setup

### Runtime Requirements

- **Node.js**: `24+` (CI runs Node 24 on Ubuntu; Windows Node 24/26 is also supported)
- **pnpm**: `10+` (repository declares `packageManager: pnpm@10.19.0`)
- **Git**: `2.40+`

### Install & Build

```bash
git clone https://github.com/Fu-Jumping/cranefilm.git
cd cranefilm
pnpm install
pnpm --filter ./apps/cli build
```

> **Windows Note (Node 26 / Electron environments):**
> - Before running Desktop tests inside Electron-based terminals or IDEs, clear `ELECTRON_RUN_AS_NODE` so Electron does not run in Node-only mode.
> - On Node 26 under Windows, pass `NODE_OPTIONS="--no-experimental-webstorage"` when running Vitest suites if experimental webstorage warnings/errors occur.
>   ```pwsh
>   $env:ELECTRON_RUN_AS_NODE = ""
>   $env:NODE_OPTIONS = "--no-experimental-webstorage"
>   pnpm desktop:test
>   ```

---

## 3. Full Local Verification Commands

Run the commands matching your change scope before opening a pull request. Commands that touch `apps/cli/dist` should be run sequentially, not in parallel.

| Command | What It Verifies |
| --- | --- |
| `pnpm audit:public-release:strict` | Zero-exemption public compliance audit (`PUB-01`–`PUB-07`): privacy paths, forbidden references, secret patterns, binaries, unsafe install scripts, broken public doc links, and visual asset registry |
| `pnpm docs:check-bilingual` | 1:1 EN/ZH documentation parity (`README`, `CONTRIBUTING`, `docs/en/**` ↔ `docs/zh/**`), zero symlinks, and `.github/skills/*/SKILL.md` frontmatter validity |
| `pnpm verify:v0.2` | CLI build + VitePress docs build (including dead-link check) + full CLI Vitest suite + official example `sync` & `verify` (working tree must remain clean afterward) |
| `pnpm --filter cranefilm exec tsc --noEmit` | Strict TypeScript type-check for CLI |
| `pnpm --filter cranefilm-desktop exec tsc --noEmit` | Strict TypeScript type-check for Desktop |
| `pnpm desktop:build` | Full Electron main, preload, bundled MCP entry, and React renderer build |
| `pnpm desktop:test` | Full Desktop Vitest suite (backend services, UI components, packaging & security contracts) |
| `node --test scripts/audit-public-release.test.mjs` | Self-test suite for the public compliance auditor |

---

## 4. Coding, Documentation & Governance Standards

### Commit Messages (English-Only Conventional Commits)

- Starting **2026-12-24**, **all new commit messages (both subject and body) and Pull Request titles MUST be written in English only** (no CJK characters), using Conventional Commit prefixes (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `ci:`, `build:`, `perf:`, `style:`, `revert:`). Historical commits prior to 2026-12-24 are not rewritten.
- Example: `fix(cli): handle empty duration fields when summarizing storyboards`
- This policy is automatically enforced on Pull Requests by `.github/workflows/pr-title.yml`.

### Engineering & Safety Guardrails

1. **No `RegExp.prototype.exec` in new code**: Extract regex matches with `String.prototype.match` or `String.prototype.matchAll` to stay consistent with repository security and static-audit rules. Never introduce shell-invoking child-process wrappers (such as `exec(`, `execSync(`, or `shell: true`) inside `apps/cli/src/lib/libtv/register.ts`; only allowlisted `execFile` calls with `shell: false` are permitted.
2. **Zero symbolic links**: Never commit symbolic links anywhere in the repository (`docs/`, `.github/`, `packs/`, `apps/`). All files must be real files so Windows clones and Electron packaging stay reliable.
3. **Zero unapproved model/generation credit spend**: Tests, scripts, and CI must never invoke live image, video, LibTV, or Dreamina generation endpoints. Use mocks and fixtures only.
4. **No machine-local paths or secrets**: Always use placeholders such as `<project-path>`, `~`, or `%APPDATA%` in documentation, templates, and tests. Never commit credentials, cookies, or personal directory paths.
5. **Register every new visual/font asset**: Any newly tracked image, SVG, or font file (`.png`, `.jpg`, `.webp`, `.svg`, `.woff2`, `.ttf`, `.otf`) **must** be registered in `REGISTERED_ASSETS` inside `scripts/audit-public-release.mjs` with attribution, license, and purpose, and documented in `THIRD-PARTY-NOTICES.md` if third-party.
6. **Bilingual public documentation parity**: Every public documentation update must keep `README.md` ↔ `README.zh-CN.md`, `CONTRIBUTING.md` ↔ `CONTRIBUTING.zh-CN.md`, and `docs/en/**` ↔ `docs/zh/**` synchronized 1:1. Verify with `pnpm docs:check-bilingual` and `pnpm docs:build`.
7. **Workflow pack & frame alignment invariants**: Keep Step 3 and Step 4 frame-aligned, keep Step 4/5 file contracts intact, keep `packs/official-ai-video/skills/*/SKILL.md` aligned with `packs/official-ai-video/skills-longform/*.md` (all 7 H2 headings), and keep `packs/official-ai-video/workflow/indexes/template-index.md` 1:1 with `packs/official-ai-video/templates/`.
8. **Protect Desktop packaging & CI contracts**: Do not remove required checks from `.github/workflows/ci.yml` or alter `.github/workflows/build-ffmpeg-lgpl.yml` / `apps/desktop/resources/LICENSES/` without updating and verifying `apps/desktop/tests/b4-packaging-and-settings.test.ts`.

---

## 5. Pull Request Workflow

1. **Check existing issues and PRs first** to avoid duplicate work. For larger architectural changes, workflow pack proposals, or new platform adapters, open an Issue first to align on design.
2. **Create a focused topic branch** from `master` (e.g. `feat/short-name` or `fix/short-name`). Keep each PR cohesive and easy to review.
3. **Add or update automated tests** covering every behavior change or bug fix.
4. **Run the verification checklist** locally (`pnpm audit:public-release:strict`, `pnpm docs:check-bilingual`, `pnpm verify:v0.2`, plus Desktop checks if `apps/desktop/` or `.github/` changed).
5. **Fill out `.github/PULL_REQUEST_TEMPLATE.md` completely**, including verification outputs and screenshots for UI changes.
6. **Review and merge**: Maintainers will review your PR. Please address feedback cleanly without force-pushing unrelated refactors.

---

## 6. AI Coding Assistant Collaboration (`.github/skills/`)

Contributors using AI coding assistants (Cursor, Claude Code, Codex, Antigravity, GitHub Copilot, etc.) are welcome! To help your assistant follow repository rules automatically, we maintain dedicated **open-source contributor skills** in [`.github/skills/README.md`](.github/skills/README.md):

- `contrib-create-pr` — Prepare PR descriptions, commit conventions, and local gate runs
- `contrib-create-issue` — Search duplicates and draft sanitized, reproducible issues
- `contrib-docs-sync` — Keep EN/ZH docs 1:1 synchronized and verify builds
- `contrib-public-release-audit` — Run `PUB-01`–`PUB-07`, asset registry, and license checks
- `contrib-author-pack` — Author or extend workflow packs while preserving dual-layer skills and template contracts

> **Important:** `.github/skills/` is strictly for **contributing to this repository**. End-user film production skills live separately in `packs/official-ai-video/skills/`. Human contributors remain fully responsible for reviewing, testing, and standing behind every AI-assisted contribution.

---

## 7. Community & Conduct

All participants are expected to follow our [Code of Conduct](CODE_OF_CONDUCT.md). For security vulnerabilities, please report privately via our [Security Policy](SECURITY.md) instead of opening a public issue.
