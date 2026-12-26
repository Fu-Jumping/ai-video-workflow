# Onboarding & Initialization Experience Notes

This document records product judgements, smoke-test findings, and CLI guardrail requirements for first-time onboarding and project initialization in `cranefilm`. It serves as an engineering reference and audit log rather than a sprint plan.

> Note: Many of the P0/P1 guardrails identified during this early audit (such as safe directory-name validation, non-empty / `.git` target refusal, unified `--ide` validation, project-root directory checks, friendly CLI error handling without raw stack traces, and CraneFilm one-click project creation) have since been implemented. This record is preserved in full so contributors understand **why** each guardrail exists and never regress it.

## Background: Why First-Time Users Got Stuck

Early versions already provided the CLI, official pack, verification, diagnostics, IDE runtime sync, Obsidian viewing layer, and MCP read-only context, yet non-programming creators still hit predictable friction on day one:

- Uncertainty over whether to clone via `git`, download a ZIP, or run a desktop installer.
- Confusing the `cranefilm` **tool repository** with their own **creative film project**.
- Not knowing which folder to open in an AI agent after initialization, or what first prompt to paste.
- Typo and quoting pitfalls with CLI arguments, spaces in folder names, and enum values (`--ide`, `--image`, `--video`).
- Confusion between source Step files, `_views/obsidian/` projections, IDE runtime mirrors, and host memory files.

The root gap was not a missing subcommand — it was failing to separate the **tool repository entry** from the **creative project entry**.

## Entry Model: Human Entry vs Deterministic CLI Entry

The authoritative model separates two layers:

1. **Human / Beginner Entry**: use **CraneFilm** (`#/open` → New Project) or paste a single plain-language prompt into an AI agent so the agent verifies dependencies, asks for choices, runs the CLI, and tells you which generated project directory to open.
2. **Deterministic CLI Entry**: `cranefilm init` remains the single authoritative initializer used by agents, scripted users, automated tests, and CI. Letting an agent hand-copy templates instead of calling `init` risks missing `AGENTS.md`, `文档/智能体工作区/`, `.agents/skills/`, templates, config, `.cranefilm/review-baseline/`, or IDE runtime mirrors.

## Copyable First Prompt for Non-Technical Creators

```text
I want to create a new AI video creative project with the current cranefilm tool.
Please first check whether this tool repository has dependencies installed and the CLI built. If not, help me run the required setup.
Then ask me for the project name, parent folder, AI IDE target, default image model, and default video model.
Use my answers to run the initialization command, tell me which generated directory to open, and walk me through the Step 1 decision interview first.
I do not have programming experience. Do not ask me to assemble complex commands myself; tell me only what I need to confirm or fill in at each step.
```

## CLI Guardrail Principles & Directory Risk Matrix

High-risk initialization failures arise from combinations of **where the agent's current working directory is**, **what `--name` contains**, **what already exists in the target directory**, and **whether another agent wrote host files there**.

### Key High-Risk Scenarios Audited

| Scenario | Risk Observed During Audit | Guardrail Rule |
| --- | --- | --- |
| Running `init` inside the tool repository | Creates a film project nested inside the tool source tree | Detect tool repo / existing project root and warn or refuse nesting |
| Empty, whitespace-only, `.`, `..`, path-separator, drive-letter, or Windows reserved names (`CON`, trailing `.` / space) | Escaped parent directory, initialized cwd silently, or threw raw `EINVAL` stack traces | Enforce cross-platform safe directory-name validation on both `init --name` and `new-pack --name` |
| Target directory is non-empty or already contains `.git` | Risked overwriting existing `README.md` or `project.config.yaml` | Inspect target before writing; refuse non-empty / `.git` targets unless explicitly confirmed via `--force` |
| Re-running `init` on an existing project (especially with a different `--ide`) | Overwrote `project.config.yaml` while leaving stale runtime mirrors behind | Use `sync --ide <second-ide>` to add runtimes; never re-run `init` on an active project |
| Running `sync` on a nonexistent path or inside the tool repository | Created a half-baked directory without `project.config.yaml` or polluted tool source | Require `--project` to be an existing valid creative project directory |
| Typo in `--ide`, `--image`, or `--video` (e.g. `codx`) | `sync` falsely reported success; `verify` threw `TypeError` | Centralize enum parsing (`parseIde`, `parsePlatform`) across all commands with allowed values and friendly errors |
| Passing a regular file path to `--project`, `--out`, or `--vault` | Crashed with `ENOTDIR` / `EEXIST` stack traces or exported an empty Obsidian vault | Assert existing directory type before reading/writing; surface clean `Error: ...` messages (stack traces only behind `--debug`) |
| Exporting Obsidian on missing/partial projects or into a normal subfolder of the project | Generated empty or misleading vaults, or risked deleting project files under `--force` | Require valid project root and Step directories; restrict in-project viewing layer exclusively to `_views/obsidian/` via `--in-project-view`; check `.git` even in `--force --dry-run` |
| Corrupt YAML or unknown enum values in `project.config.yaml` | Raw YAML stack trace or silent false pass | Validate config schema and report structured `verify` / `doctor` issues |
| Chinese or space-containing project names (e.g. `"中文 项目"`) | Supported by the OS, but unquoted CLI copy-paste breaks shell argument splitting | Allow readable Unicode/spaces, and always quote paths in CLI next-step examples |

