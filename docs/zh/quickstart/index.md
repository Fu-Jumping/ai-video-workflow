# 快速开始

根据你的习惯选择任一条上手路线——两者操作的是**同一套可移植本地作品文件夹**，随时可以自由切换或双端并用。

## 两条推荐上手路径

### 路径一：桌面端直接上手（零命令行门槛）

适合希望在可视化暗房界面中创作、审片与出片的导演和创作者：

1. 前往 GitHub Releases 下载 Windows x64 免提权安装包（`AVW-Desktop-0.1.0-x64-Setup.exe`，随包内置纯 LGPL FFmpeg 7.1.1 + OpenH264 + Noto Sans CJK，安装前核对 `SHA256SUMS.txt`），或从源码本地运行 `pnpm install && pnpm --filter ./apps/cli build && pnpm desktop:dev`。
2. 在开始页（`#/open`）点击 **「新建作品」**（默认预选 `workflowProfile: "standard"` 与 `keyframeMode: "on_demand"`），或直接导入已有剧本开写。
3. 需要外部 AI 帮写或改稿时，打开 **「项目配置 → 外部 AI 协作」**（`#/project-config?tab=collab`），一键复制 **11 家外部 AI 客户端** 的随包免安装 MCP 配置。
4. 完整用法见 [AVW Desktop 桌面端指南](../desktop/index.md)。

### 路径二：CLI + 11 家外部 AI 客户端协作

适合习惯在 Cursor、Claude Code、Codex、Trae、Antigravity、Windsurf、Cline、Gemini CLI、VS Code (Copilot)、OpenCode 或 Cherry Studio 中推进作品的创作者：

- **不熟悉命令行的新手**：先看 [新手：让智能体代跑 CLI](./beginner-agent-init.md)，复制一段引导话术即可让智能体代你装依赖、跑 `init` 并完成起步访谈。
- **想接入 11 家客户端与 MCP 审阅闭环**：查看 [外部 AI 协作全景](../ide-integrations/external-ai-collaboration.md)。

---

## 手动 CLI 初始化与日常命令

环境要求：**Node.js 24+**、**pnpm 10+**。

1. 在 `ai-video-workflow` 工具仓库内运行 `pnpm install`。
2. 运行 `pnpm build`（或 `pnpm --filter ./apps/cli build`）。
3. 先用 `cd` 切到你想存放创作项目的父目录（位于 `ai-video-workflow` 工具仓库之外，例如 `mkdir -p ../my-film-projects && cd ../my-film-projects`）。
4. 通过 `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init ...` 运行交互式或脚本化初始化（若位于同级目录如 `../my-film-projects`，`<repo-path>` 即为 `../ai-video-workflow`）。
5. 运行 `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify --project <project-path> --ide <ide>` 校验结构。
6. 如果校验失败，运行 `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs doctor --project <project-path> --ide <ide>` 获取修复建议。
7. 如果缺少 IDE 运行镜像或 `.agents/skills/`，运行 `node <repo-path>/apps/cli/bin/ai-video-workflow.mjs sync --project <project-path> --ide <ide>`。
8. 默认从 `00_前期研究/00_研究总览.md` 起步；如果已有完整剧本，加 `--start-from script` 并从 `01_概念策划/00_决策记录.md` → `故事内核.md` / `剧本.md` 开始。

交互式初始化（在工具仓库之外的目标父目录运行）：

```powershell
# 将 <repo-path> 替换为你的本地工具仓库路径（例如 ../ai-video-workflow）
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init
```

脚本化初始化：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-ai-video-project --ide codex --image openai --video runway
```

> `init` 会在**当前工作目录**下新建项目子目录（如 `./my-ai-video-project/`）。执行前务必先 `cd` 切到创作项目父目录，避免把作品嵌套建在工具仓库里面。

剧本模式与敏捷直出视频初始化示例：

```powershell
# 已有完整剧本（跳过 Step 0）
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-script-project --ide codex --image openai --video runway --start-from script

