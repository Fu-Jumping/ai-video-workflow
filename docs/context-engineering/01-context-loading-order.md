# 01 Context Loading Order

Recommended reading order by task type. Principle: **load stable rules and routing first, then open specialized docs on demand; when uncertain, return to `packs/official-ai-video/workflow/workflow-spec.md`.** `[Universal]`

## 0. Common Starting Point `[CraneFilm-Specific]`

1. Root `AGENTS.md` — Stable cross-agent rules, conversation guidance, worktree discipline, and testing orchestration (canonical guidance wording in [09-conversation-guidance.md](./09-conversation-guidance.md)).
2. `docs/context-engineering/00-project-context.md` — Repo identity, boundaries, confirmation points.
3. [05-task-routing.md](./05-task-routing.md) — Locate your task route.

## 1. Canonical Pack / Templates / Skills Maintenance

```text
packs/official-ai-video/workflow/workflow-spec.md             <- Highest authoritative rules
packs/official-ai-video/workflow/quality-gates.md             <- Quality gates (machine vs. human)
packs/official-ai-video/workflow/indexes/capability-index.md  <- Enhanced-flow capabilities
packs/official-ai-video/skills-longform/<skill>.md            <- Longform content source
packs/official-ai-video/skills/<skill>/SKILL.md               <- Packaged skill bundle (update together)
packs/official-ai-video/templates/<step>/<template>.md        <- Canonical templates
WORKFLOW_OVERVIEW.md §10-§11                                  <- Maintenance & link rules
```

Open specialized specs when relevant: skill packaging contract -> `quality-gates.md` §1.1; platform specs -> `packs/official-ai-video/workflow/indexes/platform-midjourney-v82.md` & `platform-dreamina-canvas.md`; new adapters -> `docs/en/contributors/agent-adapter-contract.md`.

## 2. CLI / Validator Development

```text
apps/cli/src/index.ts                       <- CLI command registry
apps/cli/src/lib/<module>.ts                <- verify / sync / init / impact / deviations / obsidian / libtv / review / ref / dreamina
apps/cli/tests/<module>.test.ts             <- Vitest regression suites
docs/en/contributors/testing.md             <- Test commands & serial execution rules
docs/en/quickstart/verify-and-iterate.md    <- verify --step semantics
docs/en/workflow/supported-deviations.md    <- deviations.yaml behavior
```

## 3. Public Documentation Site (`docs/`)

```text
docs/.vitepress/config.ts                   <- Navigation & bilingual sidebars
docs/en/... and docs/zh/...                 <- Maintain 1:1 EN/ZH parity
docs/context-engineering/README.md          <- Link rules (no Markdown links outside docs/)
```

## 4. Testing / Isolated E2E Retesting

```text
Root AGENTS.md (Testing section)            <- Orchestration red lines
Machine-global skill avw-isolated-e2e-testing <- Full methodology (isolation, matrix, report template)
docs/context-engineering/06-verification-gates.md <- Repo verification gates & summary
docs/context-engineering/07-decisions-and-open-questions.md <- Decisions & open questions
```

## 5. Creative Project Support (Inside a Film Project)

```text
Project AGENTS.md                           <- Reading order & source-of-truth declaration
project.config.yaml                         <- pack, ide, default platforms, workflow flags
文档/智能体工作区/                             <- Shared workspace boundaries & revision tickets
packs/official-ai-video/workflow/step-map.yaml <- Step -> folder mapping
Relevant skills-longform/<skill>.md & templates
docs/en/workflow/step-0N-*.md (or docs/zh/workflow/step-0N-*.md)
```

When switching tasks: cross-step requests -> `packs/official-ai-video/skills-longform/film-workflow.md`; editing completed steps -> `docs/en/workflow/impact-analysis.md`; full rewrite -> `docs/en/workflow/rewrite-handbook.md`.

## 6. When to Stop and Confirm `[Universal]`

- Any trigger listed in [00-project-context.md](./00-project-context.md) §6 (credits, destructive actions, completed steps, deviations, commit/push).
- Any contradiction between code and documentation -> log in [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md) and report; do not silently alter business behavior.
- Tasks outside the routing table -> confirm scope with the user instead of inventing ad-hoc workflows.
