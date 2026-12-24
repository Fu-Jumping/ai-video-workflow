# CraneFilm — 导演伴侣桌面工作台

**CraneFilm**（`apps/desktop/`）是专为人类导演打造的 Electron + React 暗房青蓝可视化桌面工作台。它与 CLI、11 家外部 AI 客户端读写**完全相同的本地作品文件夹**（`project.config.yaml`、`01_概念策划/` 到 `07_发布物料/`、`素材记录/` 与 `.cranefilm/`），让你在可视化审片、精修与外部 AI 批量协作之间无缝切换。

## 下载、校验与启动

### 方式一：Windows x64 安装包（创作者推荐）

仓库工作流 `.github/workflows/build-ffmpeg-lgpl.yml`（默认标签 `v0.1.0`）会产出 Windows x64 草稿发行物：

- **免管理员提权 NSIS 安装包**：`CraneFilm-0.1.0-x64-Setup.exe` 默认安装到当前用户目录（`%LOCALAPPDATA%`），无需管理员权限即可完成安装。
- **随包内置纯 LGPL 运行时**：自带纯 LGPL 编译的 **FFmpeg 7.1.1**、**OpenH264** 与 **Noto Sans CJK** 中文字体，离线即可直出带中文字幕的成片 MP4（许可声明见 [THIRD-PARTY-NOTICES.md](https://github.com/Fu-Jumping/cranefilm/blob/master/THIRD-PARTY-NOTICES.md)）。
- **SHA-256 完整性校验**：运行安装程序前，建议用 PowerShell 将文件哈希与同批发布的 `SHA256SUMS.txt` 逐字核对：

```powershell
Get-FileHash .\CraneFilm-0.1.0-x64-Setup.exe -Algorithm SHA256
```

- **Windows SmartScreen 提示说明**：未购置商业代码签名证书的开源社区构建在首次运行时可能触发 Windows Defender SmartScreen 拦截。请先核对 `SHA256SUMS.txt` 一致后，再点击 **「更多信息 → 仍要运行」**。

### 方式二：从源码本地启动

环境要求：**Node.js 24+**、**pnpm 10+**。

```powershell
pnpm install
pnpm --filter ./apps/cli build
pnpm desktop:dev
```

本地构建、测试与打包命令：

```powershell
pnpm desktop:build
pnpm desktop:test
pnpm desktop:dist
```

## 四区暗房工作台全貌

CraneFilm 采用 **暗房青蓝双主题体系**（默认深色暗房，便于看图审片；左侧导航轨底部可一键切换高对比浅色主题），由四个固定区域构成：

1. **顶部标题栏（38px）**：回到主页、在系统资源管理器中定位作品文件夹、项目切换下拉菜单、快捷「项目配置」入口、页面面包屑、未保存改动圆点、后台生成状态胶囊与最近项目菜单。
2. **左侧纯图标导航轨（50px）**：工作流快捷入口、**项目总览**（`#/overview`）、**集中审核**（`#/review`，带待审数量徽标）、**暗房选片**（`#/generation`，带任务状态点）、**素材库**（`#/library`）、**项目配置**（`#/project-config`），以及底部主题切换与**应用设置**（`#/app-settings`）。
3. **底部 L 形 7 步工作流步骤条（40px）**：直观串起 7 个制片步骤（`#/planning`、`#/settings`、`#/storyboard`、`#/images`、`#/videos`、`#/production`、`#/publish`），已完成步骤以青色高亮。
4. **主工作区画布**：聚焦当前环节的编辑、预览、对比审核或时间线操作，内置跨进程写锁与外部文件变更实时提醒。

## 建项、导入剧本与 1–7 步可视化工作区

### 开始页（`#/open`）与项目总览（`#/overview`）

- **新建作品**：可视化选择作品名、保存父目录、画幅比例、默认生图/生视频模型、主用外部 AI 编辑器、工作流模式（`standard` 或 `agile`）与关键帧策略（`all` / `on_demand` / `skip`，默认预选 `standard` + `on_demand`）。
- **导入已有剧本**：在开始页或策划工作区可直接导入或粘贴既有剧本，一键以剧本优先模式落盘到 `01_概念策划/剧本.md`，无需手敲 CLI 命令。
- **打开已有作品**：直接打开 CLI 或桌面端生成的任意作品目录，支持最近项目健康检查与文件夹移动后的一键重定位。
- **项目总览（`#/overview`）**：一眼掌握各步骤完成度、镜头统计、素材齐备情况、外部待审批次计数，并支持一步直达任意步骤。

### 策划 / 设定 / 分镜 / 发片 / 发布可视化工作区

- **策划与剧本（`#/planning`）**：可视化编辑 `00_决策记录.md`、`01_自由抽卡沙盒.md`、`故事内核.md` 与 `剧本.md`，支持大纲定位与离页防丢守卫。
- **世界设定（`#/settings`）**：维护单实体一目录结构（`02_世界设定/<角色|场景|道具|风格>/<主对象名>/00_<主对象名>.md`）、6 类稳定编号（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`）、角色多状态、场景多角度与定妆参考图。
- **分镜与镜头（`#/storyboard`）**：浏览和编辑四层树（`场 / 镜头组 / 镜头 / 分镜`），管理 `#### 关键帧 NN` 区块，并完整保留 `` `[@显示名](ref:实体编号)` `` 双向实体引用。
- **关键帧（`#/images`）与视频（`#/videos`）**：预览拼装后的发片提示词，支持单镜手工改写与锁定（安全存于 `.cranefilm/shot-overrides.json`），并支持 **敏捷直出视频与单镜关键帧灵活切换**（`workflow.profile: agile`、`workflow.keyframe_mode: all | on_demand | skip`——`skip` 下可单镜补帧，`all` 下也可单镜跳过，切换绝不删已有提示词或媒体）。
- **成片制作与导出（`#/production`）**：双轨粗剪时间线、A/B 预卷播放、字幕编排与多路线本地交付。
- **发布物料（`#/publish`）**：可视化编辑 `07_发布物料/` 下多平台标题、简介正文、话题标签与封面文案。

## 暗房选片台（`#/generation`）

暗房选片台将所有候选图片与视频汇聚在沉浸式对比界面中：

- **来源徽章清晰区分**：每张候选图/视频明确标注 **「外部导入」** 或 **「项目生成」** 徽章，同时展示来源平台、模型与轮次候选编号。
- **折叠来源输入区**：导入外部平台生成的素材（Midjourney、即梦、可灵、Runway 等）时，可展开折叠来源区填写平台、模型、提示词、备注与规范 `http(s)` 来源网址。
- **完整覆盖 `style` 风格分类**：支持在 `character`（角色）、`scene`（场景）、`prop`（道具）、**`style`（风格）**、`keyframe`（关键帧）、`video`（镜头视频）与 `transition`（衔接帧）间统一选片。
- **人工决策红线**：导入或下载绝不替导演自动选中候选；「审核状态」与「是否选用」始终由导演亲手拍板，并同步写入 `素材记录/`。

## 参考素材库（`#/library`）

项目内参考素材库将所有外部灵感素材安全复制进作品目录，并通过 `.cranefilm/references.json` 与 CLI / MCP 跨端同步：

- **图片与视频自动去重**：支持拖拽、剪贴板粘贴与文件选择导入，自动归档至 `assets/library/references/`，按 **SHA-256** 跳过完全重复文件，并用 **dHash** 提示视觉高度相似素材。
- **独立参考文档收编区**：一键导入 `.md`、`.txt`、`.pdf`、`.docx`、`.xlsx`、`.pptx`、`.csv` 等参考文档——开启 Step 0 的项目自动归入 `00_前期研究/_资料库/SRC-xxxx/` 并同步更新 `01_资料索引.md`，未开启 Step 0 的项目归入 `assets/library/docs/DOC-xxxx/`。
- **来源编辑弹窗**：随时打开来源元数据弹窗补录或修改标题、来源说明、平台、模型、提示词、来源网址与标签，修改即时同步给 CLI `ref list` 与 MCP `list_media_status`。
- **筛选、重连与快捷动作**：提供 5 个筛选页签（全部 / 外部原图 / 自生素材 / 未引用 / 原图缺失），支持原图缺失高亮与目录批量重连、局部裁切、零额度设为设定定妆图，或直接指派给关键帧/镜头。

## 集中审核页（`#/review`）

当外部 AI 完成正式文稿修改并执行 `review push`（或 MCP `review_push`）后，改动批次会统一汇入 `#/review`，让你像导演审样片一样把关文字改动：

- **三栏审阅舞台**：左栏队列（待审 / 已处理页签 + 剧本/设定/分镜/提示词/发布分类筛选）、中栏字段级业务语义差异对比、右栏原文速览面板。
- **字段级红绿 Diff**：基于 `.cranefilm/review-baseline/` 按业务字段展示红绿增删改对比，不再迷失在杂乱的整行文本差异里，并同步展示校验、Prompt Linter 与新鲜度检查计数。
- **现稿 / 原稿双视角**：右栏速览支持一键切换 **「现稿」**（磁盘当前最新文稿）与 **「原稿」**（本轮外部 AI 改动前的基线版本）。
- **逐处局部保留并推进基线**：同一文件内可以只保留满意的字段改动、撤销不想要的字段——桌面端会准确合并写盘并自动推进 `.cranefilm/review-baseline/`，保证下一轮审核基线干净准确。
- **`ANN-xxx` 结构化返修单**：点击「提修改」可针对具体文件或字段签发结构化返修工单，持久化到 `.cranefilm/review-annotations.json` 并同步镜像至 `文档/智能体工作区/待返修批注.md`。外部 AI 通过 `list_open_annotations` / `review annotations` 读取工单，改完后携带 `--resolves ANN-xxx` 推审即可自动核销。
- **`.cranefilm/shot-overrides.json` 手工锁定保护**：你在桌面端手工精修并锁定某镜头的关键帧或视频提示词后，即便外部 AI 后续修改了上游 `03_分镜与镜头/`，`content assemble` 仍会坚守你的锁定文案，同时 `#/review` 会显眼标出锁定冲突提醒，由你决定维持锁定还是解锁采纳新稿。

## 粗剪时间线与本地交付（`#/production`）

桌面端 Step 6 提供全离线粗剪排镜与多格式交付能力：

- **双轨时间线与 A/B 帧精确预演**：在横向时间线上排布已选镜头视频与静图占位段，支持出入点微调、音轨音量开关、字幕轨编辑、60 步撤销重做（`Ctrl+Z` / `Ctrl+Y`）与双 `<video>` A/B 预卷播放。
- **导出前体检（Preflight）**：导出前自动核查缺视频片段、未审片段、画幅、帧率与总时长；存在缺片时绝不硬阻断导出（可选择以静图占位或跳过缺片继续出片）。
- **本地直出带中文字幕 MP4（纯 LGPL FFmpeg）**：调用随包内置的纯 LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK 字体，全离线合成带中文字幕的 MP4 样片，零云端费用。
- **专业剪辑软件无缝交接**：
  - **剪映原生草稿**：直接生成加密的剪映草稿并安全注册（写入前自动检查剪映进程状态并备份草稿索引）。
  - **跨平台剪辑工程包**：导出 **OpenTimelineIO（`.otio`）**、**FCP7XML（`.xml`）**、按成片顺序编号的分段素材目录与交付清单，方便接入达芬奇（DaVinci Resolve）、Premiere Pro 或 Final Cut Pro。

## 继续阅读

- 一键对接 11 家外部 AI 工具：[外部 AI 协作全景（11 家客户端）](../ide-integrations/external-ai-collaboration.md)
- 完整了解 0–7 步制片规范：[工作流总览](../workflow/overview.md)
- 掌握日常校验与集中审片节奏：[校验、审核与迭代](../quickstart/verify-and-iterate.md)
