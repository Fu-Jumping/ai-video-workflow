# Step 1: Concept & Script

Step 1 establishes the story, visual, and production baselines so every downstream setting, storyboard shot, and prompt follows one coherent creative intent.

## Core Files (`01_概念策划/`)

| File | Role |
| --- | --- |
| `01_概念策划/00_决策记录.md` | Authoritative record of the pre-writing decision interview (`confirmed`, `pending`, or `user-delegated default` status for every P0 decision, plus dated interview logs). |
| `01_概念策划/01_自由抽卡沙盒.md` | Parallel drafting sandbox (lock 3–4 core narrative pillars, compare alternate plot drafts side by side) and the **Director Shot-Inspiration Notes** area (`导演镜头灵感备忘区`). |
| `01_概念策划/故事内核.md` | Story core, visual engineering baseline, production boundaries, and downstream inheritance list (characters, scenes, color discipline, structural anchors). |
| `01_概念策划/剧本.md` | Official scene-by-scene full script (pure dramatic narrative — no camera parameters or prompt syntax). |

## Pre-Writing Decision Interview

Before writing the story core or script, the agent must run a structured decision interview covering P0 creative decisions (target audience, duration and specs, genre and tone, ending intent, timeline and POV, visual style, production/platform constraints, and rights/ethics) and record answers group by group in `01_概念策划/00_决策记录.md`.

- The agent's **first substantive reply** in Step 1 must be interview questions — never an unsolicited analysis, synopsis, or script rewrite.
- Do not write `故事内核.md` or `剧本.md` until P0 decisions are confirmed or explicitly delegated by the director; any unconfirmed assumption must be marked `[assumption]` and logged.
- Where the host client supports structured choice prompts (such as Claude Code's `AskUserQuestion`), the agent asks through those prompts while still persisting every answer into `00_决策记录.md`.
- Full interview rules live in `packs/official-ai-video/skills-longform/film-planner.md`.

## Sandbox Drafting, Exploration, and Shot-Inspiration Notes

- **Agile sandbox (`01_自由抽卡沙盒.md`)**: under `workflow.profile: agile` (or whenever exploring alternatives), keep 3–4 narrative pillars fixed and draft competing plot directions in the sandbox before promoting the chosen draft into `故事内核.md` and `剧本.md`.
- **Director shot-inspiration notes**: camera angles, framing ideas, transitions, or sound motifs that surface while writing dialogue belong in the inspiration notes area of `01_自由抽卡沙盒.md` (or `故事内核.md`) — keep `剧本.md` clean of shot-level parameters.
- **Exploration drafts**: exploratory notes may also live in `工作记录/探索/` and enter the official script only after director confirmation (via a formal proposal in `standard` mode, or direct comparison in `agile` mode).

## Inheriting Step 0 Research

If Step 0 (`00_前期研究/`) is enabled, read `00_前期研究/04_创作简报.md` first. Real-world facts carried into Step 1 must preserve their `SRC-xxxx` source IDs; uncited material can only be used as creative inspiration or marked assumptions.

## Working in AVW Desktop (`#/open` & `#/planning`)

- **Import an existing script directly**: on the Desktop Start page (`#/open`) or inside the **Concept & Script** workspace (`#/planning`), you can paste or import an existing script document so Desktop initializes `01_概念策划/剧本.md` right away.
- **Visual editing**: `#/planning` lets you switch cleanly between `00_决策记录.md`, `01_自由抽卡沙盒.md`, `故事内核.md`, and `剧本.md` with unsaved-edit protection and live external-change detection.
