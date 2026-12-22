# 官方示例-云上早市

这是一个由 `ai-video-workflow` 生成的 AI 视频创作项目，不是 `ai-video-workflow` 工具仓库本身。

## 从这里开始

1. 请在你的 AI 智能体中打开这个项目目录。
2. 让智能体先读取 `AGENTS.md` 和 `文档/智能体工作区/入口说明.md`。
3. 从 `00_前期研究/00_研究总览.md` 开始补全前期研究与资料整理；进入 Step 1 时先做决策访谈，答复记入 `01_概念策划/00_决策记录.md`，P0 决策确认后再动笔。
4. 以步骤零到步骤七的源文件作为事实源。
5. 按场完整剧情写在 `01_概念策划/剧本.md`。

## 目录结构与发片总单

- `02_世界设定/` 按 `角色/`、`场景/`、`道具/`、`风格/` 分目录存放单实体设定卡与参考图；`02_世界设定/00_设定总表.md` 由 `content assemble` 自动生成。
- `03_分镜与镜头/` 按「场-XXX/镜头组-XXX/镜头-NNN」存放唯一权威正文与两张总表（`00_镜头总表.md`、`01_分镜总表.md`）。
- `04_关键帧生成/` 与 `05_视频生成/` 按「场-XXX/镜头组-XXX/镜头-NNN」就近存放生成的关键帧图片与镜头视频（衔接帧在 `05_视频生成/_衔接帧/`）；`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 由 `content assemble` 自动生成。

## 常用命令

```powershell
ai-video-workflow content assemble --project .
ai-video-workflow verify --project . --ide codex
ai-video-workflow review push --project . --title "<标题>" --summary "<摘要>"
ai-video-workflow ref ingest <外部参考文件或目录> --project .
ai-video-workflow media ingest --project . --target <对象或镜头> --file <文件路径>
ai-video-workflow dreamina status --project .
ai-video-workflow export-obsidian --project . --in-project-view
ai-video-workflow verify-obsidian --project . --in-project-view
```

## Obsidian 边界

如果使用 Obsidian，请把 `_views/obsidian/` 作为 vault 打开。不要把这个项目根目录本身当作 Obsidian vault。

外部 vault 模式仍可使用：`ai-video-workflow export-obsidian --project . --out <vault-path>`。
