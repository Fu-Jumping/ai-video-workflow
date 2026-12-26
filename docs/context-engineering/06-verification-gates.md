# 06 Verification Gates

## 1. Command Reference (Tool Repository) `[CraneFilm-Specific]`

| Command | Coverage | Notes |
| --- | --- | --- |
| `pnpm build` | CLI tsup bundle + VitePress docs build | Includes VitePress dead-link checks |
| `pnpm typecheck` | Monorepo TypeScript check (CLI + Desktop unified & `node`/`web`/`tests` + Docs) | Verifies every `tsconfig` boundary in one command |
| `pnpm test` | All `apps/cli/` Vitest suites | Bootstraps official example mirrors on clean clones |
| `pnpm test:scripts` | Repository script test suite (`node --test scripts/*.test.mjs`) | Covers bilingual docs, public release audit, and CI/workflow hygiene |
| `pnpm --filter cranefilm exec tsc --noEmit` | Strict CLI TypeScript check | Clean exit 0 |
| `pnpm desktop:build` | Electron + Vite/React full desktop build | Required for all desktop changes |
| `pnpm desktop:test` | Desktop service & UI Vitest suites | Clear `ELECTRON_RUN_AS_NODE` on Windows; avoid bare `--` |
| `pnpm --filter cranefilm-desktop exec tsc --noEmit` | Desktop TypeScript check | Required for all desktop changes |
| `pnpm example:verify` | Official example `sync` + `verify` | Must leave zero dirty git drift (0 errors, 0 warnings) |
| `pnpm verify:v0.2` | `build` + `test` + `example:verify` | Full pre-commit gate for CLI / pack / docs |
| `pnpm docs:check-bilingual` | 1:1 EN/ZH doc parity + `.github/skills` check | Must pass with zero orphan files or symlinks |
| `pnpm audit:public-release:strict` | Public release & privacy gate (`PUB-01`–`PUB-07`) | Must exit 0 (0 blockers / 0 deferred) |
| `pnpm example:obsidian` / `:ui` / `:in-project` | Obsidian vault export & verification | Open `examples/官方示例-云上早市/_views/obsidian/` in Obsidian, never project root |
| `pnpm example:mcp-context` | Read-only MCP context smoke check | Not for scripts expecting immediate daemon exit |
| `review baseline-init` / `review push` | Review baseline init & change submission | Init baseline before editing legacy projects; run `content assemble` + `verify` first |
| `media ingest --dry-run` / `media prune --dry-run` | Safe dry-run previews for media ingest/prune | Never writes disk in `--dry-run`; never auto-approves or auto-selects |
| `git diff --check` | Whitespace & conflict-marker check | Run before every commit |

**Serial execution rule**: Commands touching `apps/cli/dist` MUST run serially — running them in parallel causes race failures (`docs/en/contributors/testing.md`).

**CI**: `.github/workflows/ci.yml` runs `audit:public-release:strict`, `docs:check-bilingual`, `test:scripts`, CLI `tsc --noEmit`, Docs `tsc -p docs/tsconfig.json --noEmit`, `verify:v0.2`, Desktop unified + split (`node`/`web`/`tests`) `tsc --noEmit`, `desktop:build`, and the Desktop full non-GUI Vitest suite; `.github/workflows/pr-title.yml` enforces English-only Conventional Commits (D68).

## 2. Change-Type x Verification Matrix `[Universal]`

| Change Type | Minimum Gate | Full Gate |
| --- | --- | --- |
| Docs only (`docs/`) | `pnpm docs:check-bilingual && pnpm docs:build` | + `pnpm audit:public-release:strict` & EN/ZH parity review |
| Templates (`packs/.../templates/`) | `pnpm build && pnpm test` (`template-compliance`) | `pnpm verify:v0.2` |
| Pack rules / skills (`packs/`) | Sync longform + `SKILL.md` -> `pnpm test` | `pnpm verify:v0.2` + mirror sync check |
| CLI code (`apps/cli/src/`) | `pnpm --filter cranefilm exec tsc --noEmit && pnpm build && pnpm test` | `pnpm verify:v0.2` + `pnpm audit:public-release:strict` + regression tests |
| Desktop code (`apps/desktop/`) | `pnpm --filter cranefilm-desktop exec tsc --noEmit && pnpm desktop:build && pnpm desktop:test` | + 6-language completeness gate (`tests/i18n-completeness.test.ts`) + live multi-viewport / dark+light / EN+ZH visual check & `pnpm audit:public-release:strict` |
| Platform enums / specs | Targeted platform suites | `pnpm verify:v0.2` + doc parity grep |
| Official example (`examples/官方示例-云上早市/`) | `pnpm example:verify` | + `pnpm example:obsidian:in-project` |
| Adapters (Obsidian / LibTV / Dreamina / MCP) | Relevant adapter test suites | `pnpm verify:v0.2` + mock adapter suites |
| Creative project Step files | `verify --step N` | Full `verify` + human content review |
| Upstream creative edits | Impact analysis report -> `verify` | + `export-obsidian` / `verify-obsidian` |

