# Write Templates

Delivery templates define the exact skeleton seeded by `init` and referenced by AI agents throughout Steps 0–7. Keeping templates aligned with parsers and `template-index.md` guarantees that freshly initialized projects pass `content assemble` and `verify` out of the box.

## 1. Template Directory Layout (`templates/`)

Mirror the generated project's canonical directory names directly under `packs/<pack-name>/templates/`:

```text
templates/
├── 00_前期研究/             # 00_研究总览.md ~ 04_创作简报.md
├── 01_概念策划/             # 00_决策记录.md, 01_自由抽卡沙盒.md, 故事内核.md, 剧本.md
├── 02_世界设定/             # 00_设定总表.md + 角色/场景/道具/风格 single-entity samples
├── 03_分镜与镜头/           # 00_镜头总表.md, 01_分镜总表.md, 场-XXX/镜头组-XXX/镜头-NNN/分镜-NN.md
├── 04_关键帧生成/           # 00_图片发片提示词总单.md (read-only dispatch reference)
├── 05_视频生成/             # 00_视频发片提示词总单.md (read-only dispatch reference)
├── 06_执行计划/             # 00~03 core sheets + optional coordination & status templates
├── 07_发布物料/             # 00_发布总表.md ~ 04_封面文案.md
├── 素材记录/                # 00_素材记录说明.md
└── 工作记录/                # 00_工作记录说明.md, 交接/00_交接模板.md, 修改提案/00_修改提案模板.md
```

Do not rename core directories or insert extra wrapper levels (such as `_媒体/`), because `init`, `content assemble`, `verify`, and AVW Desktop rely on these exact canonical paths.

## 2. Strict 1:1 Bidirectional Parity with `template-index.md`

`packs/<pack-name>/workflow/indexes/template-index.md` must stay in **1:1 bidirectional parity** with `templates/`:

- Every `.md` file present under `templates/` must be listed in `workflow/indexes/template-index.md` with its step number and purpose.
- Every template path listed in `workflow/indexes/template-index.md` must exist as a real file under `templates/`.
- Keep template paths separate from skill paths (`skills-longform/` and `skills/<skill>/SKILL.md` belong in `skill-index.md`, not `template-index.md`).

Automated pack integrity tests verify this bidirectional match and fail if an unindexed template or dead index entry is introduced.

## 3. Parser & Contract Invariants You Must Preserve

When customizing templates, keep every machine-parsed anchor intact:

### Step 2 Single-Entity Setting Templates

- Place each category sample in `02_世界设定/<角色|场景|道具|风格>/<ExampleName>/00_<ExampleName>.md` with matching directory name, file name, and H1 `# <ExampleName>`.
- Include `- ID：<prefix>-<24 lowercase hex>` placeholders matching the 6 stable ID prefixes (`chr-`, `scn-`, `sta-`, `ang-`, `prop-`, `sty-`).
- Keep `02_世界设定/00_设定总表.md` marked as an auto-generated read-only overview.

### Step 3 Storyboard & Keyframe Format (`#### 关键帧 NN`)

- Preserve `<!-- avw:auto:start name=... -->` / `<!-- avw:auto:end name=... -->` and `<!-- avw:manual:start name=... -->` / `<!-- avw:manual:end name=... -->` comment pairs inside `00_镜头总表.md`, `01_分镜总表.md`, `00_场总览.md`, `00_镜头组总览.md`, and `00_镜头-NNN.md` so `content assemble` updates auto sections without touching manual prose.
- Inside `分镜-NN.md`, keep the three-part layout (segment prose with `分镜时长`, `## 二、关键帧`, and video prompt fragment). Every keyframe block **must** use a level-4 heading in the exact pattern `#### 关键帧 NN` (two-digit continuous shot-wide numbering such as `#### 关键帧 01`, `#### 关键帧 02`), otherwise `content assemble` will not recognize it for Step 4 dispatch generation.
- Keep `分镜-NN-无关键帧示例.md` as a reference for 0-keyframe segments under `agile` / `on_demand` / `skip` modes.

### Step 4 & Step 5 Dispatch Sheet Contracts

- Step 4 (`04_关键帧生成/00_图片发片提示词总单.md`): preserve `快速导读`, `中文完整版本`, `可复制提示词`, trailing `避免:`, and optional `## 平台执行参数`.
- Step 5 (`05_视频生成/00_视频发片提示词总单.md`): preserve canonical section order (`元信息`, `可复制提示词`, `负面约束`, `平台执行设置`, `参考素材映射`) plus `无配乐、无字幕`.

## 4. Fallback Behavior for Partial Custom Packs

If you author a domain-specific pack under `packs/<your-pack>/` that only customizes a subset of templates (for example Step 1 and Step 6), `ai-video-workflow init --pack <your-pack>` automatically falls back to `packs/official-ai-video/templates/` for any missing templates and `starters/` files — so lightweight packs stay immediately runnable.

## Related Guides

- [Create a Pack](./create-a-pack.md)
- [Write Rules](./write-rules.md)
- [Write Skills](./write-skills.md)
- [Step 3: Storyboard Tree](../workflow/step-03-storyboard.md)
