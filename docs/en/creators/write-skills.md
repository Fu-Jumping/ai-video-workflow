# Write Skills

`ai-video-workflow` uses a **dual-layer skill architecture** so AI agents stay fast and accurate at runtime while deep domain rules remain maintainable in one place.

## 1. Dual-Layer Skill Structure

Every workflow skill has two synchronized files inside `packs/<pack-name>/`:

1. **Longform rule source (`skills-longform/<skill>.md`)**: complete creative methodology, decision-interview scripts, detailed formatting examples, edge cases, and checklists.
2. **Runtime skill bundle (`skills/<skill>/SKILL.md`)**: concise, structured operational card loaded directly by external AI clients (with YAML frontmatter `name` and `description`).

If the runtime `SKILL.md` ever diverges from the longform source or `workflow/workflow-spec.md`, the longform source and `workflow-spec.md` take precedence — always update both layers together in the same change.

## 2. Core Workflow Skill Roster (9 Skills)

The official pack maintains 9 core skills covering routing and Steps 0–7:

| Skill Name | Scope |
| --- | --- |
| `film-workflow` | Global entry router, cross-step impact analysis, revision handoff, and non-desktop generation routing |
| `film-researcher` | Step 0 traceable research, `SRC-xxxx` source cards, and creative brief |
| `film-planner` | Step 1 decision interview (`00_决策记录.md`), agile sandbox (`01_自由抽卡沙盒.md`), story core, and script |
| `film-setter` | Step 2 single-entity world settings, 6 stable IDs, and `@` reference anchors |
| `film-storyboarder` | Step 3 four-level storyboard tree (`03_分镜与镜头/`), `#### 关键帧 NN`, and entity tags |
| `film-image-prompter` | Step 4 image prompt authoring and model-specific parameter rules |
| `film-video-prompter` | Step 5 Seedance / Dreamina video prompt authoring and 4-part prompt assembly |
| `film-producer` | Step 6 execution plans, `media ingest`, `03_剪映后期剪辑清单.md`, and rough-cut delivery |
| `film-publisher` | Step 7 multi-platform publishing materials (`07_发布物料/`) |

## 3. Verbatim Seven-H2 Contract for Every `SKILL.md`

Every runtime `skills/<skill>/SKILL.md` must include YAML frontmatter (`name`, `description`) and follow the **exact 7 H2 headings verbatim** so automated pack checks and cross-client skill loaders parse them reliably:

```markdown
---
name: <skill-name>
description: <one-sentence Chinese or bilingual summary of when this skill runs>
---

# <skill-name>

## 适用场景 / Use When
- ...

## 触发条件 / Trigger Conditions
- ...

## 不适用场景 / Do Not Use When
- ...

## 输入
- ...

## 输出
- ...

## 核心规则
- ...

## 与总规范的关系 / 规则来源
- 本文件是运行打包层 skill。
- 长文规则源是同名的 `packs/<pack>/skills-longform/*.md`。
- 若本文件与长文规则源或工作流主规范冲突，以长文规则源和主规范为准。
```

Keep `## 核心规则` crisp and operational: state the single source of truth, forbidden edits (never hand-edit the 3 read-only auto sheets or `.avw/shot-overrides.json`), required closing commands (`content assemble`, `verify`, `review push` / MCP `review_push`), and absolute-path prohibition.

## 4. Index Sync & Multi-Client `.agents/skills/` Distribution

Whenever you add, rename, or update a skill:

1. Update `workflow/indexes/skill-index.md` to match the skill roster, scope, and model differences.
2. Remember how `init` and `sync` distribute your `skills/<skill>/SKILL.md` bundles into generated film projects:
   - **Open-standard mirror**: automatically synced to `<project>/.agents/skills/<skill>/SKILL.md`, immediately discoverable by **Antigravity, Windsurf, Cline, Gemini CLI, VS Code (Copilot), OpenCode, Cherry Studio**, and any other open-standard agent client.
   - **Native IDE mirrors**: synced to `.codex/skills/`, `.cursor/skills/`, `.claude/skills/`, and `.trae/skills/`, while longform sources mirror into `.codex/ai-video-workflow/skills/`, `.cursor/ai-video-workflow/skills/`, `.claude/ai-video-workflow/skills/`, and `.trae/documents/ai-video-workflow/skills/`.
3. Run `pnpm test` and `pnpm example:verify` to verify skill parity, frontmatter integrity, and sync coverage.

## Related Guides

- [Create a Pack](./create-a-pack.md)
- [Write Rules](./write-rules.md)
- [Write Templates](./write-templates.md)
- [External AI Collaboration](../ide-integrations/external-ai-collaboration.md)
