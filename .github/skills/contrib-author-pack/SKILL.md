---
name: contrib-author-pack
description: Guide community authors and AI assistants to create or extend ai-video-workflow packs and generation platform adapters while preserving dual-layer skills (7 aligned H2 headings), template-index.md 1:1 parity, and all automated compliance tests.
---

# contrib-author-pack

Author a new workflow pack or safely extend `packs/official-ai-video` and generation model/platform adapters in **`ai-video-workflow`**.

## Core Architectural Rules

1. **Tool repo vs. external pack**: To scaffold a brand-new third-party pack, run `ai-video-workflow new-pack` outside this repository (inside this tool repository, `new-pack` is guarded and requires `--allow-in-tool-repo` only when intentionally adding an official pack).
2. **Keep Steps 3 and 4 frame-aligned**: Every keyframe declared in Step 3 (`03_分镜与镜头/.../分镜-NN.md`) must map cleanly to Step 4 (`04_关键帧生成/00_图片发片提示词总单.md`), and Step 4/5 top-level prompt sheets remain auto-assembled read-only outputs (`content assemble`).
3. **Keep public templates domain-neutral and placeholder-only**: Templates must never embed proprietary IP names, machine-local paths, `file://` / `vscode://` / `cursor://` links, or literal `@xx三视图` / `@xx场景图` tokens inside self-check sections.
4. **Zero symbolic links & zero live credit spend**: Never symlink skills or templates; all adapter tests must use mocks or local fixtures.

## Official Pack Contracts (`packs/official-ai-video/`)

### 1. Dual-Layer Skill Alignment (9 Skills × 7 H2 Headings)

`packs/official-ai-video` maintains **9 paired skills** across two layers:
- Runtime skill bundle: `packs/official-ai-video/skills/<skill-name>/SKILL.md` (with YAML frontmatter `name` + `description`)
- Longform rule source: `packs/official-ai-video/skills-longform/<skill-name>.md`

The 9 skills are: `film-workflow`, `film-researcher`, `film-planner`, `film-setter`, `film-storyboarder`, `film-image-prompter`, `film-video-prompter`, `film-producer`, `film-publisher`.

Every runtime `SKILL.md` MUST maintain exact structural alignment on these **7 H2 headings** in order:
1. `## 适用场景 / Use When`
2. `## 触发条件 / Trigger Conditions`
3. `## 不适用场景 / Do Not Use When`
4. `## 输入`
5. `## 输出`
6. `## 核心规则`
7. `## 与总规范的关系 / 规则来源`

Additional invariants verified by automated tests:
- All 8 step skills (and longform counterparts) must document `review push`, `review_push`, and `待返修批注.md`.
- Relevant skills (`film-workflow`, `film-storyboarder`, `film-image-prompter`, `film-video-prompter`, `film-setter`, `film-producer`) must respect `.avw/shot-overrides.json` manual lock boundaries.
- Step 5 video prompt sections must follow the exact order: `元信息` → `可复制提示词` → `负面约束` → `平台执行设置` → `参考素材映射` (plus `画布执行卡` and `媒体预览`).

### 2. `template-index.md` 1:1 Bidirectional Parity

`packs/official-ai-video/workflow/indexes/template-index.md` must stay **1:1 bidirectionally matched** with every file under `packs/official-ai-video/templates/`:
- Adding, renaming, or removing any template file requires updating `template-index.md` in the same change.
- Follow the D64 directory contract (`02_世界设定/<类别>/<对象>/`, `03_分镜与镜头/`, read-only `04_关键帧生成/00_图片发片提示词总单.md` and `05_视频生成/00_视频发片提示词总单.md`).
- Keep all internal links in templates strictly relative (no drive letters, no `file://`, no IDE URIs).

### 3. Generation Platform / Model Adapter Guardrails

When adding a new image/video model or platform guide (`packs/official-ai-video/workflow/indexes/platform-*.md` or CLI adapter):
- Default to dry-run / planning mode; require explicit opt-in confirmation flags before any real spend.
- Persist zero credentials/tokens/cookies inside project folders (use strict-whitelist metadata schemas if cross-client state is needed).
- Update bilingual documentation (`docs/en/generation-platforms/by-task.md` and `docs/zh/generation-platforms/by-task.md`).

## Required Verification Commands

Run sequentially after editing any pack skill, template, check rule, or adapter:

```bash
pnpm --filter ./apps/cli build
pnpm --filter ./apps/cli exec vitest run tests/pack-and-workspace.test.ts tests/template-compliance.test.ts tests/d64-directory-contract.test.ts
pnpm verify:v0.2
pnpm docs:check-bilingual
pnpm audit:public-release:strict
```

Confirm `examples/官方示例-云上早市` stays clean after `pnpm verify:v0.2` (0 errors, 0 warnings, 0 unexpected dirty diffs).
