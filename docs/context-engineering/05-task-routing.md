# 05 Task Routing

Task type -> required reading -> editable scope -> mandatory verification. Prerequisites: [01-context-loading-order.md](./01-context-loading-order.md).

Path convention: backtick paths are repo-root relative; Markdown links stay inside `docs/`. **"Editable scope" is the default authorization boundary — stop and ask before crossing it** ([00-project-context.md](./00-project-context.md) §6).

## A. Creative Project Tasks (Inside an External Film Project)

### A1 Initialize a New Creative Project

| Field | Details |
| --- | --- |
| Read | `docs/en/quickstart/beginner-agent-init.md`, `docs/en/quickstart/index.md`, [02-workflow-map.md](./02-workflow-map.md) |
| Edit | New project folder outside this tool repo (confirm parent directory first; never run `init` inside the tool repo) |
| Verify | Follow `init` next steps; run `verify --step 0` (or active start step) and `doctor` |

### A2 Start from an Idea (Lightweight, No Research)

| Field | Details |
| --- | --- |
| Read | `packs/official-ai-video/skills-longform/film-planner.md`, Step 1 templates, [03-step-contracts.md](./03-step-contracts.md) Step 1 |
| Edit | Project `01_概念策划/`; proceed downstream only after confirmation |
| Verify | Complete `01_概念策划/00_决策记录.md` P0 interview first -> `verify --step 1` -> human review of story kernel |

### A3 Start from Research Materials (Default Research Mode)

| Field | Details |
| --- | --- |
| Read | `docs/en/workflow/step-00-research.md`, `packs/official-ai-video/skills-longform/film-researcher.md`, [03-step-contracts.md](./03-step-contracts.md) Step 0 |
| Edit | Project `00_前期研究/`; archive sources via `research ingest` / `inbox` |
| Verify | `verify --step 0`; human approval of fact/inference/adaptation boundaries in `04_创作简报.md` |

### A4 Revise Concept or Script (Step 1)

| Field | Details |
| --- | --- |
| Read | [02-workflow-map.md](./02-workflow-map.md) §3–§4, `docs/en/workflow/impact-analysis.md` |
| Edit | `01_概念策划/` and affected downstream files |
| Verify | Report impact analysis first -> edit -> full `verify` (+ `export-obsidian` / `verify-obsidian` if view exists) |

### A5 Revise Storyboard & Shots (Step 3)

| Field | Details |
| --- | --- |
| Read | `packs/official-ai-video/skills-longform/film-storyboarder.md`, `docs/en/workflow/step-03-storyboard.md`, [03-step-contracts.md](./03-step-contracts.md) Step 3 |
| Edit | `03_分镜与镜头/` (sole text source; run `content assemble` afterwards to refresh tables, video preview, and 04/05 master sheets) |
| Verify | `content assemble` + `verify --step 3` (or full `verify`); external agents run `review push`; `clean-view --dry-run` before rebuilding Obsidian views after renumbering |

### A6 Keyframes & Reference Assets (Step 2 / Step 4)

| Field | Details |
| --- | --- |
| Read | `packs/official-ai-video/skills-longform/film-setter.md`, `film-image-prompter.md`, `quality-gates.md` §1.2/§4, [04-domain-glossary.md](./04-domain-glossary.md) |
| Edit | `02_世界设定/<类别>/<对象名>/00_<对象名>.md`, keyframe blocks in `03_分镜与镜头/` (never hand-edit `00_设定总表.md` or `04_关键帧生成/00_图片发片提示词总单.md`) |
| Verify | `content assemble` + `verify --step 2` / `--step 4`; LibTV flow: `libtv review` -> `libtv refine --allow-generation` (user-confirmed) -> `libtv approve`; run `impact --image <node>` when execution images change |

### A7 Author Video Prompts (Step 5)

| Field | Details |
| --- | --- |
| Read | `packs/official-ai-video/skills-longform/film-video-prompter.md`, `workflow-spec.md` §3.2, [03-step-contracts.md](./03-step-contracts.md) Step 5 |
| Edit | Shot summary manual blocks and segment video snippets in `03_分镜与镜头/` -> run `content assemble` (never hand-edit `05_视频生成/00_视频发片提示词总单.md`) |
| Verify | `verify --step 5`; `libtv verify-order` (for LibTV); human continuity check |

### A8 Adjust Platform Execution Settings

| Field | Details |
| --- | --- |
| Read | [04-domain-glossary.md](./04-domain-glossary.md), `quality-gates.md` §4.6 (Midjourney) & §5.3 (Step 5) |
| Edit | Step 4/5 platform settings sections in source files / `project.config.yaml` |
| Verify | Full `verify`; zero secrets, accounts, or local paths |

### A9 Apply Review Feedback / Revision Tickets

| Field | Details |
| --- | --- |
| Read | [02-workflow-map.md](./02-workflow-map.md) §4–§5, project `文档/智能体工作区/待返修批注.md` (or `cranefilm review annotations` / MCP `list_open_annotations`), [templates/step-review-record.md](./templates/step-review-record.md) |
| Edit | Targeted step source files and impacted downstream files |
| Verify | `content assemble` + `verify` + `review push --resolves <ANN-xxx>` (or MCP `review_push`); report impact analysis first for cross-step edits |

