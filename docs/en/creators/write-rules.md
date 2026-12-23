# Write Rules

A workflow pack stays trustworthy only when its **human-facing rules**, **quality gates**, and **machine-checked `checks/*.yaml` contracts** evolve together. Never tighten or relax a rule in prose without updating the corresponding validator configuration.

## 1. Workflow Rule Hierarchy (`workflow/`)

Inside `packs/<pack-name>/workflow/`, separate rules by responsibility so contributors know which document wins on conflict:

| File | Responsibility |
| --- | --- |
| `workflow/workflow-spec.md` | **Highest authority**: canonical Steps 0–7 architecture, directory contract (D64), single-source-of-truth boundaries, and cross-step inheritance rules. |
| `workflow/quality-gates.md` | **Editorial & structural review bars**: global gates (e.g., impact analysis before editing completed steps), per-step quality checklists, and Prompt Linter principles. |
| `workflow/step-map.yaml` | **Step registry**: declares enabled step IDs, labels, directories, and start-mode routing (`research` vs `script`). |
| `workflow/execution-mode.md` | **Execution modes**: defines default enhanced flow (status receipts, impact reports) vs lightweight mode and agile profile behavior. |

If any skill, template, or adapter rule conflicts with `workflow/workflow-spec.md`, `workflow-spec.md` wins.

## 2. Wiring Rules to `verify` (`checks/*.yaml`)

The `checks/` directory translates pack rules into machine-verifiable inputs consumed by `ai-video-workflow verify`:

### `checks/required-files.yaml`

Lists files that must exist in every valid project:

```yaml
requiredFiles:
  - project.config.yaml
  - 06_执行计划/00_执行计划.md
  - 06_执行计划/01_图片执行计划.md
  - 06_执行计划/02_视频执行计划.md
```

### `checks/project-structure.yaml`

Declares step directories, Step 0 required files (checked when Step 0 is enabled), and Step 4 fixed dispatch-block contract markers:

```yaml
directories:
  - 00_前期研究
  - 01_概念策划
  - 02_世界设定
  - 03_分镜与镜头
  - 04_关键帧生成
  - 05_视频生成
  - 06_执行计划
  - 07_发布物料
step0Files:
  - 00_研究总览.md
  - 01_资料索引.md
  - 02_摘录卡片.md
  - 03_主题归纳.md
  - 04_创作简报.md
step4Contract:
  requiredSections:
    - 快速导读
    - 中文完整版本
    - 可复制提示词
  requiredAvoidMarkers:
    - 避免:
    - 避免：
```

### `checks/link-rules.yaml`

Enforces portable relative links and forbids leaking local paths or IDE-specific URIs:

```yaml
allowAbsolutePaths: false
forbiddenPrefixes:
  - "file://"
  - "vscode://"
  - "<local-drive>:\\"
```

### `checks/sync-rules.yaml`

Defines the shared agent entry (`AGENTS.md`, `文档/智能体工作区/`) and native IDE runtime mirror locations (`codex`, `cursor`, `claude-code`, `trae`) checked by `sync` and `verify`.

## 3. Rule Authoring Discipline

- **Separate structural checks from editorial judgment**: encode deterministic invariants (missing files, broken links, missing stable IDs, wrong section order, missing `避免:`) in `checks/` and `verify`; document nuanced creative criteria (story pacing, avoiding psychological filler words, visual framing discipline) in `quality-gates.md` and `skills-longform/`.
- **Avoid platform lock-in in universal rules**: model-specific parameters (such as Midjourney `--ar` vs `gpt-image-2` Chinese natural language) belong in dedicated model indexes (`workflow/indexes/platform-*.md`), never hard-coded as universal rules for all models.
- **Explicit deviations instead of silent exceptions**: whenever a project legitimately needs to relax a structural check (for example skipping a character tri-view on a minor extra), handle it through documented `deviations.yaml` rule codes rather than weakening pack defaults.
- **Verify after every edit**: run `pnpm test` and `pnpm example:verify` to ensure the official example and pack tests still pass.

## Related Guides

- [Create a Pack](./create-a-pack.md)
- [Write Skills](./write-skills.md)
- [Write Templates](./write-templates.md)
- [Supported Deviations](../workflow/supported-deviations.md)
