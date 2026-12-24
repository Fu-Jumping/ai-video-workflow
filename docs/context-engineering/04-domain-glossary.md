# 04 Domain Glossary

Quick reference for real concepts that exist in CraneFilm. Authoritative definitions live at the cited paths; this table is not a second specification.

## Projects & Modes

| Term | Meaning | Source |
| --- | --- | --- |
| Tool Repository / Creative Project | This repo is the CraneFilm product; each film is a separate creative project initialized elsewhere via `cranefilm init` | `README.md` |
| Research Mode / Script Mode | Research mode starts at Step 0; Script mode disables `workflow.research_step.enabled` and starts at Step 1 | `packs/official-ai-video/workflow/workflow-spec.md` §3 |
| `project.config.yaml` | Project configuration: pack, ide, `platforms.image/video.default`, workflow profile, keyframe mode, rough-cut toggle | `examples/官方示例-云上早市/project.config.yaml` |
| Enhanced Flow | Default cross-cutting capabilities: review gates, impact analysis, repair back-links, delivery control | `packs/official-ai-video/workflow/indexes/capability-index.md` |
| Canonical Pack / Runtime Mirror | Canonical pack = `packs/official-ai-video/`; runtime mirror = IDE folder synced by `cranefilm sync` | `WORKFLOW_OVERVIEW.md` §2 |
| Source of Truth (`project-step-files`) | Markdown files in Step directories (`00_前期研究/`–`07_发布物料/`) are the sole creative source of truth | Project `AGENTS.md` |

## Generation Models & Channels

| Term | Meaning | Source |
| --- | --- | --- |
| Generation Model | Primary creative choice determining visual/motion style (e.g., GPT Image 2, Seedance 2.0/2.5, Veo, Midjourney) | `workflow-spec.md` §5 |
| Execution Channel | Delivery connection (Dreamina Canvas, LibTV, official direct); subordinate to model choice | `workflow-spec.md` §5 |
| Legacy "Platform" Naming | Section headings `平台执行参数` / `平台执行设置` and `platforms.*` keys retain legacy naming for generation model settings; in Step 7, "platform" refers to publishing platforms (Douyin, Bilibili, YouTube, etc.) | `workflow-spec.md` §5 |

## Creative Structure

| Term | Meaning | Source |
| --- | --- | --- |
| Steps 0–7 | Research / Concept & Script / World Settings / Storyboard & Shots / Keyframes / Video / Execution & Export / Publish | `packs/official-ai-video/workflow/step-map.yaml` |
| Shot Group (`镜头组`) | Contiguous group of shots in one scene (`镜头组-XXX_<组名>/`) | `workflow-spec.md` §3.1 |
| Shot (`镜头`) | One video generation unit; globally unique ID; 15s default target, 30s standard creative cap (configurable via `max_shot_seconds`) | `workflow-spec.md` §3.1 |
| Storyboard Segment (`分镜`) | Visual beat inside a shot (1–6 per shot; `分镜 N` in Step 3, `镜头N：` in Step 5) | `workflow-spec.md` §3.1 |
| Keyframe (`关键帧`) | Single stable visual frame prompt (default 1, up to `min(4, segments)`), assembled into `04_关键帧生成/00_图片发片提示词总单.md` | `workflow-spec.md` §3.1, §9.3 |
| Stable State | One single visible visual moment; each Step 4 keyframe block describes exactly one state | `quality-gates.md` §4.3 |
| Frame-Level Mapping | Explicit mapping between storyboard segments and keyframes in multi-frame Step 3 shots | `quality-gates.md` §3.2 |
| 3-Section Contract | Required Step 4 blocks: `快速导读`, `中文完整版本`, `可复制提示词` | `workflow-spec.md` §5 |
| 5-Section Contract | Required Step 5 blocks: `元信息`, `平台执行设置`, `参考素材映射`, `可复制提示词`, `负面约束` | `workflow-spec.md` §3.2 |
| Media Preview (`媒体预览`) | Read-only preview block maintained by `content assemble` at the end of 04/05 master-sheet entries | `workflow-spec.md` §3.2, §9.3.8 |
| Pruned (`已清理（未本地保留）`) | Local large media removed by `media prune` while retaining metadata, hashes, and remote URLs | `workflow-spec.md` §9.1 |

## Consistency & Reference Assets

