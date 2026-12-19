# Step 4: Image Prompts

Each file represents one stable keyframe and lives at `04_图片提示词/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN-关键帧-NN.md` (the file name carries no short title; links back to `内容/` use `../../../内容/...`). Metadata must record the shot group, shot ID, mapped storyboard segment, and key moment. Generated keyframes go to `04_图片提示词/场-XXX_<场名>/镜头组-XXX_<组名>/_媒体/`, for example `镜头-001_清晨前的邀请_关键帧-01_v001_c01.png`; `outputs/` holds only the Step 6 final export and roughcut material package. Each generated file ends with a read-only `## 媒体预览` section maintained by content assemble: a relative preview of a real file in the same `_媒体/`, or a text-only placeholder when nothing is downloaded. It is not part of the three required sections and does not replace the review and selection decisions kept in media records.

Every formal file keeps the fixed `快速导读`, `中文完整版本`, and `可复制提示词` sections. Both prompt versions must independently reconstruct the same frame and carry every semantic `@角色三视图` / `@场景图` reference declared by Step 3.

When `workflow.keyframe_mode` is `skip`, 0-keyframe shots require no Step 4 files. If a single shot opts in under D63 and has Step 4 files on disk, `verify` still checks freshness, required sections, traceability, and ceiling/metadata for those files, and `libtv verify` still checks their copyable prompt and approval status.
