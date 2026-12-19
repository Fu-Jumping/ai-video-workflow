# v0.2 Roadmap: Mainline Demo Loop

> Detailed execution plans are local working materials and are not included in public-candidate docs; this page describes the public roadmap goals.

## Goal

v0.2 should let a new user clone the repo, initialize a project, inspect the official example, run verification, and understand where future platform adapters fit.

## Required

- `init` supports non-interactive options.
- The official example demonstrates the smallest Step 1 to Step 6 loop.
- `verify` checks key file contracts and link risks.
- `doctor` gives actionable remediation.
- Docs explain adapter boundaries.
- Quickstart covers build, init, verify, doctor, and sync.

## Not Included

- No Obsidian plugin.
- No LibTV canvas automation.
- No MCP server.
- No direct image or video platform calls.
- No workflow marketplace.

## Completed Since v0.2

v0.3 delivered the Obsidian vault projection as a one-way adapter:

- safe incremental export
- generated dashboards, Bases, and Canvas maps
- single-shot immersive review pages
- Agent handoff pages for source-file editing context
- optional UI suggestions
- real-vault QA through `pnpm example:obsidian:ui`

See [Obsidian vault projection](./obsidian-vault-projection.md) for the adapter boundary.

## Next Direction

After v0.3, the next priority is not more Obsidian surface area. The next priority is a platform-neutral agent adapter contract.

Suggested order:

1. v0.3 release consolidation and release notes.
2. v0.4 agent adapter contract for Codex, Cursor, Claude Code, Trae, MCP, and future adapters.
3. v0.4.1 to v0.4.5 Codex, Cursor, Claude Code, and Trae adapter hardening with runtime verification.
4. v0.5: MCP read-only context adapter. Start with resources, prompts, and read-only diagnostics. Write tools and LibTV execution remain postponed.
5. v0.6: cross-agent workspace consistency. Use `AGENTS.md` and `文档/智能体工作区/` as shared project entrypoints across Codex, Cursor, Claude Code, Trae, Cherry Studio, Obsidian, and MCP surfaces.
5. ~~LibTV execution projection after the platform and CLI are stable enough to validate against real state.~~ (Completed on 2026-08-22; see the LibTV completion section below.)

## Completed Since v0.4

v0.4 defined the platform-neutral adapter contract and added concrete runtime mirror checks for the first IDE adapters:

- Codex runtime mirror contract and verification.
- Cursor runtime mirror contract and verification.
- Claude Code runtime mirror contract and verification.
- Trae runtime mirror contract and verification.
- `doctor` remediation that points missing runtime files to the matching `sync --ide <id>` command.

## v0.5 Direction

v0.5 should introduce MCP as a read-only context adapter:

- expose project and shot context through MCP resources
- provide agent handoff prompts for project review and shot revision
- add only read-only tools such as project summary, shot lookup, and verification diagnostics
- keep Step files as the source of truth
- avoid write tools, Obsidian mutation, IDE runtime sync, generation-platform calls, and LibTV execution

## v0.6 Cross-Agent Workspace

v0.6 should make repeated cross-platform access safer:

- create `AGENTS.md` and `文档/智能体工作区/` during IDE sync
- keep platform runtime mirrors aligned with the shared entry
- document Cherry Studio as a working-directory adapter without writing host memory or persona files
- verify missing shared docs and runtime entries that redefine project truth

## LibTV Asset Execution Adapter Completed

The LibTV asset execution adapter is now integrated as a one-way adapter: it handles anchor upload, node/reference edges, image/video generation and result download. It does not design story or shots and does not implement `script storyboard`.

- `ai-video-workflow libtv ...` command group: plan / project / apply / status / verify / node / group / model / upload / download, etc.
- The adapter reads and writes canvas nodes, edges and ordering through the official LibTV HTTP API; asset upload falls back to the locally installed official `libtv` CLI.
- Step 5 `素材上传顺序` is now validated by `libtv verify-order`.
- See [LibTV Asset Adapter](./libtv-asset-adapter.md) for boundaries and commands.

Specialized tests cover anchor parsing, node/edge/placeholder order mapping, verify-order contracts, `apply --only anchors` idempotence, and `node delete` connection cleanup.

## AVW Desktop `v0.1.0` and D63 Progress

- AVW Desktop `v0.1.0` (`apps/desktop/`): Windows installer and LGPL FFmpeg runtime draft releases are built by `.github/workflows/build-ffmpeg-lgpl.yml`; verification entries are `pnpm desktop:test` and `pnpm audit:public-release:strict`.
- D63 agile direct-to-video and flexible keyframes: supports `workflow.profile` (`standard | agile`) and `workflow.keyframe_mode` (`all | on_demand | skip`), per-shot keyframe opt-in under `skip` and opt-out under `all`, aligned across CLI verification, LibTV approval checks, and Obsidian views.
