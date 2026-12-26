# LibTV Asset Adapter

`cranefilm libtv ...` is the LibTV asset execution adapter. It only handles asset upload, references, image/video generation, and result download.

## Boundary

- Source of truth: Step 0-7 Markdown + `project.config.yaml`
- LibTV responsibilities: anchor upload, node/reference edges, image/video generation, result download
- Not responsible: story/plot, storyboard design, `script storyboard`
- Never rewrites Step source files

## Commands

```text
cranefilm libtv login ...
cranefilm libtv logout
cranefilm libtv account ...
cranefilm libtv workspace ...
cranefilm libtv project ...
cranefilm libtv node ...
cranefilm libtv group ...
cranefilm libtv upload ...
cranefilm libtv download ...
cranefilm libtv model ...
cranefilm libtv plan
cranefilm libtv apply
cranefilm libtv redownload
cranefilm libtv pull
cranefilm libtv status
cranefilm libtv verify
cranefilm libtv verify-order
cranefilm libtv approve
cranefilm libtv review
cranefilm libtv refine
```

## Asset Chain

```text
Step2 anchors -> Step4 keyframes -> Step5 videos
     upload          generate/download      generate/download
```

Local layout:

```text
02_世界设定/<角色|场景|道具|风格>/<主对象名>/<object-id>_<short-title>[_<usage>]_v<NNN>_c<NN>.png
04_关键帧生成/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/<object-id>_<short-title>_keyframe-NN_v<NNN>_c<NN>.png
05_视频生成/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/<object-id>_<short-title>_v<NNN>_c<NN>.mp4
.libtv/project.json
.libtv/state.json
```

Examples: `镜头-001_清晨前的邀请_关键帧-01_v001_c01.png` and `镜头-001_清晨前的邀请_v001_c01.mp4`. `outputs/` holds only the Step 6 final export and roughcut material package, never process media. Every download outcome (saved, no URL, local save failed) writes `素材记录/` and `素材记录/生成批次/`; review status and selection remain human-only.

Files downloaded manually elsewhere are imported with `media ingest --project <project> --target <target> --file <file>`: they are archived under the current short title with the next round/candidate number, source becomes "imported", platform status becomes "completed", download status "downloaded", while review stays unreviewed and selection stays false. Use `media prune --project <project> --dry-run` before an explicitly confirmed cleanup; only rejected, unselected local files are removed, and their download status becomes "pruned (no local copy)" while metadata and remote URLs remain. Renaming a shot-group short title never moves landed files: each candidate's frozen directory plus the group-number prefix fallback keeps old files locatable.

## Model Mapping

Configure in `project.config.yaml`:

```yaml
libtv:
  image_model: lib-image-2.6-s
  video_model: star-video2.5
```

Built-in defaults when not configured:

- `midjourney -> mj-v8.2`
- `gpt-image-2 -> lib-image-2.6-s`
- `openai -> lib-image-2.6-s`
- `seedance -> star-video2.5`

> **Model distinction (`lib-image-2.6-s` vs `lib-image-2`):**
> - **Default first-pass generation (`libtv apply`)**: uses `lib-image-2.6-s` (`DEFAULT_LIBTV_IMAGE_MODEL`) when `platforms.image.default` is `gpt-image-2`/`openai` and `libtv.image_model` is unset.
> - **Step 4 prompt-sheet contract marker & `libtv refine`**: Step 4 `## 平台执行参数` declares `平台：gpt-image-2` and `LibTV 模型：lib-image-2` for `verify` contract checks (`lib-image-2.6-s` also passes substring matching), while `libtv refine` always targets the dedicated `lib-image-2` catalog model.

## Review and Two-Stage Refine

After a keyframe/anchor first version is generated, it enters a human review loop:

1. `libtv review <id> --decision direct|refine|regenerate [--feedback <text>]`: record the review decision (usable as-is / needs refine / needs regeneration). `id` looks like `group-001/shot-001/keyframe-01` or `@角色名三视图`.
2. `libtv refine <id> --instruction <Chinese fix instruction> [--base first|current]`: create a refine node with GPT Image 2 (LibTV model `lib-image-2`) based on human feedback. The refine prompt is generated dynamically by the CLI from a "fix only the listed issues, keep everything else unchanged" template; `--base first` returns to the first version, `--base current` builds on the latest round. **Refining triggers real generation: the CLI requires an explicit `--allow-generation` flag and refuses to run without it.**
3. `libtv approve <id>`: human approval. If refine rounds exist, `finalNodeId` points to the latest refine node and the keyframe status becomes `final_approved`, so the refined image joins the main chain referenced by Step 5 video generation; without refine rounds it points to the first version (status `approved`).

