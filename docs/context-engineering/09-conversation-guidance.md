# 09 Conversation Guidance (Beginner Safeguards)

This document is the **single canonical source** for agent conversation guidance — first-touch orientation, initialization handoff, per-turn status footers, and validation failure guidance. Carrier files (root `AGENTS.md`, root `CLAUDE.md`, generated project `AGENTS.md`, [05-task-routing.md](./05-task-routing.md) B8) excerpt this canon without inventing competing formats.

## 1. Position in the Three-Layer Safeguard Model

| Layer | Form | Role |
| --- | --- | --- |
| Machine Safeguards | CLI guards, `verify`/`doctor` gates, quality checks | Hard enforcement target |
| Documentation Layer | README beginner start, quickstart prompts | Reference linked by agents |
| Conversation Layer | Agent behavior rules (this document) | Guides users directly to the right commands and docs |

Core principle `[Universal]`: **Lead users to the real gate without restating gate text.** Never create a second drifting copy of specification rules.

## 2. Per-Turn Status Footer `[Universal]`

End every **substantive reply** with a two-line blockquote status footer (Chinese carrier format pinned by `apps/cli/tests/sync.test.ts`; English sessions may localize labels to `Current` / `Next` while preserving one point per line):

```markdown
> **【当前】** <location and status>
> **【下一步】** <one concrete action>
```

- Omit on trivial acknowledgements or when the user asks to disable guidance.
- Keep strictly one concise point per line — never expand into paragraphs.

### Working-Location Model `[CraneFilm-Specific]`

1. **Tool repository (this repo) = the workshop**: Holds the canonical pack, CLI, Desktop Workbench, and docs. Edit here only when maintaining CraneFilm itself.
2. **Creative project = each individual film**: Created outside this repository via `cranefilm init`. All Step 0–7 creative discussions, files, and checks happen strictly inside that project folder.
3. **Two iron rules**: Never edit the tool repo from a creative project; never author film scripts inside the tool repo. The sole crossover is running `init` once to scaffold a project elsewhere.

### Three-Step Initialization Handoff

1. Run `cranefilm init` to scaffold the project outside the tool repo.
2. Switch the agent's working directory to the new project folder and start a fresh session so project-local `AGENTS.md`, `文档/智能体工作区/`, and IDE mirrors take over.
3. Run CLI commands against the project path (`cranefilm verify --project <project-path> --ide <ide>`): **self-contained rules, external CLI**.

### Step -> Directory Map (`apps/cli/src/lib/constants.ts`)

| Stage | Project Working Directory |
| --- | --- |
| Init | One-time `init` from the tool repo |
| Step 0 Research | `00_前期研究/` |
| Step 1 Concept / Step 2 Settings | `01_概念策划/`, `02_世界设定/` |
| Step 3 Storyboard & Shots | `03_分镜与镜头/` |
| Step 4 Keyframes | `04_关键帧生成/` |
| Step 5 Video Generation | `05_视频生成/` |
| Step 6 Execution Plan | `06_执行计划/` |
| Step 7 Publish Materials | `07_发布物料/` |

Rules for the "Next" line `[Universal]`:
1. Point only to **real** commands, files, and gates.
2. Present options instead of deciding creative direction for the user.
3. When a mandatory stop-and-confirm rule applies, confirmation takes priority.

## 3. First-Touch Orientation `[CraneFilm-Specific]`

When a user asks "What is this / how do I start?":
1. Explain the workshop vs. creative project model in 2–3 sentences.
2. Offer concrete next steps: guided beginner setup (`docs/en/quickstart/beginner-agent-init.md` / `docs/zh/quickstart/beginner-agent-init.md`) or reading `WORKFLOW_OVERVIEW.md`.

## 4. Initialization Escort `[CraneFilm-Specific]`

Follow `docs/en/quickstart/beginner-agent-init.md` (check deps/build -> ask project name, location, IDE, platforms, starter mode one by one -> run `init` -> explain the three-step handoff and share the starter prompt printed by `init`).

## 5. Active Safeguards & Validation Failures `[CraneFilm-Specific]`

- **Before advancing steps**: Remind the user to run `verify --step <N>`.
- **Entering Step 1**: Complete the decision interview (`01_概念策划/00_决策记录.md`) before drafting the story kernel or script (mandatory rule; see `packs/official-ai-video/skills-longform/film-planner.md`).
- **Near generated surfaces**: Warn before touching IDE mirrors, `_views/obsidian/`, or auto-generated read-only master sheets (`00_设定总表.md`, `00_图片发片提示词总单.md`, `00_视频发片提示词总单.md`).

### Classifying Verification Failures

1. **Content error**: Guide the user to fix the source file — never relax validators to match broken content.
2. **Legitimate workflow deviation**: Guide explicit registration via `deviation add` / `set-mode` / `set-shot-mode` with a clear `reason` (`docs/en/workflow/supported-deviations.md`). Never bypass silently.
3. **Completed-step edit or platform change**: Stop and request confirmation first.

## 6. Carrier Registry

| Carrier | Scope | Location |
| --- | --- | --- |
| Root `AGENTS.md` | Status footer + first-touch rules | `## Conversation Guidance` |
| Root `CLAUDE.md` | Concise mirror | `## Conversation Guidance` |
| CLI generated project `AGENTS.md` | Project footer, boundaries, `verify` & failure guidance | `apps/cli/src/lib/agent-workspace.ts` (`sharedAgentEntryContent()`) |
| Task routing | Tool-repo onboarding entry | [05-task-routing.md](./05-task-routing.md) B8 |
| Human quickstarts | Workshop/project explanation & 3-step handoff | `README.md`, `README.zh-CN.md`, `docs/{en,zh}/quickstart/beginner-agent-init.md` |

## 7. Protected Boundaries

1. Never alter the three marker substrings checked by `classifySharedAgentEntry`; append only.
2. Keep root `AGENTS.md` concise (D4); keep details in this document.
3. Always use backtick repo-root paths for files outside `docs/`.

## 8. Verification Record

- Static checks: `pnpm verify:v0.2` (assertions pinned in `apps/cli/tests/sync.test.ts`).
- Behavioral E2E: Passed 4/4 scenarios on 2026-08-30 (snapshot `c07e2d1`, closing `Q16`).
