---
name: contrib-public-release-audit
description: Guide external AI assistants to execute pre-PR and pre-release public compliance audits (PUB-01 through PUB-07), REGISTERED_ASSETS verification, LGPL packaging license checks, and zero-credit-spend safety checks.
---

# contrib-public-release-audit

Audit **`cranefilm`** before pull request submission or public release to guarantee zero privacy leakage, zero broken public links, valid asset ownership, and strict LGPL/third-party licensing compliance.

## Audit Coverage (`PUB-01` – `PUB-07`)

`scripts/audit-public-release.mjs` enforces seven mandatory public release rules on tracked files:

| Code | What It Blocks | How to Remediate |
| --- | --- | --- |
| **`PUB-01`** | Machine-local OS drive paths, personal Unix home paths, or literal local application data paths | Replace with `<project-path>`, `~`, or `%APPDATA%` (synthetic placeholder usernames only inside unit tests). |
| **`PUB-02`** | Tracked `.cranefilm/` or `.libtv/` state folders and private internal workspace/project references | Remove private state files from Git tracking and remove internal-only references from public text. |
| **`PUB-03`** | API keys, GitHub tokens, private key headers, or non-placeholder credential URLs | Revoke/rotate any leaked secret immediately and replace examples with `example.com` / `127.0.0.1` placeholders. |
| **`PUB-04`** | Precompiled executables/libraries (`.exe`, `.dll`, `.dylib`, `.so`, `.dmg`, `.msi`) and internal scratch docs | Keep binaries out of Git; Desktop LGPL FFmpeg DLLs are built cleanly in CI at release time. |
| **`PUB-05`** | Unverified remote script download-and-pipe-to-shell commands | Replace with downloadable, checksum-verified steps or standard package-manager commands. |
| **`PUB-06`** | Broken relative links, `file://` / IDE URIs, drive-letter links, or forbidden targets in public docs | Fix links to existing repo files or VitePress `docs/public/` assets. |
| **`PUB-07`** | Unregistered tracked visual/font assets (`.png`, `.jpg`, `.webp`, `.svg`, `.ttf`, `.otf`, `.woff2`) | Add an attribution entry (`attribution`, `license`, `purpose`) in `REGISTERED_ASSETS` inside `scripts/audit-public-release.mjs` and update `THIRD-PARTY-NOTICES.md` when applicable. |

## Step-by-Step Verification Procedure

### 1. Run Public Release Auditor & Self-Test

```bash
node --test scripts/audit-public-release.test.mjs
pnpm audit:public-release:strict
```

> Note: `scripts/audit-public-release.mjs` scans Git-tracked files (`git ls-files`). If you added new untracked files during development, verify them too (or stage them in a throwaway check without committing) before concluding the audit is clean.

### 2. Verify Bilingual Docs & Zero Symlinks

```bash
pnpm docs:check-bilingual
pnpm docs:build
```

### 3. Verify Coding Safety & Zero Credit Spend

- Confirm no newly added JS/TS/MJS file introduces `RegExp.prototype.exec` calls.
- Confirm `apps/cli/src/lib/libtv/register.ts` contains zero shell-invoking subprocess wrappers (no `exec(`, `execSync(`, or `shell: true`; only allowlisted arguments with `execFile` and `shell: false` are permitted).
- Confirm no test, script, or workflow invokes real AI model, image, video, LibTV, or Dreamina paid generation endpoints.

### 4. Verify Desktop LGPL & Packaging Compliance Contracts

Run the packaging & settings contract suite (clearing `ELECTRON_RUN_AS_NODE` on Windows/Electron terminals; adding `NODE_OPTIONS="--no-experimental-webstorage"` on Windows Node 26):

```pwsh
$env:ELECTRON_RUN_AS_NODE = ""
$env:NODE_OPTIONS = "--no-experimental-webstorage"
pnpm --filter cranefilm-desktop exec vitest run tests/b4-packaging-and-settings.test.ts
```

Confirm:
- `apps/desktop/resources/LICENSES/` retains all 9 required license/notice files (`LGPL-2.1.txt`, `FFMPEG-SOURCES-AND-BUILD.md`, `OpenH264-BSD-2-Clause.txt`, `FreeType-FTL.txt`, `HarfBuzz-MIT.txt`, `libxml2-MIT.txt`, `libass-ISC.txt`, `SIL-OFL-1.1.txt`, `THIRD_PARTY_NOTICES.md`).
- Root `THIRD-PARTY-NOTICES.md` accurately lists bundled FFmpeg `7.1.1` (LGPL-2.1-or-later), Cisco OpenH264 `2.6.0` (BSD-2-Clause), Noto Sans CJK SC (OFL-1.1), Electron, VitePress, and Lucide.
- For actual Windows installer builds (`.github/workflows/build-ffmpeg-lgpl.yml`), verify `run-packaging-audit.mjs --require-ffmpeg-binaries`, `SHA256SUMS.txt`, and matching `ffmpeg-7.1.1.tar.xz` source tarball archival.

### 5. Report Clearly

Summarize pass/fail status for each gate, list any untracked files not yet covered by `git ls-files`, and state any environment limitations explicitly.
