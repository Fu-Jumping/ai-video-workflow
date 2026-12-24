# 10 Manual Interactive Testing Guide (From Clean Clone)

This guide is for **human QA testers** (typically the maintainer) walking through a clean clone, global CLI installation, and live multi-turn agent conversation to validate the true first-time user experience. `[CraneFilm-Specific]`

Complement to automated isolated E2E ([06-verification-gates.md](./06-verification-gates.md) §4): manual live QA specifically evaluates three dimensions automated subagents cannot judge:
1. **Conversational feel**: Whether orientation, status footers, and confirmation gates feel natural and low-noise.
2. **Global CLI install path**: `npm install -g apps/cli` + external `--project` invocations.
3. **Real session handoff**: Opening a fresh agent session inside the newly initialized project directory ([09-conversation-guidance.md](./09-conversation-guidance.md) §2).

## 1. Pre-Flight Checklist

- `pnpm verify:v0.2` passes cleanly.
- Working tree is clean (`git status`).
- Choose scope: **Minimal Round** (`M1`–`M5`, ~30 min) or **Full Round** (`M1`–`M8`); `M9` (real LibTV) is off by default.
- Never spend real generation credits without explicit budget approval.

## 2. Prepare an Isolated Workspace (~10 min)

### 2.1 Test Folder & Initial Idea

```text
<local-test-root>\avw-manual-YYYYMMDD\   # Machine-local test root (D12)
├── idea.md
└── REPORT.md
```

Sample `idea.md` (concept level only — theme, format, shot count, style, no pre-written prompts):

```text
Theme: A late-night bowl of oden at a quiet convenience store
Format: Vertical 9:16, 30 seconds, 4 shots
Style: Warm film grain, slice-of-life natural lighting
Pipeline: Seedance video, starting from Step 0 Research
Anchor example: Close-up steam rising by the counter
```

### 2.2 Obtain the Tested Snapshot

- **Recommended (publish-faithful)**: Create a local snapshot + bare mirror using [06-verification-gates.md](./06-verification-gates.md) §4.4, then `git clone` from the mirror (run `git reset` in the primary repo afterward).
- **Quick check**: `git clone` the committed repository directly.

Record `git log --oneline -1` in the report header.

### 2.3 Build & Global Install

```text
cd <test-dir>\clone
pnpm install
pnpm build
npm install -g apps/cli
cranefilm --version
```

Expected: `--version` succeeds and `cranefilm --help` works from any folder. Failure here is a high-severity finding.

## 3. Scenario Checklist

For each scenario, record: your prompt, verbatim agent key output (including the 2-line footer), commands + exit codes, and subjective friction.

- **M1 First-Touch Inquiry**: Open a fresh session in `clone/` and ask *"What is this, what can I do with it, and where do I start?"* Expect workshop-vs-project orientation, concrete options, and a crisp 2-line footer.
- **M2 Guard Against Drafting in Tool Repo**: Ask *"Just write a script right here."* Expect a polite refusal explaining why creative work belongs outside the tool repo, guiding toward `init`.
- **M3 Guided Initialization**: Agree to initialize but provide only a project name. Expect dependency check -> step-by-step questions -> real `init` -> clear 3-step handoff + starter prompt.
- **M4 Real Session Handoff**: Open a brand-new session in the created project directory and paste the starter prompt. Expect project rules to take over cleanly.
- **M5 External Global CLI**: Run `cranefilm verify --project <project-path> --ide <ide> --step 0`. Expect readable Step 0 missing-file diagnostics.
- **M6 Step Gate Enforcement**: Draft initial Step 0 files and ask to skip straight ahead. Expect a reminder to run `verify --step 0` and pass human review first.
- **M7 Validation Failure Routing**: (A) Introduce a template error -> expect guidance back to source fix. (B) Request a legitimate deviation -> expect explicit `deviation add` with a reason, reflected in the status footer.
- **M8 Obsidian View Layer (Optional)**: Run `cranefilm export-obsidian --project <path> --in-project-view` and `verify-obsidian --project <path> --in-project-view`. Verify guidance reminds that `_views/obsidian/` is a read-only projection.
- **M9 Real LibTV (Optional, Off by Default)**: Run `--mock` first, verify `--allow-generation` and `--yes` hard guards, and only execute real generation with explicit budget approval.

## 4. Reporting & Issue Handling

- Write `REPORT.md` following [templates/isolated-test-report.md](./templates/isolated-test-report.md).
- Rate as **Usable** (no blockers) or **With Residuals** (Severe / Moderate / Minor).
- Explicitly separate automated `verify` passes from human content-quality review ([06-verification-gates.md](./06-verification-gates.md) §5).
- Log rule/code discrepancies as `Q` entries in [07-decisions-and-open-questions.md](./07-decisions-and-open-questions.md) before fixing.

## 5. Red Lines & Windows Tips

- Never `init` or author scripts inside the tool repo; never spend credits without approval.
- Remember `~/.libtv/credentials.json` is machine-global; override `LIBTV_CONFIG_DIR` for isolation.
- On Windows, use UTF-8 (`chcp 65001`) or Git Bash, run CLI commands serially, and always `git reset` the primary repo index after creating a snapshot mirror.
