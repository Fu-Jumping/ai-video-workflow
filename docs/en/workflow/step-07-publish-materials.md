# Step 7: Publish Materials

Step 7 serves the finished-video publishing stage, distilling Step 1 story-core highlights and Step 3 storyboard highlights into ready-to-paste copy tailored to each target platform.

## Five-File Publish Kit (`07_发布物料/`)

Every initialized project seeds five structured files under `07_发布物料/`:

| File | Purpose |
| --- | --- |
| `07_发布物料/00_发布总表.md` | Master publishing spec sheet: enabled platform roster, character/length limits, hashtag/emoji/language rules, inherited highlights, lock status, and pre-publish checklist. |
| `07_发布物料/01_标题.md` | Primary and alternative titles per platform (including Douyin/Kuaishou sync strategy). |
| `07_发布物料/02_简介正文.md` | Platform-adapted video descriptions and post copy respecting each platform's tone and length limits. |
| `07_发布物料/03_话题标签.md` | Structured hashtags and topic tags per platform (including Douyin/Kuaishou sections and Bilibili primary topic + regular tags). |
| `07_发布物料/04_封面文案.md` | Unified cover headline / subhead copy, per-platform cover wording, and multi-aspect crop deliverable checklist. |

## Required Structure & Editorial Boundaries

- **6 independent platform switches & Markdown contract**: Desktop `#/publish` provides **6 independent platform switches** — **Douyin** (`douyin`, default ON), **Kuaishou** (`kuaishou`, default OFF, with a 1-click `sameAsDouyin` sync toggle), **WeChat Channels** (`channels`, default ON), **Xiaohongshu** (`xiaohongshu`, default ON), **Bilibili** (`bilibili`, default ON), and **YouTube** (`youtube`, default OFF). On disk, the formal copy files (`01_标题.md`–`04_封面文案.md`) keep the `## 抖音/快手` section containing `### 抖音` and `### 快手` subsections so the Markdown file contract stays stable, with overall platform specs governed by `00_发布总表.md`.
- **Two-tier validation rulers (hard limits vs soft warnings)**:
  - **Hard platform limits (errors)**: **Bilibili** (title ≤ 80 chars, at most 1 primary topic, ≤ 10 regular tags, description ≤ 2000 chars) and **YouTube** (title ≤ 100 chars, description ≤ 5000 UTF-8 bytes, combined `#hashtags` across description and tag list ≤ 60).
  - **Soft operational rulers (yellow warnings)**: **Douyin / Kuaishou** (title 30 chars / body 300 chars / 5 tags), **Xiaohongshu** (20 chars / 1000 chars / 10 tags), and **WeChat Channels** (30 chars / 1000 chars / 10 tags).
- **Fixed file contract**: each formal copy file (`01_标题.md`–`04_封面文案.md`) keeps a `来源亮点` (source highlights) section, platform-partitioned `## <Platform>` sections, and a trailing `避免:` negative-constraint section.
- **Read-only upstream discipline**: Step 7 reads Step 1 and Step 3 as read-only inputs and never depends on rough-cut files from Step 6. It produces publish-ready copy and local cover assets only, without tracking post-publication platform analytics or upload states.
- **No leaks or invented hooks**: public-facing copy must never contain internal project codenames, file paths, credentials, or selling points that do not appear in the finished video.

## Working in CraneFilm (`#/publish`)

Open **Publish Materials (`#/publish`)** in [CraneFilm](../desktop/index.md) to edit, audit, crop covers, and copy all five files under `07_发布物料/` in one workspace:

- **Independent platform switches & Kuaishou sync**: toggle any of the 6 platforms independently, sync Kuaishou copy from Douyin in one click (`sameAsDouyin`), and view live hard-error / soft-warning rulers while editing, with unsaved-change guards and full integration with Centralized Review (`#/review`).
- **Pre-publish leak scanner & one-click sanitizer**: automatically scans titles, descriptions, tags, and cover text for internal IDs (`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`/`shot-`/`scene-`/`group-`/`seg-`/`SRC-`/`DOC-`/`ANN-`/UUIDs), deprecated `搜索关键词：` labels, template placeholders (`TODO`/`TBD`/`&#123;&#123;Image n&#125;&#125;`), local/project file paths, and leaked credentials, offering one-click sanitization before copying.
- **Multi-aspect cover cropping workbench (`07_发布物料/封面素材/`)**:
  - Generates deterministic offline master covers (`07_发布物料/封面素材/master-16x9.png` at 1920×1080 or `07_发布物料/封面素材/master-3x4.png` at 1080×1440, zero model credits) or imports your chosen cover image.
  - Crops and exports 4 platform ratios directly into `07_发布物料/封面素材/cover-16x9.png`, `cover-3x4.png`, `cover-4x3.png`, and `cover-6x7.png` (recording normalized crop coordinates and delivery status in `07_发布物料/04_封面文案.md`).
  - Displays **overlay-only** platform safe-zone guides in the preview modal (playback progress bar, top-right badge, and vertical interaction bar margins — never burned into exported PNG pixels) and warns when source or cropped dimensions fall below `720px`.
