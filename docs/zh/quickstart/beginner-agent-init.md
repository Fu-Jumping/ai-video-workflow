# 新手：让智能体代跑 CLI

如果你只是想开始第一个 AI 视频创作项目，不要直接在 `ai-video-workflow` 工具仓库里写剧本。使用工具仓库（或直接使用零命令行门槛的 [AVW Desktop 桌面工作台](../desktop/index.md)）生成单独的创作项目目录；真正写 Step 0 到 Step 7 的地方，是生成后的创作项目。已有完整剧本时，可以选择跳过 Step 0。

## 直接复制给智能体的第一句话

把下面这段话复制给 Cursor、Claude Code、Codex、Trae、Antigravity 或其他能运行本地命令的智能体：

```text
我想用当前 ai-video-workflow 工具创建一个新的 AI 视频创作项目。
请先检查这个工具仓库是否已经安装依赖并构建 CLI；如果没有，请帮我完成。
然后询问我项目名称、项目保存位置、使用哪个智能体工具、默认生图模型与默认生视频模型（初始化提问沿用「图片/视频生成平台」的历史叫法；模型决定生成效果，渠道只负责连接），以及我是要从前期研究开始，还是已有完整剧本要从策划开始。
请你根据我的回答运行初始化命令，创建项目后告诉我应该打开哪个目录；默认带我从 Step 0 前期研究开始，如果我明确已有完整剧本，则加 --start-from script 并带我从 Step 1 策划开始。
进入创作前，请先和我完成决策访谈：逐组提问、把答复记入 01_概念策划/00_决策记录.md，P0 决策确认后再动笔写故事内核。
我没有编程经验，请不要让我自己拼复杂命令；每一步只告诉我需要确认或填写什么。
```

智能体应调用 CLI，而不是手工复制模板。CLI 是权威初始化入口，会稳定创建 `AGENTS.md`、`文档/智能体工作区/`、`.agents/skills/`、Step 目录、模板、配置、`.avw/review-baseline/` 和 IDE runtime 文件。

## 初始化完成后牢记三件事

初始化完成后，请打开**生成出来的创作项目目录**，不要继续在工具仓库里写创作内容。默认第一步从 `00_前期研究/00_研究总览.md` 开始；已有完整剧本的项目从 `01_概念策划/故事内核.md` 开始。无论哪种起点，进入 Step 1 都先让智能体做决策访谈：把答复逐组记进 `01_概念策划/00_决策记录.md`，核心创作决策确认后才动笔；没问就先写属于违反工作流合同，校验会出软警告。

初始化交接有三件事要记牢：

1. **新会话、新目录**：在生成的创作项目目录里打开你的智能体（Cursor、Claude Code、Codex、Trae 等）开始新对话；规则由项目内的 `AGENTS.md`、`.agents/skills/` 和运行镜像接管，不再读工具仓库的 `AGENTS.md`。
2. **规则自足**：创作所需的全部规则、模板、技能和质检标准都已镜像在项目内，创作过程中不需要回到工具仓库。
3. **命令外挂**：`verify`、`sync`、`doctor`、`content assemble` 与 `review push` 等 CLI 命令来自工具仓库。构建后执行 `npm install -g apps/cli`，即可在任意位置用 `ai-video-workflow <命令> --project <项目路径>` 运行（或直接在 [AVW Desktop](../desktop/index.md) 打开项目，通过随包免安装 MCP 接入外部 AI）。

如果使用 Obsidian，只把 `<project-path>/_views/obsidian/` 作为 vault 打开，不要把项目根目录本身当成 Obsidian vault。高级用户仍可用 `--out <path>` 把生成 vault 放到项目外部。

## 手动 CLI 参考

手动 CLI 仍保留给熟练用户和脚本化场景。执行前先用 `cd` 切到你想存放创作项目的父目录（位于工具仓库之外，例如 `mkdir -p ../my-film-projects && cd ../my-film-projects`），再通过 `<repo-path>`（同级目录时 `<repo-path>` 即为 `../ai-video-workflow`）调用 CLI：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-ai-video-project --ide codex --image openai --video runway
```

> `init` 会在**当前工作目录**下新建项目子目录。执行前务必先用 `cd` 切到你想放项目的父目录，避免把作品嵌套建在工具仓库里面。

已有完整剧本时：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs init --name my-script-project --ide codex --image openai --video runway --start-from script
```

创建后运行校验（可使用全局安装的 `ai-video-workflow` 或通过 `<repo-path>` 调用）：

```powershell
node <repo-path>/apps/cli/bin/ai-video-workflow.mjs verify --project <project-path> --ide <ide>
```
