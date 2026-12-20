# Step 6: Execution Plan

Step 6 uses:

- `00_执行计划.md`
- `01_图片执行计划.md`
- `02_视频执行计划.md`

## Referencing files from other steps

- Prefer backtick relative path text, e.g. `` `../04_关键帧生成/00_图片发片提示词总单.md` ``, which stays outside Markdown link resolution.
- If you use Markdown links, the target must resolve relative to the **referencing file's own directory** (e.g. `06_执行计划/00_执行计划.md` referencing Step 4 must use `../04_关键帧生成/00_图片发片提示词总单.md`); `verify` checks whether relative link targets exist (`broken-relative-link`). Note the Obsidian view layer re-resolves links using vault paths, so a link valid in the source layer can still break in the projection; prefer backtick paths for cross-step references.
- Execution status references `素材记录/`: platform status, download status, review status and selection stay separate; LibTV auto-writes `素材记录/` and `素材记录/生成批次/` for saved, no-URL, and local-save-failed outcomes, while review and selection remain human-only. Process media goes directly into the matching entity or 3-level shot directory (no `_媒体/` wrapper); `outputs/` holds the final export and roughcut material package only. Download status can also be "pruned (no local copy)": a large local file was slimmed down, but the candidate metadata, hash, and remote address remain traceable.

## Media Ingest and Prune (media)

- `media ingest --project <project-path> --target <target> --file <source> [--dry-run]`: archives manually downloaded images/videos directly into the matching entity or 3-level shot directory (no `_媒体/` wrapper) under the current short title with the next round/candidate number, and writes the main record plus batch record. Targets accept `镜头-001/关键帧-01`, `镜头-001`, `@角色名三视图`, and similar forms; one target can take 2-3 files as candidates of the same round. The source becomes "imported", review stays unreviewed, and selection stays false.
- `media prune --project <project-path> --dry-run [--keep-recent N]`: previews disposable files first; run `media prune --project <project-path> --yes` to actually delete. Only rejected, unselected local files that are not the current selection are removed, and their status becomes "pruned (no local copy)". Accepted, unreviewed, and selected files are never deleted.

## Rough-Cut Delivery (roughcut)

Rough-cut delivery is handled by the `roughcut` CLI command family. It hands the selected media to JianYing in order for further editing and never rewrites creation content:

- `roughcut plan --project <project-path>`: creates or refreshes `00_粗剪顺序表.md` in this directory from the content tree and media records; the cut-order column may be edited by hand and `--check` validates only. Confirming order and selection in the plan counts as completing the rough-cut confirmation.
- `roughcut pack --project <project-path> --out <directory>`: exports a read-only media pack — per-cut-order segment folders plus a top-level manifest (source shot/storyboard, file version, dialogue/subtitle flags, missing items, check status per item); it copies originals and never overwrites or moves project files.
- `roughcut draft --project <project-path> [--name <draft-name>]`: generates a native JianYing 11.6 draft directly (fresh ids, offline encryption, draft index backed up before registration). Safety rails: refuses to write while JianYing is running (tray process included), verifies the `videoeditor.dll` fingerprint and errors out on version mismatch, and refuses to overwrite an existing draft directory. Always open JianYing and check the generated draft manually.

Constraints: the CLI `00_粗剪顺序表.md` plan table is maintained separately from the desktop workbench (`apps/desktop/`) timeline state (`.avw/sequence.json`); the media pack is a standalone snapshot of the moment the order was confirmed and is not rewritten when selections change later; rough-cut outputs are treated as undecided material — Step 7 (publishing) neither reads nor checks them. When JianYing upgrades and the fingerprint no longer matches, re-adapt per `apps/cli/vendor/README.md`.
