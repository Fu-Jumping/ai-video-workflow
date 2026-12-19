# Verify, Review, and Iterate

This page explains how to use `verify` in a "pass each step before moving on" daily rhythm, and what to watch for when editing mid-project, editing after completion, or rewriting wholesale.

## Step-by-step verification (--step)

`verify` checks the whole project by default. To confirm only "the steps completed so far" (skipping checks that depend on later outputs), add `--step`:

```powershell
ai-video-workflow verify --project <project-path> --ide <ide> --step 3
```

- `--step N` (`0..7`) means "the project is currently only at step N": it verifies the contracts of Step 0~N and skips checks that need artifacts from Step N+1 onward.
- **Expected intermediate state for Step 3**: a Step 3 shot card must link to existing Step 4 keyframe files, so right after Step 3 is done — before Step 4 exists — the full `verify` reports `invalid-keyframe-mapping` / `broken-step3-step4-link`. That is an expected intermediate state, not an error: verify with `--step 3`; the full check clears automatically once Step 4 files exist.
- **Content-tree mode (project declares `content.format_version: 1`) has no such intermediate state**: the 03 directory holds only an index; storyboard bodies and keyframes live in files under the `内容/` directory, and the Step 4/5 execution files are generated from the content tree by `content assemble` — they do not depend on "Step 3 linking to existing Step 4 files". The expected checks at this stage are content-tree structure completeness (a missing overview or shot summary reports `content-tree-incomplete`).
- The full check without `--step` is unchanged; always run the full check before final delivery.

## Content review expectations (important)

The machine checks in `verify` cover **structural contracts** (section existence, cross-step links, reference-asset inheritance, numbering and shot-segment continuity) plus a few rule-based content checks (Step 4 duplicate `避免:` prefixes, quick-read meta-language words, the Step 5 per-shot negative-constraint baseline).

**`verify` passing ≠ content meeting the bar.** Quality gates such as psychological wording, director explanations, context dependence, lazy inheritance, or a shrunken copyable prompt (see `packs/official-ai-video/workflow/quality-gates.md` §4.5) are currently reviewed by humans/agents. Recommended rhythm:

1. Finish a step → run `content assemble` (when editing the content tree) and the matching `--step` check;
2. After external-agent edits to formal files, run `ai-video-workflow review push --project <path> --title "<title>" --summary "<summary>"` (or MCP `review_push`) to submit a batch to Desktop `#/review` for centralized review;
3. If the director requests revisions in Desktop, read `文档/智能体工作区/待返修批注.md`, apply fixes → re-verify → push again before moving on.

## What init seeds

`init` seeds: the five Step 0 research files (research mode), the four `01_概念策划/` files (`00_决策记录.md`, `01_自由抽卡沙盒.md`, `故事内核.md`, `剧本.md`), the three `02_世界设定/` files (`角色设定.md`, `场景设定.md`, `道具清单.md`), the two `内容/` overview tables (`00_镜头总表.md`, `01_分镜总表.md`) plus `03_分镜脚本/00_内容树索引.md`, `04_图片提示词/镜头组-001/图片提示词.md` and `05_视频提示词/镜头组-001/视频提示词.md` (the latter two are "copy-and-comply" reference templates with no `场-001` directory — a fresh project passes `verify` out of the box; `05_视频提示词/_衔接帧/` is also created), the Step 6 execution plans (`00_执行计划.md`, `01_图片执行计划.md`, `02_视频执行计划.md`, auto-assembled `03_剪映后期剪辑清单.md`, and `包装物料/`), the five Step 7 publish templates under `07_发布物料/`, `素材记录/00_素材记录说明.md`, `工作记录/` templates, and the initial review baseline `.avw/review-baseline/`.

A fresh project is always a content-tree project: `03_分镜脚本/` holds only `00_内容树索引.md` — no shot-group description is seeded and no empty shot-group directory is created. The only source for the shot-group description is `内容/场-XXX_<场名>/镜头组-XXX_<组名>/00_镜头组总览.md` (workflow-spec.md §9.3.2).

- Step 2 character/scene settings are **filled in place**: each character/scene must be its own `## <name>` section declaring `主角色：是` + `@<name>三视图` (same for scenes), with the name matching the title exactly.
- The Step 4/5 template files are reference copies; for formal delivery, place them per shot at `04_图片提示词/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN-关键帧-NN.md` and `05_视频提示词/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN.md` (file names carry no short title). Process media goes to each group's `_媒体/`, not to `outputs/`. The `## 媒体预览` section at the end of each execution file is maintained by content assemble: it shows a relative preview once media is downloaded and selected, and only a text placeholder otherwise. It is not a required section; review and selection still live in `素材记录/`.

## Impact surface when editing

The tooling currently offers two kinds of support for "an upstream change's downstream impact": structural contract checks (`verify` catches broken @-asset inheritance, broken cross-step links, numbering conflicts) and incremental Obsidian export (only affected projections update; `updated/unchanged/orphaned` at a glance). The **semantic layer** (character selection, color discipline, action fingerprints, gaze direction, duration-value consistency) has no machine check — walk the [impact analysis handbook](../workflow/impact-analysis.md) manually.

For wholesale rewrites, read the [source-layer rewrite handbook](../workflow/rewrite-handbook.md).

If certain shots/projects genuinely should not follow the standard flow, register the deviation explicitly via [supported deviations: deviations.yaml](../workflow/supported-deviations.md) instead of silently skipping or hand-bypassing checks.