## 3. Three-Tier Test Pyramid `[CraneFilm-Specific]`

1. **Unit & Integration Tests**: `apps/cli/tests/*.test.ts` and `apps/desktop/tests/**/*.test.ts(x)`.
2. **Workflow Integration Tests**: Official example command chain (`pnpm example:verify`, `pnpm example:obsidian:in-project`, `pnpm example:mcp-context`).
3. **Isolated E2E Verification**: Triggered only when the user asks to test, retest, or run end-to-end verification (see §4).

## 4. Isolated E2E Methodology (Aligned with `avw-isolated-e2e-testing`) `[CraneFilm-Specific]`

Full methodology lives in machine-global skill `avw-isolated-e2e-testing` (mandated by root `AGENTS.md`). For human interactive QA, see [10-manual-testing-guide.md](./10-manual-testing-guide.md).

### 4.1 Isolation Red Lines

1. The subagent receives only three inputs: repository link, isolated test directory, and initial idea file — never reference materials, existing outputs, or historical reports.
2. The subagent clones and initializes from the repository link; unpublished fixes are simulated via a local bare mirror.
3. Initial ideas stay at the high-level concept tier (theme, format, style, target shot count) without pre-written prompts or cast lists.
4. Comparison and classification happen strictly in the main conversation after the subagent finishes.
5. Record the tested commit (`git log --oneline -1`) prominently in every report.
6. Report interruptions and blockers honestly — never fabricate passing steps.

### 4.2 Orchestration Flow

Main conversation prepares a fresh folder under `<local-test-root>` (D12), writes the idea file, sets up the bare mirror if needed, and launches a `general-purpose` subagent with a self-contained task book. Main-conversation test prompts are delivered as **one single text code block** with no nested triple backticks.

### 4.3 Scenario Families

- **R1 Main Pipeline**: Clone -> read docs -> install/build -> official checks -> `init` -> Steps 0–7 with per-step `verify` -> Obsidian & external-AI `review push` loop.
- **R2 Revision & Change Propagation**: 2–4 semantic critiques per step -> edits -> impact propagation -> re-verify.
- **R3 Real-World Walk-Through**: Realistic creator workflow plus intentional contract violations to confirm validator catches.

### 4.4 Simulating an Unpublished Remote with a Local Bare Mirror `[CraneFilm-Specific]`

```text
TESTROOT="<local-test-root>"
REPO="<local-repo-root>"
TESTDIR="$TESTROOT/<round-dir>"
mkdir -p "$TESTDIR"

cd "$REPO"
git add -A
TREE=$(git write-tree)
git reset -q
COMMIT=$(git commit-tree "$TREE" -p HEAD -m "temp: snapshot for isolated retest")

git init --bare "$TESTDIR/remote-mirror.git" -q
git push -q "$TESTDIR/remote-mirror.git" "$COMMIT":refs/heads/master
git --git-dir="$TESTDIR/remote-mirror.git" symbolic-ref HEAD refs/heads/master

git clone -q "$TESTDIR/remote-mirror.git" "$TESTDIR/clone"
```

### 4.5 Credit Red Line

Never generate or spend real credits unless explicitly authorized by the user.

## 5. Honest Reporting `[Universal]`

1. **`verify` pass != creative quality pass** (`quality-gates.md` §1.3): semantic checks remain human/agent responsibilities and must be stated explicitly.
2. Always report skipped or blocked checks with the exact reason.
3. Check `git status --short` before and after verification and run `git diff --check` before committing.
4. Re-run suspected transient test flakiness once before reporting, and disclose any retry honestly.