### A10 Workflow Deviation Requests

| Field | Details |
| --- | --- |
| Read | [09-conversation-guidance.md](./09-conversation-guidance.md) §5, `docs/en/workflow/supported-deviations.md` |
| Edit | `deviations.yaml` (after confirmation) and explicitly approved step files |
| Verify | `deviation list` shows reason; `verify` passes while unregistered violations still fail |

## B. Tool Repository Tasks (Inside `cranefilm`)

For desktop UI layout/interaction work, follow [B9 Desktop UI Design & Implementation](#b9-desktop-ui-design--implementation).

### B1 Canonical Pack Rules / Templates / Skills

| Field | Details |
| --- | --- |
| Read | [01-context-loading-order.md](./01-context-loading-order.md) §1 |
| Edit | `packs/official-ai-video/` (update longform + `SKILL.md` together) and sync mirrors |
| Verify | `pnpm verify:v0.2` (`build` + `test` + `example:verify`, including `template-compliance`) |

### B2 CLI / Validator Development

| Field | Details |
| --- | --- |
| Read | [01-context-loading-order.md](./01-context-loading-order.md) §2; target `src/` and `tests/` |
| Edit | `apps/cli/src/`, `apps/cli/tests/` (every fix requires automated regression tests) |
| Verify | `pnpm --filter cranefilm exec tsc --noEmit` -> `pnpm verify:v0.2` (serial) + `pnpm audit:public-release:strict` |

### B3 Platform Enums & Specs (Tool Side)

| Field | Details |
| --- | --- |
| Read | `apps/cli/src/lib/constants.ts` (13 `SUPPORTED_PLATFORMS`), `apps/cli/src/lib/types.ts`, `README.md` |
| Edit | Platform enums and platform index docs (`platform-midjourney-v82.md`, `platform-dreamina-canvas.md`) |
| Verify | `pnpm verify:v0.2` + verify CLI and doc parity |

### B4 Testing / Isolated E2E Retesting

| Field | Details |
| --- | --- |
| Read | Root `AGENTS.md` (Testing), machine-global skill `avw-isolated-e2e-testing`, [06-verification-gates.md](./06-verification-gates.md), [templates/isolated-test-report.md](./templates/isolated-test-report.md) |
| Edit | Fresh subfolder under machine-local `<local-test-root>` (D12) |
| Verify | Strict isolation red lines; zero credits spent; main conversation reviews and classifies findings |

### B5 Public Documentation Site (`docs/`)

| Field | Details |
| --- | --- |
| Read | [01-context-loading-order.md](./01-context-loading-order.md) §3, [README.md](./README.md) link rules |
| Edit | `docs/en/` and `docs/zh/` (1:1 parity), `docs/.vitepress/config.ts` |
| Verify | `pnpm docs:check-bilingual`, `pnpm docs:build`, `pnpm audit:public-release:strict` |

### B6 Bug Diagnosis

| Field | Details |
| --- | --- |
| Read | Relevant `apps/cli/` or `apps/desktop/` sources/tests + [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md) |
| Edit | **Read-only** during diagnosis; move to B2/B9 after confirming the fix |
| Verify | Minimal repro -> root cause -> fix with regression test |

### B7 Adapters (Obsidian / LibTV / Dreamina / MCP / IDEs)

| Field | Details |
| --- | --- |
| Read | `docs/en/contributors/adapter-boundaries.md`, `agent-adapter-contract.md`, and relevant adapter docs |
| Edit | Adapter modules, tests, and docs (specify inputs, outputs, sync direction, rollback, and verification) |
| Verify | Adapter test suites + `pnpm verify:v0.2`; Step 3/4 alignment and Step 4 contracts intact |

### B8 Repository Onboarding / First-Touch Questions

| Field | Details |
| --- | --- |
| Read | [09-conversation-guidance.md](./09-conversation-guidance.md), `docs/en/quickstart/beginner-agent-init.md` |
| Edit | Read-only conversation guidance; hand off to A1 if user initiates project creation |
| Verify | Matches canonical guidance; `pnpm docs:build` if docs change |

### B9 Desktop UI Design & Implementation

| Field | Details |
| --- | --- |
| Read | [Desktop Design Guide](./desktop-review/design-guide.md), [Rollout Plan](./desktop-review/rollout-plan.md), actual routes/pages/services; for Step 3 also read [Storyboard Spec](./desktop-review/storyboard-spec.md) |
| Edit | `apps/desktop/` modules and tests within the approved worktree scope (new file contracts, permissions, or persistence changes require approval first) |
| Verify | `pnpm --filter cranefilm-desktop exec tsc --noEmit`, `pnpm desktop:build`, `pnpm desktop:test`, `pnpm audit:public-release:strict`, plus `tests/i18n-completeness.test.ts` across all 6 locales (`zh-CN` / `zh-TW` / `en` / `ja` / `fr` / `es`) and visual verification across dark/light themes |

## Unmatched Tasks `[Universal]`

1. Verify whether the request actually belongs to this repository or a creative project; if unsure, ask.
2. Split multi-part tasks and route each part cleanly.
3. Never invent ad-hoc processes — stop and confirm per [00-project-context.md](./00-project-context.md) §6.
