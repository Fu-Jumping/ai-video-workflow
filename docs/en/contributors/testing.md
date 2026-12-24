# Testing & Quality Gates

All automated checks in `cranefilm` run locally with **zero real AI generation credits** (mocked backends and deterministic fixtures only). Run commands that build or execute `apps/cli/dist` **serially**, because CLI tests and example scripts read and rebuild the same `dist` directory.

## 1. CLI, Pack & Example Verification

```powershell
pnpm build
pnpm test
pnpm example:verify
pnpm example:obsidian
pnpm example:obsidian:ui
pnpm example:obsidian:in-project
pnpm example:mcp-context
pnpm verify:v0.2
```

For Obsidian manual QA, open `examples/官方示例-云上早市/_views/obsidian/` in Obsidian — never open `examples/官方示例-云上早市/` itself as the vault.

## 2. CraneFilm Build & Automated Tests

```powershell
pnpm desktop:build
pnpm desktop:test
```

> **Windows memory note:** when running the full `apps/desktop` Vitest + jsdom test suite on Windows, if Node hits a heap limit, raise the heap ceiling before invoking the suite:
>
> ```powershell
> $env:NODE_OPTIONS="--max-old-space-size=4096"
> pnpm desktop:test
> ```

Desktop automated tests cover IPC/service handlers, cross-process write locking, centralized review (`#/review`) partial keep/revert & `ANN-xxx` tickets, `.cranefilm/shot-overrides.json` lock enforcement, 11-client MCP snippet generation, Reference Library deduplication, Darkroom picking, and offline FFmpeg/NLE export preflight.

## 3. Bilingual Docs & VitePress Site Gate

```powershell
# Verify 1:1 EN/ZH file parity and zero symlinks
pnpm docs:check-bilingual

# Build the VitePress docs site (must pass with 0 errors and 0 dead links)
pnpm docs:build
```

## 4. LGPL FFmpeg Packaging Audit

Before packaging or releasing CraneFilm for Windows, verify that the bundled FFmpeg runtime is pure LGPL (no GPL-only encoders such as `libx264`/`libx265`, accompanied by OpenH264, Noto Sans CJK fonts, and third-party license notices):

```powershell
pnpm --filter cranefilm-desktop desktop:audit-package
```

To test installer layout locally without downloading FFmpeg binaries during UI-only work, use `pnpm --filter cranefilm-desktop desktop:dist:dev-no-ffmpeg`.

## 5. Strict Public-Release Compliance Gate

Run the zero-exemption release audit before merging public-facing changes or cutting a release:

```powershell
pnpm audit:public-release:strict
git diff --check
```

`audit:public-release:strict` enforces:

- **PUB-01**: zero machine-local paths (personal user home paths, personal drive roots, or raw Windows profile application-data paths — always use `~`, `%LOCALAPPDATA%`, `%APPDATA%`, or `<project-path>`).
- **PUB-02**: zero internal/private directories or working references (`.cranefilm/`, `.libtv/`, private note names).
- **PUB-03**: zero API keys, tokens, private keys, or credential-bearing URLs.
- **PUB-04**: zero committed precompiled binaries or internal draft fix plans.
- **PUB-05**: zero unverified remote pipe-to-shell install commands.
- **PUB-06**: zero broken relative links, `file://`, `vscode://`, or `cursor://` links across public docs.
- **PUB-07**: every tracked image, SVG, or font asset is registered in `REGISTERED_ASSETS`.

## 6. Isolated End-to-End (E2E) Testing

When validating the full creator experience from a fresh repository clone (outside the tool repository):

1. Create a brand-new isolated project folder outside the repository working tree.
2. Initialize a film project from scratch (via Desktop or `init`) without copying existing production outputs or reference fixtures into the agent's context.
3. Walk through Steps 1–6, external AI editing + `content assemble` + `verify`, centralized `#/review` approval/revision, and rough-cut delivery — strictly without spending real generation credits unless explicitly authorized by the user.
