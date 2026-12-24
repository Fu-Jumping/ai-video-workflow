# Context Engineering

This directory is the AI context system for the `cranefilm` tool repository. It helps any newly joining agent understand the repository architecture, find the right entrypoints, respect modification boundaries, and run the required verification gates within minutes.

## Relationship to Authoritative Specifications

This directory provides **maps, routing, boundaries, and verification gates** — it never duplicates full rule bodies. On conflict, follow this authority order:

1. `packs/official-ai-video/workflow/workflow-spec.md` (Canonical Workflow Specification)
2. `packs/official-ai-video/workflow/quality-gates.md` (Quality Gates)
3. Step-specific `packs/official-ai-video/skills-longform/*.md`
4. This directory (`docs/context-engineering/`)
5. Public documentation site pages under `docs/en/` and `docs/zh/`

Tag meanings (`[通用规则]` / Universal, `[AVW 专用]` / CraneFilm-specific, `[临时决策]` / Temporary, `[待确认]` / Open) are defined in [08-portability-guide.md](./08-portability-guide.md).

## Link & Path Conventions

- Clickable Markdown links: point **only** to files inside `docs/`.
- Backtick-wrapped paths (e.g. `packs/official-ai-video/workflow/workflow-spec.md`): always **repository-root relative paths** pointing outside `docs/`. Do not use Markdown links for targets outside `docs/` because `pnpm docs:build` VitePress dead-link checks reject them. `[Temporary]`

## 3-Minute Onboarding Path

1. [00-project-context.md](./00-project-context.md) — What this repository is, what you may edit, and what is off-limits.
2. [05-task-routing.md](./05-task-routing.md) — Look up your task type for required reading, editable scope, and verification commands.
3. [06-verification-gates.md](./06-verification-gates.md) — How to verify changes before reporting completion.

For desktop UI design or changes, also read the [Desktop UI Design Guide](./desktop-review/design-guide.md) and [Desktop Structured Review Design Index](./desktop-review/README.md).

Agents supporting creative projects outside this repository only need [00-project-context.md](./00-project-context.md) and [02-workflow-map.md](./02-workflow-map.md).

## File Inventory

| File | Layer | Summary |
| --- | --- | --- |
| [00-project-context.md](./00-project-context.md) | L1 Project Context | Repo identity, dual-repo model, source-of-truth layers, boundaries, confirmation gates |
| [01-context-loading-order.md](./01-context-loading-order.md) | L1 Loading Order | Recommended reading sequence by task type and role |
| [02-workflow-map.md](./02-workflow-map.md) | L2 Workflow Map | Step 0–7 overview, inheritance chain, change propagation, review loop |
| [03-step-contracts.md](./03-step-contracts.md) | L2 Step Contracts | Per-step inputs, outputs, review checkpoints, verification, desktop contracts |
| [04-domain-glossary.md](./04-domain-glossary.md) | L3 Glossary | Quick reference for real CraneFilm domain concepts |
| [05-task-routing.md](./05-task-routing.md) | L2 Task Routing | Task type -> required docs -> editable files -> verification |
| [06-verification-gates.md](./06-verification-gates.md) | L4 Verification | Change-type verification matrix + isolated E2E methodology |
| [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md) | L4 Decision Log | Engineering decisions (`D1`–`D69`) and open questions (`Q` entries; historical archive in Chinese + English updates) |
| [08-portability-guide.md](./08-portability-guide.md) | L5 Portability | Annotation taxonomy and minimal portable context skeleton |
| [09-conversation-guidance.md](./09-conversation-guidance.md) | L4 Behavior Gate | Canonical beginner orientation, status footer, and onboarding guidance |
| [10-manual-testing-guide.md](./10-manual-testing-guide.md) | L4 Manual QA | Human interactive testing guide from clean clone and global CLI install |
| [desktop-review/](./desktop-review/README.md) | Desktop Design | Archival Chinese design specs, rollout notes, and interaction guide |
| `templates/` | L5 Templates | Brief, source card, review record, change request, and isolated test report templates |

## Boundary with Public Docs

- This directory is internal contributor/agent collaboration documentation and is excluded from the public VitePress site (`srcExclude`). Local working plans and private notes live in gitignored directories (see root `.gitignore`).
- `docs/en/contributors/workflow-system-map.md` and `docs/zh/contributors/workflow-system-map.md` explain the system to human readers.
- `WORKFLOW_OVERVIEW.md` and root `README.md` provide top-level overviews indexed by this directory.
- Machine-global skill `avw-isolated-e2e-testing` holds the full isolated E2E methodology; [06-verification-gates.md](./06-verification-gates.md) summarizes repo-specific execution points.

## Maintenance Rules `[Universal]`

1. Update corresponding pointers and summaries here whenever upstream pack rules, CLI behavior, or CI gates change.
2. Every rule must trace to a real file, test, template, or recorded decision; never invent steps, folders, commands, or models.
3. On conflict with `packs/official-ai-video/`, treat the pack as authoritative and register the gap in [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md).
4. Keep template files lightweight and copy-ready; never expand templates into specifications.
