# Step 6：执行计划与粗剪交付

Step 6 负责统筹图片与视频生成批次、维护四态分离的素材记录、带来源留痕地收编外部素材，并完成本地粗剪排镜与成片/工程交付。

## 核心文件（`06_执行计划/`）

- `06_执行计划/00_执行计划.md` —— 生产总控单（汇总 Step 0–7 交付状态、阻塞项、缺口、包装物料与放行条件）
- `06_执行计划/01_图片执行计划.md` —— 可分发、可多人协作的关键帧图片执行单
- `06_执行计划/02_视频执行计划.md` —— 可分发视频执行单（继承 `aspect_ratio`、`platforms.video.model` 及由模型参数驱动的 `platforms.video.max_shot_seconds`：默认 15 秒软建议、30 秒常规创作参考，支持长镜头视频模型显式配置最高 120 秒）
- `06_执行计划/03_剪映后期剪辑清单.md` —— 由 `content assemble` 从 `03_分镜与镜头/` **自动汇总生成** 的后期剪辑与包装节点清单（配套片名标题、贴图、花字等后期物料存放在 `06_执行计划/包装物料/`）
- `06_执行计划/00_粗剪顺序表.md` —— 由 `roughcut plan` 生成或刷新的 CLI 粗剪排镜顺序表

## 引用其他步骤文件的写法

- 跨步骤引用优先使用反引号相对路径文本，例如 `` `../04_关键帧生成/00_图片发片提示词总单.md` ``，最稳妥且不受观看层路径重写影响。
- 若使用 Markdown 链接，目标必须相对**引用文件自身所在目录**可解析（`verify` 会报 `broken-relative-link`）。
- 执行状态统一指向 `素材记录/`：**平台状态、下载状态、审核状态、选用**四项严格分离；审核与选用始终只由人决定；废弃大文件瘦身后下载状态写「已清理（未本地保留）」，候选元数据、哈希与远端地址仍完整可追溯。

## 媒体收编、批量导入、进度回写与清理（`media`）

外部平台生成或手动下载的图片/视频统一经 `media` 命令收编入库，不再直接堆放在 `outputs/`：

### 1. 单条 / 小批量带来源留痕收编（`media ingest`）

```powershell
cranefilm media ingest --project <project-path> `
  --target "镜头-001/关键帧-01" --file "<local-image>" `
  --platform "Midjourney" --model "v8.2" --prompt "<提示词>" `
  --note "候选说明" --source-url "https://example.com/asset" [--dry-run]
```

- 将本地图片或视频按当前短标题与递增轮次/候选号直接归档至对应实体目录（`02_世界设定/<类别>/<主对象名>/`）、对称三级镜头目录（`04_关键帧生成/...` 或 `05_视频生成/...`，无 `_媒体/`）或参考素材库（`--target reference`），并同步写入 `素材记录/` 与 `素材记录/生成批次/`。
- `--target` 支持 `镜头-001/关键帧-01`、`镜头-001`、`@角色名三视图`、`reference` 等格式；可选来源留痕参数 `--platform`、`--model`、`--prompt`、`--note` 与 `--source-url`（仅允许无敏感签名参数的 `http(s)` 网址）会直接呈现于桌面暗房来源徽章与 MCP `list_media_status`。
- 入库后来源记为「导入」，审核默认「未审」，选用默认「否」。

### 2. 目录级批量扫描导入（`media import-batch`）

```powershell
cranefilm media import-batch "<local-folder>" --project <project-path> `
  --category auto --skip-duplicates --platform "即梦" --model "Seedream" [--approve] [--enable] [--dry-run]
```

