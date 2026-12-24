## 1. Summary / 改动摘要

<!-- Briefly explain what this PR changes and why. Link related issues (e.g. Closes #123). -->
- (Describe the change here / 在此填写改动说明)

## 2. Before & After / 改前与改后对比

- **Before / 改前**：
- **After / 改后**：

## 3. Scope & Design / 影响范围与设计说明

<!-- Mention touched modules using backtick paths (e.g. `apps/cli`, `apps/desktop`, `packs/official-ai-video`, `docs/`, `.github/`), key trade-offs, and any file-contract impacts. -->
- (List impacted modules and trade-offs / 在此填写影响范围与关键取舍)

## 4. Verification & Screenshots / 验证命令与截图

<!-- Paste exact commands run locally and their real results. Attach light/dark screenshots if UI changed. -->
- [ ] `pnpm audit:public-release:strict`
- [ ] `pnpm docs:check-bilingual`
- [ ] `pnpm verify:v0.2`
- [ ] `pnpm --filter ai-video-workflow exec tsc --noEmit`
- [ ] `pnpm --filter avw-desktop exec tsc --noEmit`
- [ ] `pnpm desktop:build`
- [ ] `pnpm desktop:test` (or targeted Vitest suites with real output below)

```text
Paste concise verification output here (no secrets or local personal paths).
```

## 5. Release Note / 发布说明条目

<!-- One-line user-facing summary for `CHANGELOG.md`, or write `None (internal/chore)`. -->
- None (internal/chore)

## 6. Checklist / 提交前检查清单

- [ ] **Public compliance**: `pnpm audit:public-release:strict` exits 0 (`PUB-01`–`PUB-07` clean; zero machine-local paths, zero credentials, zero private references).
- [ ] **Bilingual docs & zero symlinks**: `pnpm docs:check-bilingual` passes; public doc edits update both EN and ZH (`README.md` / `README.zh-CN.md`, `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`, `docs/en/**` / `docs/zh/**`); zero symbolic links added.
- [ ] **Workflow & frame contracts**: Step 3 and Step 4 remain frame-aligned, Step 4/5 file contracts stay intact, and official pack edits keep dual-layer skills and `packs/official-ai-video/workflow/indexes/template-index.md` synchronized.
- [ ] **Zero unapproved credit spend**: No tests, scripts, or CI steps invoke live AI model, image, video, LibTV, or Dreamina generation endpoints.
- [ ] **Visual asset registration**: Any newly tracked image/SVG/font asset is registered in `REGISTERED_ASSETS` inside `scripts/audit-public-release.mjs` (and noted in `THIRD-PARTY-NOTICES.md` if third-party).
- [ ] **Coding guardrails**: No `RegExp.prototype.exec` calls added in new JS/TS/MJS code; PR title and all commit messages (subject & body) are English-only Conventional Commits (see `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`).
- [ ] **Packaging & CI contracts preserved**: Existing checks in `.github/workflows/ci.yml` and license files under `apps/desktop/resources/LICENSES/` remain intact and passing `apps/desktop/tests/b4-packaging-and-settings.test.ts`.
