# Impact Analysis Handbook

When content in an already-completed step is modified, an impact analysis is required by default, and the findings must be reported back to the conversation first (see `packs/official-ai-video/workflow/quality-gates.md` §1 global gates). This handbook turns "impact analysis" into an executable process.

> Current state: structural impact (`@` asset inheritance, cross-step links, unique shot numbering, shot-segment continuity) is checked automatically by `verify`. Semantic impact (character selection, color discipline, action fingerprints, gaze direction, duration consistency, motif framing) has no machine check — walk the manual pass below alongside the automated helpers.

## Automated Helpers (CLI & MCP)

Before editing a completed step, run either the CLI command or the read-only MCP tool to locate affected files and shots immediately (zero disk writes):

- **CLI keyword trace**: `ai-video-workflow impact <keyword> --project <project-path>` — matches text across workflow files and appends same-shot downstream chain hints.
- **CLI LibTV image-node trace**: `ai-video-workflow impact --image <node-id> --project <project-path>` — traces a LibTV image node in `.libtv/state.json` directly to downstream Step 4/5 dispatch targets and shots.
- **MCP read-only tool `analyze_impact`**: external AI clients connected via MCP can call `analyze_impact({ keyword: "<keyword>" })` or `analyze_impact({ imageNode: "<node-id>" })` (mutually exclusive, strictly zero disk writes, full path sanitization) before proposing or applying edits.

## 1. Inheritance Chain

Content is inherited along a fixed chain, and analysis walks the same chain:

```text
Step 0 research (SRC source cards) → Step 1 story core → Step 2 world settings (single-entity folders)
→ Step 3 storyboard tree → Step 4/5 auto prompt sheets → Step 6 execution plan → Step 7 publish materials
```

- The Step 1 asset list (characters, scenes, structural anchors, color discipline, anti-confusion criteria) is the "master switch" for everything downstream.
- Step 2's 6 stable IDs (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`) and `@character-name-tri-view` / `@scene-name-scene-image` tokens drive Step 3 → 4 → 5 inheritance.
- The `#### 关键帧 NN` blocks in Step 3 `分镜-NN.md` feed the auto-assembled Step 4 dispatch sheet, which Step 5 consumes (respecting any locked overrides in `.avw/shot-overrides.json`).

## 2. Analysis Steps

1. **Locate the change surface**: run `ai-video-workflow impact <keyword> --project <project-path>` (or `impact --image <node>`, or MCP `analyze_impact`) to collect all candidate files and shots.
2. **Filter false hits along the chain**: a broad keyword (such as `"15 seconds"`) may hit every shot file; filter by step ownership and whether the file lies on the edited shot's inheritance chain.
3. **Propagate layer by layer**:
   - Change Step 1 (character/scene/structural anchor) → check Step 2 per-entity folders (`02_世界设定/<category>/<name>/00_<name>.md`), affected sources under `03_分镜与镜头/`, re-assembled read-only Step 4/5 dispatch sheets, Step 6 execution rows, and Step 7 highlights.
   - Change Step 2 (character/scene/prop/style settings) → check Step 3 shots referencing that entity (`[@DisplayName](ref:...)`) and the `@` references and written facts in Step 4/5.
   - Change Step 3 (storyboard) → check Step 4 key moments/composition, Step 5 segment count and duration split, and check whether affected shots have Desktop manual locks in `.avw/shot-overrides.json`.
   - Change Step 4 (keyframe block) → check Step 5 inherited visual facts and negative constraints.
   - Change Step 5 (video prompt) → check Step 6 execution rows.
4. **Check semantic criteria** (what `verify` does not check):
   - whether color discipline (e.g. "the only warm highlight in the whole film") is broken by the change;
   - whether action/posture fingerprints (anti-isomorphism) conflict with the new content;
   - gaze direction and secondary gaze declarations (Step 2 scene settings ↔ Step 3 storyboard ↔ Step 5 prompts);
   - consistency of numeric values (duration/aspect) across Steps 3–6, and drift between the Step 0 research baseline and final delivery specs;
   - whether motif or structural-anchor wording stays in sync between Step 1, shot-group notes, and Step 7 highlights.
5. **Assemble, verify, and push**: after editing, run `content assemble`, full `verify`, and `doctor --freshness` (or MCP `run_project_verify`, `lint_project_prompts`, `check_project_freshness`); push external AI changes via `review push` / MCP `review_push`, and refresh `_views/obsidian/` if used.

## 3. Common Scenario Quick Reference

| Scenario | Typical Impact Surface |
| --- | --- |
| Swap a selected character | Step 0 source cards (add/archive), Step 1 asset list and candidate pool, Step 2 per-entity folders (`02_世界设定/角色/<name>/00_<name>.md`), affected sources under `03_分镜与镜头/` and group overviews, re-assembled Step 4/5 dispatch sheets, Step 6 execution plans, Step 7 highlights |
| Change a shot's duration | Step 3 shot summary & `分镜-NN.md`, Step 4 key moment, Step 5 metadata and per-segment duration split, Step 6 execution plan |
| Change color discipline | Step 1 visual engineering baseline, Step 2 scene & style folders (`02_世界设定/场景/` & `02_世界设定/风格/`), affected sources under `03_分镜与镜头/`, re-assembled Step 4/5 dispatch sheets |
| Change a scene setting | Step 2 per-entity scene folder (`02_世界设定/场景/<scene>/00_<scene>.md`), sources under `03_分镜与镜头/` referencing that scene, spatial facts and negative constraints in re-assembled Step 4/5 dispatch sheets |
