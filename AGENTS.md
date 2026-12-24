# AGENTS

Use the `official-ai-video` pack as the default workflow pack.

- Keep Step 3 and Step 4 frame-aligned.
- Keep Step 4 file contracts intact.
- Default to enhanced flow unless a project explicitly disables it.
- Use relative links only.
- Commit messages (both subject and body) MUST be written in **English only**, following Conventional Commits (e.g. `feat(cli): ...`, `fix(desktop): ...`), preserving code identifiers, paths, and `Q/H/D/F` IDs (D68, effective 2026-12-24; historical commits are not rewritten).

## Context Engineering

Project maps, task routing, and verification gates for all agents live in `docs/context-engineering/`. Read its README first (3-minute onboarding path):

1. `docs/context-engineering/00-project-context.md` — Repository identity, modification boundaries, and mandatory confirmation points.
2. `docs/context-engineering/05-task-routing.md` — Task type -> required reading -> editable files -> required verification.
3. `docs/context-engineering/06-verification-gates.md` — Verification commands and release gates after edits.

When rules conflict, `packs/official-ai-video/workflow/workflow-spec.md` is the highest authority; context-engineering documents are maps, not a second specification.

## Mandatory Stop-and-Confirm Scenarios

Stop and request explicit user confirmation before any of the following:

- Any action that consumes generation credits (image/video generation, real LibTV or Dreamina execution).
- Destructive actions (`--force` deletion, reset, or overwriting user files).
- Modifying completed workflow steps (run impact analysis first and report the impact before editing).
- Unconfirmed Step 1 creative decisions: complete the decision interview (`01_概念策划/00_决策记录.md`) before drafting the story kernel or script; do not write Step 1 prose before P0 decisions are confirmed or explicitly delegated.
- Registering workflow deviations (`deviations.yaml`) or relaxing default contracts.
- `git commit` or `git push`.
- Discrepancies between rules and actual code/docs: log an open question in `docs/context-engineering/07-decisions-and-open-questions.md` and report it instead of silently altering behavior.

## Conversation Guidance (Beginner Safeguards)

- When a user is new to this repo or asks exploratory questions, open with 2–3 sentences explaining the working-location model (this repository is the tool repository for maintaining the workflow product itself; creation projects are generated elsewhere by the CLI, and all creative work happens inside the project directory), then offer clear next-step options.
- End every substantive reply with a two-line blockquote status footer: `> **【当前】** <位置与状态>` and `> **【下一步】** <具体动作>` (or localized equivalent matching the user's language), keeping one concise point per line.
- Point only to real commands, files, and gates without restating full gate text. Full canon: `docs/context-engineering/09-conversation-guidance.md`.

### Decision Request Formatting

- When asking the user to decide, explain plainly: what needs to be decided, the available options, the direct impact of each option, and the recommended choice.
- Ask one core decision at a time; do not dump implementation details, internal jargon, code IDs, or file paths beforehand.
- Execute directly when no decision is needed; only ask for confirmation when a choice changes product rules, data-safety boundaries, or scope.

## Multi-Stage Worktree Rules

- **Create the worktree before writing prompts**: Any task brief handed to a stage execution session may only be delivered after the corresponding worktree has been created and its base commit verified on disk. Never hand off a prompt asking the worker to create its own worktree.
- Before creating a worktree, run four read-only checks: `git worktree list --porcelain`, `git for-each-ref refs/heads`, whether the target directory exists, and whether the target branch exists. Stop and report on any conflict — never reuse, overwrite, or rename around a conflict.
- Record and embed in the task brief immediately after creation: worktree absolute path, stage branch name, and base HEAD (must match live main-branch HEAD).
- One stage per worktree; the primary working tree serves only as the integration target and is not used for direct stage implementation.
- For desktop stages, once layered tests are green, scope boundaries are clean, and zero-external-call assertions hold, the orchestrating session merges into the designated integration branch and removes the stage worktree and branch (`git worktree remove` + `git branch -d`). Only anomalies escalate; never push to remote without confirmation, and new or modified file contracts still require explicit user approval before registration.

### Desktop Track Addendum (Effective 2026-10-26)

- All desktop build worktrees live under an external sibling worktree root (`<worktree-root>`, machine-local) outside this repository; one worktree per stage/wave, cleaned up after merge.
- **No pending decisions gate**: All open decisions for the current wave must be resolved in the main conversation before writing execution prompts.
- Every task brief must state three hard red lines: **do not merge into the main branch unilaterally** (only the orchestrator merges after passing gates); **do not push to remote**; **do not spend generation credits** (real model calls require separate user authorization).
- When a worktree session finishes with zero open decisions, it returns a concise report covering five items: what was done / files modified / checks run and results / known issues and limits / next steps.
- Parallelizable waves may run in separate worktrees on separate branches; the orchestrator sequences merges cleanly.
- Desktop stage plans live in the gitignored local planning directory (`desktop-execution-plan-v1.md`, never tracked in git).
- **Subagent execution mode (approved 2026-10-28; auto-merge policy revised 2026-10-29)**: The orchestrator may dispatch subagents (including workflow-orchestrated subagents under identical rules) directly into a worktree path. Subagents commit only on their stage branch, never merge or push; the orchestrator independently verifies gates before merging, and spawns a fresh context-isolated subagent whenever independent review is needed.

## Testing

### Trigger

When the user says they want to test, retest, or run end-to-end verification, follow the machine-global skill `avw-isolated-e2e-testing`. Do not improvise a separate test method.

### Required Process

1. Load and read `avw-isolated-e2e-testing`.
2. Act as the main/orchestrator conversation.
3. Prepare an isolated test context:
   - A fresh test directory under the machine's isolated test root `<local-test-root>` outside the repository (machine-agnostic rule registered in `docs/context-engineering/07-decisions-and-open-questions.md` D12).
   - An initial idea file.
   - A repository link or a local bare-mirror link that simulates the published remote.
   - A test config file if a real external resource (for example a LibTV test canvas) is needed.
4. Start a `general-purpose` subagent with a self-contained task book.
5. The subagent task book may contain only:
   - repository link
   - test directory
   - initial idea path
   - scenario list
   - report requirements
6. The subagent must not receive:
   - the local working tree as its project source
   - reference project materials
   - historical test reports
   - existing production outputs
7. After the subagent returns, the main conversation performs comparison, review, issue classification, and final report.
8. Do not generate or consume credits unless the user explicitly allows it.

### Prompt Formatting Rules

- A main-conversation test prompt should be delivered as **one single text code block**.
- Do not nest triple backticks inside that block.
- Use indentation or plain text for commands and paths inside the block.
- Separate the main prompt from the subagent task book clearly, but keep both inside the same single code block when delivering the main prompt.
- The subagent task book should be self-contained and must not include reference project information.
