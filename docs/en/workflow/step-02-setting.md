# Step 2: World Settings

Step 2 builds reusable, machine-verifiable foundations for every **character**, **scene**, **prop**, and **visual style** before shot breakdown begins — locking visual consistency, state/angle variants, and `@` reference assets upstream so Steps 3, 4, and 5 never drift.

## Single-Entity-per-Folder Architecture (D64)

Under the D64 directory contract (`content.format_version: 1`), each setting entity owns its own folder containing both its Markdown definition and its reference images (no `_媒体/` wrapper):

```text
02_世界设定/
├── 00_设定总表.md                          # Auto-generated read-only overview (never hand-edit)
├── 角色/
│   └── <CharacterName>/
│       ├── 00_<CharacterName>.md          # Primary entity document (H1: # <CharacterName>)
│       └── <CharacterName>_三视图_v001_c01.png
├── 场景/
│   └── <SceneName>/
│       ├── 00_<SceneName>.md              # Primary entity document (H1: # <SceneName>)
│       └── <SceneName>_场景图_v001_c01.png
├── 道具/
│   └── <PropName>/
│       ├── 00_<PropName>.md               # Primary entity document (H1: # <PropName>)
│       └── <PropName>_定妆图_v001_c01.png
└── 风格/
    └── <StyleName>/
        ├── 00_<StyleName>.md              # Primary entity document (H1: # <StyleName>)
        └── <StyleName>_风格图_v001_c01.png
```

### Naming & Directory Rules

- **Three-way name consistency**: the folder name `<EntityName>`, the primary file name `00_<EntityName>.md`, and the H1 heading `# <EntityName>` must match.
- **Cross-platform safe names**: entity directory names must not exceed 80 characters, start/end with dots or trailing spaces, use Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, etc.), or contain path/link-breaking characters (`\ / : * ? " < > | [ ] ( )`).
- **Supplemental notes**: additional Markdown files inside an entity folder without the `00_` prefix (for example `服装细节说明.md`) are treated as supplemental notes — they are not required to repeat top-level IDs, though any explicit ID written inside them is still checked for format and uniqueness.

## Six Stable ID Classes

Every primary entity and sub-variant declares a globally unique stable ID in the form `- ID：<prefix>-<24 lowercase hex chars>`. Stable IDs ensure downstream links (`[@DisplayName](ref:<id>)`) and Desktop/CLI lookups never break even if a display name is refined later.

| Prefix | Entity / Sub-Variant Class | Where Declared |
| --- | --- | --- |
| `chr-` | Character (`角色`) | Primary file under `02_世界设定/角色/<Name>/00_<Name>.md` |
| `scn-` | Scene (`场景`) | Primary file under `02_世界设定/场景/<Name>/00_<Name>.md` |
| `sta-` | State / Outfit Variant (`状态`) | `## 状态：<Name>` or `### 状态：<Name>` inside a character or prop document |
| `ang-` | Camera Angle / Sub-Space (`角度`) | `## 角度：<Name>` or `### 角度：<Name>` inside a scene document |
| `prop-` | Prop (`道具`) | Primary file under `02_世界设定/道具/<Name>/00_<Name>.md` |
| `sty-` | Visual Style (`风格`) | Primary file under `02_世界设定/风格/<Name>/00_<Name>.md` |

## Auto-Generated Read-Only Overview (`00_设定总表.md`)

`02_世界设定/00_设定总表.md` is **read-only and auto-assembled** by running:

```powershell
ai-video-workflow content assemble --project <project-path>
```

It summarizes every entity folder across `角色/`, `场景/`, `道具/`, and `风格/`, their stable IDs, declared `@` reference tags, and relative links. Always edit individual `00_<EntityName>.md` source files and re-run `content assemble` — never hand-edit `00_设定总表.md`.

## `@` Reference Assets & `style` Category Discipline

- **Main character & scene declarations**: lead characters declare `主角色：是` together with their canonical reference tag `@<CharacterName>三视图` (lead scenes follow the same pattern with `@<SceneName>场景图`).
- **One tag per image**: when a character has multiple outfits/states (`sta-`) or a scene has multiple angles (`ang-`), assign a distinct `@` reference tag to each state or angle image so Step 4/5 prompts bind unambiguously.
- **Identity vs composition**: character and scene reference images are used for **visual identity** by default; if a shot intentionally copies a reference image's framing or camera angle, state that explicitly in Step 3 and Step 4/5 prompts.
- **The `style` (`风格`) category**: lock overall aesthetic direction, color palette, lens texture, lighting ratios, and visual taboos inside `02_世界设定/风格/<StyleName>/00_<StyleName>.md` (`sty-` ID). Style reference images are fully supported across Desktop `#/settings`, Darkroom `#/generation`, Reference Library `#/library`, `media import-batch --category style`, and MCP `list_media_status`.

## Importing Reference Images & Working in Desktop

- **Via CLI**: archive generated or downloaded setting images directly into the matching entity folder with provenance tracking:

```powershell
ai-video-workflow media ingest --project <project-path> --target "@阿岚三视图" --file "<local-image>" --platform "Midjourney" --model "v8.2"
ai-video-workflow media import-batch "<local-folder>" --project <project-path> --category style --skip-duplicates
```

- **Via AVW Desktop (`#/settings` & `#/library`)**: create or edit entities, manage states and angles visually, inspect missing setting-image alerts, and assign images straight from the Reference Library (`#/library`) as entity anchors at zero generation cost.