# 敏捷直出视频模式 + 按需/跳过关键帧（D63）
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-agile-short --ide cursor --image gpt-image-2 --video seedance --start-from script --profile agile --keyframe-mode on_demand
```

后续随时可调整 `workflow.profile`（`standard | agile`）或 `workflow.keyframe_mode`（`all | on_demand | skip`），切换只改校验与展示，绝不删除已有提示词或媒体。

## Step 0 资料归档、跨端参考收编与即梦本地绑定

```powershell
ai-video-workflow research ingest --project <project-path> --source <url-or-file> --platform auto --with-comments --comment-limit 10
ai-video-workflow research inbox --project <project-path>
ai-video-workflow ref ingest <local-file-or-dir> --project <project-path> --platform <name> --note "<note>"
ai-video-workflow ref list --project <project-path>
ai-video-workflow dreamina status --project <project-path>
```

- `research ingest` 生成可追溯的 `SRC-xxxx` 来源卡；CLI 绝不把 cookie、token、浏览器 profile 或完整原始评论包写入项目事实源。
- `ref ingest` / `ref list` 统一跨端收编图片/视频（`assets/library/references/`）与参考文档（开启 Step 0 归入 `00_前期研究/_资料库/SRC-xxxx/`，未开启归入 `assets/library/docs/DOC-xxxx/`）并同步登记到 `.avw/references.json`。
- `dreamina status|bind|unbind|lookup-upload|record-upload` 纯本地离线读写 `.avw/dreamina-bindings.json`（零额度、零凭据）。

## 外部 AI 改稿后的标准收尾（拼装、校验与推审）

外部智能体修改 Step 文件（含 `02_世界设定/` 单实体目录与 `03_分镜与镜头/`）后，依次运行：

```powershell
ai-video-workflow content assemble --project <project-path>
ai-video-workflow verify --project <project-path> --ide <ide>
ai-video-workflow review push --project <project-path> --title "<标题>" --summary "<摘要>"
```

> 若导演在桌面端 `#/review` 发起「提修改」，外部智能体应先通过 `ai-video-workflow review annotations --project <project-path>`、MCP `list_open_annotations` 或 `文档/智能体工作区/待返修批注.md` 读取工单，修订后带 `--resolves <ANN-xxx>` 重推；尚无 `.avw/review-baseline/` 的老项目须在**改稿前**先运行 `ai-video-workflow review baseline-init --project <project-path>`。

## 导出 Obsidian Vault 投影（可选只读审阅层）

构建后可把官方示例导出到推荐的项目内 Obsidian 观看层：

```powershell
pnpm build
pnpm example:obsidian:in-project
```

实际项目中，AI 智能体工作目录保持在项目根目录，Obsidian 只打开 `<project-path>/_views/obsidian/` 作为 vault（不要把项目根目录本身作为 vault）：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs export-obsidian --project <project-path> --in-project-view
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify-obsidian --project <project-path> --in-project-view
```

外部 vault 模式仍可通过 `--out <path>` / `--vault <path>` 使用。默认导出为安全增量模式：读取 `投影清单.json`，仅更新未被用户改动的生成文件，完整保留 `04_个人笔记/` 手写笔记。

常用选项（在工具仓库根目录运行）：

```powershell
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --dry-run
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --force
node apps/cli/bin/ai-video-workflow.mjs export-obsidian --project examples/官方示例-云上早市 --in-project-view --include-obsidian-ui
```

`--dry-run` 只预览不写盘；`--force` 重建输出 vault 且拒绝删除含 `.git` 的目录；`--include-obsidian-ui` 附加可选书签与工作区建议，不覆盖已有用户配置。详见 [Obsidian Vault 投影](../contributors/obsidian-vault-projection.md)。

## 清理与重建项目内观看层

如果 `_views/obsidian/` 残留旧投影文件，优先使用受清单保护的维护命令：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path>
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path>
```

支持按范围局部清理或重建（`--kind workflow-notes|shot-pages|canvas|base|dashboard|obsidian-ui`、`--step 0..7`、`--shot shot-002`、`--dir <vault-relative-path>`、`--property 字段=值` 与 `--skip-sync`）：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --step 4 --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path> --shot shot-002
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --kind canvas --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs clean-view --project <project-path> --dir "01_阶段审核/04_关键帧生成" --dry-run
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs rebuild-view --project <project-path> --property 源文件类型=图片提示词
```

日常维护优先运行带筛选条件的 `rebuild-view`，保证观看层始终完整可校验。

## 本地桌面测试与合规自检

```powershell
pnpm desktop:test
pnpm audit:public-release:strict
```
