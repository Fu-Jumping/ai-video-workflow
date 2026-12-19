# ai-video-workflow

`ai-video-workflow` helps AI video creators run a structured workflow across IDEs, workflow packs, and generation models/channels (the model decides the output; channels like LibTV or Jimeng only connect).

- Use `official-ai-video` as the flagship learning pack.
- Use the CLI to initialize, sync, verify, diagnose, and scaffold.
- Includes AVW Desktop `v0.1.0` (Windows LGPL draft releases are built by `.github/workflows/build-ffmpeg-lgpl.yml`) and D63 agile direct-to-video with per-shot keyframe flexibility (`workflow.profile: standard | agile`, `workflow.keyframe_mode: all | on_demand | skip`).
- Use docs to learn the workflow and supported integrations.

## Continue Reading

- [Quickstart](./quickstart/index.md)
- [Beginner start with an agent](./quickstart/beginner-agent-init.md)
- [Adapter boundaries](./contributors/adapter-boundaries.md)
- [Agent adapter contract](./contributors/agent-adapter-contract.md)
- [Cross-agent workspace](./contributors/cross-agent-workspace.md)
- [LibTV asset adapter](./contributors/libtv-asset-adapter.md)
- [MCP adapter](./contributors/mcp-adapter.md)
- [Obsidian vault projection](./contributors/obsidian-vault-projection.md)
- [Testing](./contributors/testing.md)
- [Release process](./contributors/release-process.md)
- [v0.2 roadmap](./contributors/roadmap-v0.2.md)