- `--category` 支持 `auto`、`character`、`scene`、`prop`、**`style`** 与 `transition`。
- `auto` 模式会自动归类设定图（含 `style` 风格图）、衔接帧，并同时识别 **显式镜头关键帧图片** 与 **显式镜头视频**，按单资产独立版本入库到对应目录，同时产出图文冲突对账清单（可用 `--report <path>` 指定清单输出位置）。
- `--skip-duplicates` 在同目标已存在相同 SHA-256 候选时自动跳过重复复制与记录。
- `--approve` 将入库候选标为已审可用（`accepted`）；`--enable` 将图片候选写入多视角启用清单 `active_variants[]`（镜头视频仍维持人工单选，绝不由此开关自动选用）。

### 3. 轻量进度回写与安全瘦身

- `media mark-generated --project <project-path> --shot <id> --status passed|generated|failed [--credits <n>] [--version <n>] [--note "<说明>"]`：无需先复制大体积 MP4，即可轻量记录镜头视频生成进度与积分消耗。
- `media prune --project <project-path> --dry-run [--keep-recent N]`：先预览待清理废弃文件；确认后加 `--yes` 执行，仅删除 **「已审不可用」且未选用** 的本地大文件，绝不删已审可用、未审或当前选用文件。

## 桌面端粗剪排镜、三轨音频与内置纯 LGPL FFmpeg 本地交付（`#/production`）

在 [CraneFilm](../desktop/index.md) 的 **「成片制作与导出」（`#/production`）** 中可完成可视化粗剪、多轨音频混音与离线出片：

- **视频、字幕与三轨音频时间线实时混音**：在 `.cranefilm/sequence.json` 中编排视频片段与静图占位段，并同步编排 **配音**、**配乐（BGM）** 与 **音效（SFX）** 三条独立音频轨，支持单轨静音（`M`）/ 独奏（`S`）、出入点裁切、音频属性调节（0%–200% 音量、淡入淡出、循环铺满）、字幕轨编辑、60 步撤销重做与联锁双 `<video>` A/B 预卷播放的 Web Audio 实时混音。
- **可移植项目内音频素材库（`assets/library/audio/`）**：导入 `.mp3`、`.wav`、`.m4a`、`.aac`、`.ogg` 与 `.flac` 音频并按 SHA-256 自动去重，只记录相对路径，跨机器迁移零失效。
- **内置纯 LGPL FFmpeg 直出多轨混音与中文字幕 MP4**：调用随包内置的纯 LGPL **FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK** 字体，将配音、配乐与音效按音量、淡入淡出、循环与软限幅保护混音进成片并烧录/封装中文字幕，全离线出片、零云端费用（缺视频片段可选择静图占位或跳过，绝不阻断导出）。
- **专业剪辑软件工程导出**：一键导出含多轨音频与淡入淡出的 **剪映原生草稿**，或跨平台 **OpenTimelineIO（`.otio`）/ FCP7XML（`.xml`）** 工程与按序分段音视频素材包。

## CLI 粗剪交付命令族（`roughcut`）

面向命令行与脚本化场景，`roughcut` 命令族将已选素材按序交给剪映继续剪辑，绝不改写创作正文：

- `roughcut plan --project <project-path> [--check]`：从内容树与素材记录生成或刷新 `06_执行计划/00_粗剪顺序表.md`（「成片顺序」列可手改，`--check` 仅校验不写入）。
- `roughcut pack --project <project-path> --out <导出目录>`：按顺序表导出只读素材包（按成片顺序编号的分段目录 + 顶层清单），只复制不移动、绝不覆盖原件。
- `roughcut draft --project <project-path> [--name <草稿名>]`：生成剪映 11.6 原生草稿（全新编号、离线加密、多重安全护栏：剪映或托盘运行中拒绝写入、校验 `videoeditor.dll` 指纹、注册前备份 `root_meta_info.json`、拒绝覆盖已有草稿目录）。

> 说明：CLI 的 `00_粗剪顺序表.md` 与桌面端时间线（`.cranefilm/sequence.json`）各自独立维护；粗剪产物按「未定稿材料」对待，Step 7 发布物料不读取也不依赖它们。剪映升级导致指纹变化时，请参照 `apps/cli/vendor/README.md` 重新适配。
