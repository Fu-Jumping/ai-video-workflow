---
name: contrib-create-pr
description: Guide external AI coding assistants to prepare high-quality, policy-compliant Pull Requests for ai-video-workflow with local verification gates, English-only Conventional Commits, and strict human confirmation before any commit or push.
---

# contrib-create-pr

Prepare a clean, review-ready Pull Request for the **`ai-video-workflow`** tool repository without violating repository safety gates or maintainer control.

## Hard Guardrails (Never Violate)

1. **Never auto-commit, auto-merge, or auto-push**: Do NOT run `git commit`, `git merge`, `git push`, `git reset`, or `gh pr create` without explicit maintainer/user confirmation. Prepare the commit message draft, PR body draft, and full local verification evidence for human approval first.
2. **Never spend live AI/generation credits**: Never invoke real image, video, LibTV, or Dreamina generation APIs while preparing or testing a PR.
3. **Coding & security rules**:
   - Do not use `RegExp.prototype.exec` in new JS/TS/MJS code; use `String.prototype.match` or `String.prototype.matchAll`.
   - Never introduce shell-invoking subprocess wrappers (such as `exec(`, `execSync(`, or `shell: true`) into `apps/cli/src/lib/libtv/register.ts`; only allowlisted arguments with `execFile` and `shell: false` are permitted.
   - Never commit symbolic links anywhere in the repository.
   - Never introduce machine-local paths (`<project-path>`, `~`, `%APPDATA%` only), private gitignored local workspace references, secrets, or remote shell pipe install snippets.
4. **Preserve CI & packaging contracts**: Never remove required checks in `.github/workflows/ci.yml` or alter `.github/workflows/build-ffmpeg-lgpl.yml` / `apps/desktop/resources/LICENSES/` without passing `apps/desktop/tests/b4-packaging-and-settings.test.ts`.

## Step-by-Step Workflow

### 1. Inspect Workspace & Branch State

Run read-only Git inspections first:

```bash
git status -sb
git branch --show-current
git diff --stat
git diff --check
```

Confirm:
- You are on a dedicated topic branch (not committing blindly to a shared release branch).
- No unintended files, build caches, `.avw/` or `.libtv/` state folders, or gitignored local workspace artifacts are staged or dirty.
- Every newly tracked image, SVG, or font file is registered in `REGISTERED_ASSETS` inside `scripts/audit-public-release.mjs`.

### 2. Run Required Local Verification Gates (Sequentially)

Commands that read or write `apps/cli/dist` must run **sequentially**:

```bash
pnpm audit:public-release:strict
node --test scripts/audit-public-release.test.mjs
pnpm docs:check-bilingual
pnpm --filter ai-video-workflow exec tsc --noEmit
pnpm verify:v0.2
```

If `apps/desktop/` or `.github/` changed, also run Desktop verification (on Windows / Electron terminals, clear `ELECTRON_RUN_AS_NODE`; on Windows Node 26 add `NODE_OPTIONS="--no-experimental-webstorage"`):

```bash
pnpm --filter avw-desktop exec tsc --noEmit
pnpm desktop:build
pnpm desktop:test
```

Confirm `git status --short` has no newly introduced dirty files after `pnpm example:verify`.

### 3. Draft Commit Message (English-Only Conventional Commits)

Follow repository rule (see `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`, enforced by `.github/workflows/pr-title.yml`):
- **Both commit subject and body (as well as the PR title) MUST be written in English only** (no CJK characters).
- Use Conventional Commits type prefixes (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `build`, `perf`, `style`, `revert`), optional scope, code identifiers, file paths, and tracking IDs (`Q/H/D/F`).
- Body lists concise bullet points for: **Changes**, **Verification** (commands & real outcomes), and **Risks** (risks / limitations).

Example:

```text
fix(cli): handle empty duration fields in storyboard summary

- Changes: fix default duration handling in storyboard parser and add boundary unit tests
- Verification: pnpm audit:public-release:strict, pnpm docs:check-bilingual, and pnpm verify:v0.2 all passed
- Risks: no file contract changes; existing project directories are unaffected
```

### 4. Draft PR Body Using `.github/PULL_REQUEST_TEMPLATE.md`

Fill all 6 sections completely:
1. **Summary / 改动摘要** (link related issues)
2. **Before & After / 改前与改后对比**
3. **Scope & Design / 影响范围与设计说明** (use backtick paths, never broken relative links)
4. **Verification & Screenshots / 验证命令与截图** (exact commands + real pass/fail output; attach light/dark screenshots for Desktop UI changes)
5. **Release Note / 发布说明条目** (one-liner for `CHANGELOG.md`)
6. **Checklist / 提交前检查清单** (honestly check only verified items)

### 5. Hand Back to Human Contributor

Present:
- Touched files summary
- Exact verification outputs
- Proposed commit message
- Ready-to-paste PR description

Wait for explicit human confirmation before any Git write operation.
