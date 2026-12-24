# 08 Portability Guide

Every rule and section in `docs/context-engineering/` is tagged so other repositories can extract a clean **minimal context-engineering skeleton** without accidentally copying CraneFilm-specific contracts.

## 1. Annotation Taxonomy `[Universal]`

| Tag | Meaning | Portability |
| --- | --- | --- |
| `[Universal]` (`[通用规则]`) | Repo-agnostic engineering practice reusable anywhere | Copy directly |
| `[CraneFilm-Specific]` (`[AVW 专用]`) | Depends on CraneFilm's real workflow contracts (Steps 0–7, shots, `@` anchors, `verify`, etc.) | Reuse the layer concept, not the content |
| `[Temporary]` (`[临时决策]`) | Tactical choice solving a current constraint; revisit if constraints change | Do not copy |
| `[Open]` (`[待确认]`) | Discrepancy or unresolved question | Do not copy |

## 2. Minimal Portable Skeleton `[Universal]`

```text
docs/context-engineering/
├── README.md                           # L0 Index: 3-minute onboarding + authority hierarchy
├── 00-project-context.md               # L1 Identity, boundaries, source-of-truth layers, confirmation gates
├── 01-context-loading-order.md         # L1 Reading sequence per task type
├── 02-workflow-map.md                  # L2 End-to-end lifecycle + inheritance + change propagation
├── 03-step-contracts.md                # L2 Per-step inputs, outputs, review gates, verification, forbidden edits
├── 04-domain-glossary.md               # L3 Real domain terminology only
├── 05-task-routing.md                  # L2 Task -> required docs -> editable files -> verification
├── 06-verification-gates.md            # L4 Change-type x verification matrix + E2E rules
├── 07-decisions-and-open-questions.md  # L4 Engineering decision log & gap registry
├── 08-portability-guide.md             # L5 Annotation taxonomy & portability skeleton (this file)
├── 09-conversation-guidance.md         # L4 Agent conversation guidance canon
├── 10-manual-testing-guide.md          # L4 Human interactive QA guide
└── templates/                          # L5 Copy-ready working templates
```

Root entrypoint principles:

1. Keep root `AGENTS.md` short and stable: universal rules, context-engineering entrypoints, and mandatory stop-and-confirm triggers.
2. Every rule must trace to real code, tests, templates, or decisions — never invent requirements.
3. Declare a single authority hierarchy so context maps never fork the specification.
4. Define minimum vs. full verification gates per change type.
5. Register discrepancies in the decision log instead of silently altering business behavior.

## 3. Transferable Practices Worth Reusing `[Universal]`

1. **Source-of-truth layering**: Explicitly separate canonical sources, generated runtime mirrors, read-only viewing projections, and local execution caches.
2. **Machine vs. Human gate split**: Clearly state what automated checks prove and what still requires human/agent judgment.
3. **Explicit deviation registry (`deviations.yaml`)**: Exceptions must be visible and justified rather than silently bypassed.
4. **Isolated E2E red lines**: Test workers see only the repo link, clean workspace, and initial brief; comparison happens post-run in the orchestrator.
5. **Tabular change propagation**: Document upstream -> downstream impact as a scannable matrix rather than prose.
6. **Documented expected interim errors**: Explicitly list benign step-by-step errors (e.g., Step 3 before Step 4 exists) to prevent agents from fighting the validator.

## 4. Non-Portable Project Specifics `[CraneFilm-Specific]`

- Step 0–7 contracts, 3-section/5-section prompt schemas, shot/segment/keyframe caps, 30s creative cap, default no-music/no-subtitles rules.
- `@角色名三视图` / `@场景名场景图` anchor syntax, `SRC-xxxx` IDs, and Seedance/Midjourney/Dreamina platform rules.
- Specific CLI subcommands, 13-platform enum, and Chinese step folder names (`00_前期研究/`, etc.).
- VitePress link constraints, pnpm workspace scripts, and machine-local `<local-test-root>` conventions.
- Project-specific tactical decisions and open questions.

## 5. Adoption Steps for Another Repo `[Universal]`

1. Survey the target repository's real architecture, source of truth, build/test commands, and generated paths first.
2. Instantiate only the skeleton layers that genuinely exist in the target project.
3. Tag universal vs. project-specific rules from day one.
4. Keep root `AGENTS.md` lean and align verification matrices with actual CI commands.
