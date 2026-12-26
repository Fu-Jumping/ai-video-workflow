# Release Process

Every release validates pack integrity, CLI determinism, CraneFilm packaging, LGPL runtime compliance, bilingual docs parity, and strict public-release hygiene before publishing artifacts.

## Release Notes & Changelog

- Repository changelog: [CHANGELOG.md](https://github.com/Fu-Jumping/cranefilm/blob/master/CHANGELOG.md)
- Historical milestone note: [v0.3 Obsidian Vault Projection](./release-notes-v0.3.md)

## Pre-Release Verification Gate (Run Serially)

Run CLI build, tests, and example scripts serially because they share `apps/cli/dist`:

```powershell
# 1. Zero-exemption public-release compliance (privacy paths, links, secrets, asset registry)
pnpm audit:public-release:strict

# 2. Bilingual 1:1 docs parity & VitePress build (0 errors, 0 dead links)
pnpm docs:check-bilingual
pnpm docs:build

# 3. CLI build, full tests, example verification & Obsidian/MCP checks
pnpm build
pnpm test
pnpm example:verify
pnpm example:obsidian
pnpm example:obsidian:ui
pnpm example:obsidian:in-project
pnpm example:mcp-context
pnpm verify:v0.2

# 4. Desktop build & automated test suite (if Windows needs extra heap, set NODE_OPTIONS=--max-old-space-size=4096)
pnpm desktop:build
pnpm desktop:test

# 5. Diff hygiene
git diff --check
```

## CraneFilm Windows Release (`v0.1.0` & LGPL FFmpeg Audit)

Windows x64 Desktop installer artifacts and the bundled LGPL FFmpeg runtime are built by the manual GitHub Actions workflow `.github/workflows/build-ffmpeg-lgpl.yml` (defaults to `release_tag: v0.1.0`):

1. **Draft-only output**: the workflow creates a **draft** GitHub Release — never auto-publishing without human verification.
2. **Pure LGPL FFmpeg audit**: runs `pnpm --filter cranefilm-desktop desktop:audit-package` (`--require-ffmpeg-binaries`) to confirm the bundled **FFmpeg 7.1.1**, **OpenH264**, and **Noto Sans CJK** runtime contains zero GPL-only encoders and ships alongside [THIRD-PARTY-NOTICES.md](https://github.com/Fu-Jumping/cranefilm/blob/master/THIRD-PARTY-NOTICES.md).
3. **Zero-elevation NSIS installer + checksums**: packages the per-user installer `CraneFilm-<version>-x64-Setup.exe` together with `SHA256SUMS.txt` so users can verify integrity before running past Windows SmartScreen.

## Manual QA Checklist Before Publishing

- Open `examples/官方示例-云上早市/_views/obsidian/` in Obsidian (never open the project root as a vault) and confirm links, canvases, and dashboards resolve cleanly.
- Install the draft Windows x64 installer into a clean user profile, verify `SHA256SUMS.txt`, create a new project, test **Project Config → External AI Collaboration** Bundled MCP copy, open `#/review`, and run one offline FFmpeg MP4 export.
- Confirm `CHANGELOG.md` and release notes accurately reflect user-visible changes without leaking local paths or internal development artifacts.