| Term | Meaning | Source |
| --- | --- | --- |
| `@角色名三视图` | Required three-view turnaround anchor token for main characters (Steps 2 -> 3 -> 4 -> 5) | `workflow-spec.md` §8 |
| `@场景名场景图` | Anchor token for high-consistency locations/sets | `workflow-spec.md` §8 |
| `[@DisplayName](ref:entityId)` | Dual-format inline entity reference across 6 categories (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`) | `03-step-contracts.md` |
| Anchor System | Reusable hierarchy: character, location, turnaround, secondary, prop/hand, and real-photo anchors | `workflow-spec.md` §8 |
| `{{Mixed n}}` | Execution-layer upload-order slot placeholder for Seedance/LibTV; never written into Step 3 source text | `packs/official-ai-video/templates/05_视频生成/00_视频发片提示词总单.md` |

## Research & Sources

| Term | Meaning | Source |
| --- | --- | --- |
| `SRC-xxxx` | Step 0 traceable source ID required on real-world facts | `workflow-spec.md` §5 |
| Source Card | Unit under `_资料库/SRC-0001/` (`metadata.json`, `source-card.md`, anonymized `comment-sample.md`) | `README.md` |
| Creative Brief | Step 0 handoff document `04_创作简报.md` separating facts, inferences, and adaptations | `quality-gates.md` §2.3 |
| `research inbox` | Local research archival queue managed by `cranefilm research ingest / inbox` | `apps/cli/src/lib/research.ts` |

## Validation & Governance

| Term | Meaning | Source |
| --- | --- | --- |
| `verify` | Structural contract & rule validator (`--step N`, `--strict`) | `docs/en/quickstart/verify-and-iterate.md` |
| `doctor` | Project diagnostic & freshness checker (`--freshness`) | `apps/cli/src/lib/doctor.ts` |
| `deviations.yaml` | Explicit project-level accepted workflow deviations (`mode`, `deviations`, `shots`) | `docs/en/workflow/supported-deviations.md` |
| Machine vs. Human Gates | Explicit split between CLI-automated checks and human/agent semantic review | `quality-gates.md` §1.3 |
| Impact Analysis (`impact`) | Dual-mode impact tracing: keyword search or `--image <node>` reverse lookup from `.libtv/state.json`, outputting `reviewCandidates` | `docs/en/workflow/impact-analysis.md`, `apps/cli/src/lib/impact.ts` |
| `review push` / `ANN-xxx` | Centralized external-AI change submission into `.cranefilm/review-queue/` and two-state revision tickets (`.cranefilm/review-annotations.json`) | `apps/cli/src/lib/review-queue.ts` |
| Manual Lock (`.cranefilm/shot-overrides.json`) | Desktop-locked per-shot prompts preserved across `content assemble`; never edited by external agents | `03-step-contracts.md` |

## Adapters & Surfaces

| Term | Meaning | Source |
| --- | --- | --- |
| Adapter | Platform surface layer (Desktop, IDE mirrors, Obsidian, Dreamina, LibTV, MCP) that never defines a second workflow | `docs/en/contributors/adapter-boundaries.md` |
| View Layer (`_views/obsidian/`) | Generated Obsidian vault projection; open this directory in Obsidian | `docs/en/contributors/obsidian-vault-projection.md` |
| `.cranefilm/` / `.libtv/` | Gitignored local runtime state directories inside a creative project | `03-step-contracts.md` |
| Process Media vs. `outputs/` | Process images/videos sit directly in Step 2 entity folders or Step 4/5 symmetric shot folders (no `_媒体/`); `outputs/` holds Step 6 final exports/rough-cut packs only | `docs/en/contributors/adapter-boundaries.md` |
| `libtv review` / `refine` / `approve` | Human review (`direct|refine|regenerate`), two-stage GPT Image 2 refinement (`--allow-generation`), and approval setting `finalNodeId` / `final_approved` | `docs/en/contributors/libtv-asset-adapter.md` |
| `mcp-context` / `mcp-server` | Read-only JSON dump and single-project stdio MCP server (`cranefilm://...` resources, 13 tools, 6 prompts) | `docs/en/contributors/mcp-adapter.md` |
| Host Surfaces | `SOUL.md`, `USER.md`, `memory/` (Cherry Studio, etc.); preserved, never treated as project truth | `docs/en/contributors/cross-agent-workspace.md` |

## Repository Engineering

| Term | Meaning | Source |
| --- | --- | --- |
| `skills-longform/` vs. `skills/` | Longform content sources and IDE-packaged `SKILL.md` bundles; keep synchronized | `workflow-spec.md` §2.1 |
| `sync` | Syncs canonical pack into IDE runtime mirrors, `.agents/skills/`, and 4 managed host pointers | `apps/cli/src/lib/sync.ts` |
| Official Example (`examples/官方示例-云上早市`) | CI-verified reference project tested by `pnpm example:verify` | `package.json` |
| Isolated E2E Testing | Main-orchestrator + isolated subagent + local bare-mirror test methodology | Machine-global skill `avw-isolated-e2e-testing` |
