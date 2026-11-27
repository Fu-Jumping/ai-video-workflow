# Step 5: Video Prompts

The default generation model is Seedance, using Seedance 2.0 in all-purpose reference mode with a 15-second target.

A formal file lives at `05_视频提示词/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN.md` (file names carry no short title). Links back to `内容/` use `../../../内容/...`; links to a same-group keyframe use `../../../04_图片提示词/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN-关键帧-NN.md`. Generated shot videos go to `05_视频提示词/场-XXX_<场名>/镜头组-XXX_<组名>/_媒体/`, for example `镜头-001_清晨前的邀请_v001_c01.mp4`; `outputs/` holds only the Step 6 final export and roughcut material package. Each generated file ends with a read-only `## 媒体预览` section maintained by content assemble: a relative preview of a real file in the same `_媒体/`, or a text-only placeholder when nothing is downloaded. It is not one of the five required sections and does not replace the review and selection decisions kept in media records.

Each formal file contains `元信息`, `平台执行设置`, `参考素材映射`, `可复制提示词`, and `负面约束`. The copy-ready prompt follows four parts: material-to-subject binding, overall generation task, 1-4 consecutive `镜头N：` sections, and a global audiovisual style closure.

Each `镜头N：` maps to Step 3 `分镜 N` and is ordered as framing/viewpoint, camera motion, subject action and visible emotion, environmental change, then synchronized sound or dialogue. Every formal prompt explicitly states `无配乐、无字幕`; ambient sound, action sound, dialogue, and diegetic text remain allowed.
