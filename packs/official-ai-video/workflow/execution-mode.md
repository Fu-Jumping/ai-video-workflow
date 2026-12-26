# Execution Mode

- Step 6 is an execution plan system, not a loose checklist.
- `06_执行计划/00_执行计划.md` is the human control surface.
- `06_执行计划/01_图片执行计划.md` and `06_执行计划/02_视频执行计划.md` are execution tables for image and video work.
- `06_执行计划/03_剪映后期剪辑清单.md` is auto-assembled from `03_分镜与镜头/` by `cranefilm content assemble` (read-only; do not hand-edit); title cards, overlays, stickers, and post-production packaging assets live in `06_执行计划/包装物料/`.
- All links in execution files must use relative paths.
- Execution state lives in the project `素材记录/` records: platform status, download status (`未下载` / `已下载` / `下载失败` / `下载状态未知` / `已清理（未本地保留）`), review status, and selection are four separate fields, never merged into one "done".
- Rejected and unselected local large media files may be reclaimed via `cranefilm media prune --dry-run` followed by confirmed prune, setting download status to `已清理（未本地保留）` while preserving full metadata, prompts, hashes, and remote URLs.
- A platform-completed item is not an accepted item. Only a human writes review status and selection.
- Failures are classified before any retry: remote status unknown (query the original task first), remote failure (re-authorize before resubmitting), and generated-but-not-saved (re-download only, never regenerate).
- Retries keep the original version and candidate numbers; a failed round is never recycled and an existing file is never overwritten.
