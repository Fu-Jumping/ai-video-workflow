# Ways to Contribute

**AI Video Workflow** welcomes contributions from developers, AI film directors, prompt engineers, workflow designers, and technical writers. You do not need to modify the entire stack to make a high-impact contribution — choose the track that matches your strengths.

## Four Contribution Tracks

### 1. Code Features & Bug Fixes (`apps/cli/` & `apps/desktop/`)

Help harden the deterministic CLI, MCP server, and Electron + React director workbench:

- **CLI & MCP (`apps/cli/`)**: verification rules, Prompt Linter checks, content tree assembly (`content assemble`), media ingest/prune/backup utilities, Obsidian projection, and read-only MCP diagnostics.
- **Director Desktop (`apps/desktop/`)**: darkroom UI ergonomics, centralized review (`#/review`) diff accuracy, reference library & picking flows, rough-cut timeline editing, and local FFmpeg / NLE export reliability.
- **Good first places to look**: open issues labeled `good first issue`, error message clarity, Windows/macOS cross-platform path edge cases, and regression tests in `apps/cli/tests/` and `apps/desktop/`.

### 2. Custom Workflow Packs (`packs/` & `scaffolds/workflow-pack/`)

You do not need to touch TypeScript to contribute a domain-specific film production methodology (such as documentary shorts, product commercials, anime serials, or 3D explainer pipelines):

- Scaffold a pack with `ai-video-workflow new-pack --name <pack-name>`.
- Author aligned rules, dual-layer skills (`skills-longform/` + `skills/<skill>/SKILL.md`), delivery templates (`templates/`), and validation checks (`checks/`).
- Follow the pack authoring guides: [Create a Pack](../creators/create-a-pack.md), [Write Rules](../creators/write-rules.md), [Write Skills](../creators/write-skills.md), and [Write Templates](../creators/write-templates.md).

### 3. Generation Models & External AI Adapters

As AI image/video models and coding agents evolve, adapter contributions keep the workflow universal without fragmenting creative truth:

- **Generation model specs & catalogs**: add or update model guidance in [Models & Platforms by Task](../generation-platforms/by-task.md), pack indexes, and model parameter checks — remembering that the model decides output quality while channels only connect.
- **External AI client & asset adapters**: improve rule sync, MCP configuration templates, or non-destructive asset bridges while strictly obeying the [Adapter Boundaries](./adapter-boundaries.md) and [Agent Adapter Contract](./agent-adapter-contract.md).

### 4. Bilingual Documentation & Sample Films (`docs/` & `examples/`)

Clear examples and 1:1 bilingual docs directly lower the bar for new directors:

- Keep `docs/en/` and `docs/zh/` in strict **1:1 file parity** (every English page has a matching Chinese counterpart, with zero symlinks and zero broken relative links).
- Contribute walkthroughs, troubleshooting notes, or compact public sample projects demonstrating real Steps 0–7 production patterns (with zero copyrighted or unattributed third-party assets).

## Repository Collaboration Guides & Open-Source Skills

Before opening a pull request, read the repository-level governance and open-source collaboration cards on GitHub:

- Contribution workflow & PR checklist: [CONTRIBUTING.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CONTRIBUTING.md) · [CONTRIBUTING.zh-CN.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CONTRIBUTING.zh-CN.md)
- Open-source collaborator skills (for AI coding assistants working inside this repo): [.github/skills/README.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/.github/skills/README.md)
- Security & privacy boundaries: [SECURITY.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/SECURITY.md)
- Community standards: [CODE_OF_CONDUCT.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CODE_OF_CONDUCT.md)

## Required Local Verification Gates

Run checks **serially** (CLI tests and example scripts share `apps/cli/dist`) before submitting a PR:

```powershell
# 1. Zero-exemption public-release compliance (privacy paths, links, secrets, asset registry)
pnpm audit:public-release:strict

# 2. Bilingual 1:1 docs parity & VitePress build (0 errors, 0 dead links)
pnpm docs:check-bilingual
pnpm docs:build

# 3. CLI build, test suite, and official example verification
pnpm verify:v0.2

# 4. Desktop build & automated test suite (when touching apps/desktop or shared CLI libs)
pnpm desktop:build
pnpm desktop:test

# 5. Whitespace & diff hygiene
git diff --check
```

> Never spend real AI generation credits (LibTV, Dreamina, Midjourney, etc.) in automated tests or CI. Always use mocked backends and zero-credit fixtures.

## Related Reading

- [Workflow System Map](./workflow-system-map.md)
- [Repo Architecture](./repo-architecture.md)
- [Testing & Quality Gates](./testing.md)
- [Release Process](./release-process.md)