Status: `libtv status` prints each keyframe/anchor with `review` (decision), `final` (main-chain node), and `rounds` (refine rounds); MCP `mcp-context` exposes refine round counts, and the Obsidian dashboard shows refine rounds and the latest refine node. For impact tracing, `impact --image <node> --project <path>` maps a LibTV image node back to affected Step 4/5 files.

## Edge Order and Placeholders

- Video nodes write `imageListOrder` / `mixedListOrder` in `--left` order.
- `&#123;&#123;Node "name"&#125;&#125;` placeholders are rewritten to `&#123;&#123;Image n&#125;&#125;` (or `&#123;&#123;Mixed n&#125;&#125;`) based on reference order.
- Step 5 `素材上传顺序` is already checked by `libtv verify-order` via `orderTokens` against the actual node order.

## Implemented Capabilities

- Upload: uses a locally installed official `libtv` CLI (configurable via `LIBTV_CLI_BINARY`); errors with manual installation guidance when missing and never runs remote auto-install scripts.
- Phone login: `libtv login phone` supports send-code and code login.
- Download: direct single-file download; multi-file/watermark options use the official CLI for ZIP and watermark support.
- Pipe: `libtv node <downstream> --stdin` explicitly reads NDJSON from stdin and treats entries as left references (stdin is not read by default to avoid hanging on open pipes).
- Order contracts: `libtv verify-order --write-contract` writes a contract; subsequent `verify-order` checks orderHash.
- Model availability: `apply` validates model existence before running.
- Review and refine: `libtv review` records direct/refine/regenerate decisions; `libtv refine` creates refine nodes via `lib-image-2` and merges them into the main chain (see "Review and Two-Stage Refine" above).
- Offline verify and dry-run: `libtv verify` (without `--remote`) and `libtv apply --dry-run` do not load credentials; credentials are required only with `--remote` or real execution.
- D63 keyframe approval alignment: shots with planned keyframes (including per-shot keyframes added under `skip`) must be approved first; 0-keyframe shots under `skip`, `on_demand`, and content-tree `all` are allowed without keyframe approval.
- Double-charge protection and safe resume:
  - Before submitting a generation, a deterministic `requestId` (`pendingRequestId`) is persisted to `.libtv/state.json`. Submission timeouts, transport disconnects, HTTP `408`/`502`/`503`/`504` responses, and responses missing `taskId` are classified as `unknown` (`remote-unknown`) rather than `remote-failed`.
  - For `unknown` keyframes/videos, plain `libtv apply --allow-generation` automatically resumes polling the existing `taskId` (or recovers it from canvas node `taskInfo` / `requestId` lookup) without submitting a new generation; `--retry` refuses `unknown` items while preserving the original `taskId`. When retrying `failed` items with an existing `taskId`, CLI verifies remote terminal failure (`status === 3`) before clearing `taskId` and resubmitting.
  - `libtv status` remains strictly read-only (0 credits, never mutates `.libtv/state.json`) while querying remote progress for in-flight or `unknown` tasks that carry a `taskId` and printing actionable next-step hints.
- API endpoint and redirect hardening: `LibTvApiClient` requires public `https://` by default, blocks embedded credentials and private/LAN/cloud-metadata hosts, preserves proxy subpath prefixes, and refuses all 3xx redirects (`redirect: "manual"`) so custom auth headers (`token`, `x-account-id`) are never leaked across origins. For local loopback debugging/testing only, set `LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1` to explicitly allow loopback addresses (`127.0.0.1`/`localhost`/`[::1]`).

## Known Limits

- Upload currently only invokes a locally installed official `libtv` CLI (pure HTTP direct/presigned upload is not yet implemented).
- `account info` `user.id` may not exactly match the official CLI.
- `login web` supports local callback and `--timeout <seconds>` (default 300s; closes the callback server and exits cleanly on timeout).
- `--mock` (mock backend) state lives only in the current process memory: the canvas registry is invisible across processes and commands, so a new process reports `Mock project not found`. The mock serves this repository's own tests only and cannot be used for offline pipeline demos; mock state persistence is not implemented.
