# CLAUDE

This repository treats the CraneFilm AI film production workflow as a product.

- Default pack: `official-ai-video`
- Step 6 is an execution plan & sequence export system.
- Codex must keep a full runtime mirror and a runtime skills layer.
- Use relative links only.
- Commit messages (subject and body) MUST be written in **English only** using Conventional Commits (D68).

Project map, task routing, and verification gates for agents live in `docs/context-engineering/` (start from its README). When rules conflict, `packs/official-ai-video/workflow/workflow-spec.md` wins; context-engineering docs are maps, not a second spec.

## Conversation Guidance

- When the user seems new to this repo or asks what it is, open with a short orientation of the working-location model (this is the tool repo for maintaining the workflow itself; creation projects are generated elsewhere by the CLI, and all creative work happens inside the project directory) and offer next-step options.
- End every substantive reply with a two-line blockquote status footer: `> **【当前】** <位置与状态>` and `> **【下一步】** <具体动作>` (or localized equivalent matching the user's language) — one point per line, never one long line.
- Guidance only points to real commands, files, and gates; it never restates gate contents. Full canon: `docs/context-engineering/09-conversation-guidance.md`.

## Testing

### Required Method

Any testing, retesting, or end-to-end verification must follow the machine-global skill `avw-isolated-e2e-testing`.

### Orchestration Flow

1. The main conversation is the orchestrator.
2. It prepares an isolated test directory, initial idea file, repository link or bare mirror, and any external test config.
3. It starts a general-purpose subagent with a self-contained task book.
4. The subagent task book contains only repository link, test directory, idea path, scenario list, and report requirements.
5. The subagent must clone/initialize from the link, not use the local working tree as its source.
6. The subagent must not see reference materials, old reports, or existing outputs.
7. After the subagent finishes, the main conversation performs comparison and final review.

### Prompt Formatting Rules

- The main-conversation test prompt must be delivered as one single text code block.
- Never nest triple backticks inside that block.
- Commands and paths inside the block should be indented or plain text.
- The subagent task book should be included inside the same single block when delivering the main prompt.
- The subagent task book must remain free of reference project information.