## Overwrite Semantics & Preserved Protections

Initialization and sync follow three distinct write policies:

1. **Create-if-missing (preserve user files)**: `AGENTS.md`, `文档/智能体工作区/*`, `CLAUDE.md`, and custom host pointer files (`GEMINI.md`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md` without the managed marker) are never overwritten.
2. **Append / ensure ignore block**: `.gitignore` appends the generated/local surfaces ignore block (`_views/`, `.obsidian/`, `.libtv/`, `.cranefilm/`, `.tmp/`, `outputs/`, IDE mirrors, `.agents/`, host pointers, Cherry Studio `SOUL.md`/`USER.md`/`memory/`, and generated media extensions).
3. **Managed runtime mirrors**: pack skills, templates, workflow indexes, and IDE runtime mirrors under `.codex/`, `.cursor/`, `.claude/`, `.trae/`, and `.agents/skills/` are rebuildable generated surfaces.

### Core Protections That Must Never Regress

- `sync` never overwrites existing `AGENTS.md`, `文档/智能体工作区/*`, `CLAUDE.md`, or unmanaged user host files.
- `verify` ignores `_views/`, `.obsidian/`, `.agents/`, `.cranefilm/`, `SOUL.md`, `USER.md`, and `memory/` when scanning project-level Markdown links, and detects custom `AGENTS.md` files that need the shared workflow block merged instead of overwritten.
- Obsidian incremental export preserves `04_个人笔记/` and user-edited files, refuses `--force` deletion when `.git` is present, and forbids targeting the project root or parent directory.
- MCP read-only tools and Obsidian manifests never leak machine-local absolute paths and never mutate Step source files (only the controlled `review_push` tool pushes pending review batches to `.cranefilm/review-queue/`).

## Cross-Machine Migration Checklist

When moving a creative project to a new computer or reinstalled OS, machine-bound state does not travel with the Markdown files. Verify in order:

1. Clone the tool repository (or install CraneFilm), install dependencies, and build (`pnpm install && pnpm build`).
2. Open `project.config.yaml` and verify default image/video model settings and workflow profile.
3. Re-sync IDE runtime mirrors and `.agents/skills/` if missing (`cranefilm sync --project <project-path> --ide <ide>`), and reconnect MCP via Desktop **Project Config → External AI Collaboration**.
4. Reconfigure local credentials and LibTV / Dreamina bindings locally (credentials are never stored in version control).
5. Copy the entire project media directories before wiping the old machine (or use `cranefilm backup-media` / `verify-media-backup` / `restore-media-backup`): Step 2 reference images under `02_世界设定/<category>/<entity>/`, Step 4/5 media under symmetric 3-level shot directories (`04_关键帧生成/...`, `05_视频生成/...`, `05_视频生成/_衔接帧/`), `assets/library/`, and `素材记录/`.
6. Run `check-media-references`, `content check`, `verify`, and `export-obsidian` (if used) on the new machine to confirm zero broken links.

## Eight-Category Audit Summary

All smoke-test observations and regression targets are tracked across eight verification surfaces:

| Audit Surface | Focus Areas | Regression Expectation |
| --- | --- | --- |
| **1. Interactive `init`** | Defaults, blank input, cancellation, non-TTY handling, next-step output | Friendly prompts in TTY; fast explicit failure under `--non-interactive` / `--json` |
| **2. Path & Filesystem Boundaries** | Safe name checks, traversal prevention, regular-file targets, Windows reserved names | Reject unsafe paths before touching disk; zero stray files |
| **3. Target Directory Classification** | Empty, non-empty, `.git`, host surfaces, nested projects | Never silently overwrite user files or nest projects inside projects |
| **4. Idempotence & Repeated Ops** | Repeated `init`, multi-IDE `sync`, interrupted runs | `sync` stays idempotent; repeated `init` requires explicit `--force` |
| **5. Obsidian Output Safety** | Missing/partial projects, `--in-project-view`, `--force` + `.git`, dry-run preflight | Never generate deceptive empty vaults or delete user directories |
| **6. Config Trustworthiness** | Schema validation, enum checks, invalid YAML | Report clean `verify` / `doctor` diagnostics without crashing |
| **7. First-Step Creator Experience** | Clear tool-repo vs project boundary, seeded Step 1 templates, bilingual docs parity | Newly created project is immediately usable by a human director or agent |
| **8. Regression Test Mapping** | Every P0/P1 risk covered by automated CLI & Desktop tests | Explicit assertions for "fails without writing" and "no raw Node stack traces" |

## Related Reading

- [Beginner Agent Start](../quickstart/beginner-agent-init.md)
- [Quickstart](../quickstart/index.md)
- [CraneFilm Workbench Guide](../desktop/index.md)
- [Testing & Quality Gates](./testing.md)
