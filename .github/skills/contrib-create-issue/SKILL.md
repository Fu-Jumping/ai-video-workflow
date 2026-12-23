---
name: contrib-create-issue
description: Guide external AI assistants to search existing Issues for duplicates, select the matching bilingual GitHub Issue Form, strip all secrets and local personal paths, and produce a clear, reproducible Issue draft.
---

# contrib-create-issue

Draft accurate, sanitized, non-duplicate GitHub Issues for **`ai-video-workflow`**.

## Hard Guardrails

1. **Security vulnerabilities NEVER go into public Issues**: If the problem involves credential leakage, path traversal, privilege escalation, arbitrary command execution, or unauthorized credit spending, STOP drafting a public issue and direct the user to the private GitHub Security Advisories channel:
   `https://github.com/Fu-Jumping/ai-video-workflow/security/advisories/new`
2. **Never submit without human approval**: Present the sanitized draft to the user first before creating any Issue via CLI or web UI.
3. **Mandatory sanitization before output**: Strip every API key, Bearer token, cookie, email, internal endpoint, and machine-local path before presenting the draft.

## Step-by-Step Workflow

### 1. Search Existing Issues First (Prevent Duplicates)

Check open and closed issues (via `gh issue list --search "<keywords>" --state all` if authenticated, or guide the user to search `https://github.com/Fu-Jumping/ai-video-workflow/issues`):
- If an exact open issue exists, recommend commenting with additional reproduction info instead of opening a duplicate.
- If a closed issue matches, cite its number and explain what changed or regressed.

### 2. Match the Right Issue Form

Choose one of the 4 official forms under `.github/ISSUE_TEMPLATE/`:

| Need | Template File |
| --- | --- |
| Reproducible defect in Desktop, CLI, MCP, External AI Integration, Official Pack, or Docs | `.github/ISSUE_TEMPLATE/0_bug_report.yml` |
| New feature or workflow/UX improvement | `.github/ISSUE_TEMPLATE/1_feature_request.yml` |
| New workflow pack, generation model/platform adapter, export target, or external AI client | `.github/ISSUE_TEMPLATE/2_pack_or_adapter_proposal.yml` |
| Missing docs, factual/command error, broken link, or EN/ZH mismatch | `.github/ISSUE_TEMPLATE/3_docs_feedback.yml` |

For general usage Q&A or showcasing finished films, redirect to `https://github.com/Fu-Jumping/ai-video-workflow/discussions`.

### 3. Sanitize Logs & Paths Strictly

Before including any terminal log, config snippet, or stack trace, verify that:
- Personal OS home/project paths are replaced with `<project-path>`, `~`, or `%APPDATA%`.
- No API keys, tokens, cookies, private keys, or credentials inside URLs appear.
- No private gitignored local workspace filenames or proprietary project details appear.
- Paths inside the Issue body use backticks (e.g. `` `apps/cli/src/lib/verify.ts` ``) or full `https://github.com/Fu-Jumping/ai-video-workflow/...` URLs — **never relative Markdown links** (which render as 404 on GitHub Issues).

### 4. Produce a Minimal Reproducible Draft

For bug reports, ensure every required field of `0_bug_report.yml` is populated:
- Exact component selection
- OS, Node.js, pnpm, Desktop version or commit hash, and external AI client (if applicable)
- Ordered minimal reproduction steps
- Clear **Expected vs. Actual** contrast
- Sanitized shell log block

Present the final bilingual-friendly draft to the user for review and submission.
