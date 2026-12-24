# AGENTS

Use the `official-ai-video` pack as the default workflow pack.

- Keep Step 3 and Step 4 frame-aligned.
- Keep Step 4 file contracts intact.
- Default to enhanced flow unless a project explicitly disables it.
- Use relative links only.
- Commit messages (both subject and body) MUST be written in **English only**, following Conventional Commits (e.g. `feat(cli): ...`, `fix(desktop): ...`), preserving code identifiers, paths, and `Q/H/D/F` IDs (D68, effective 2026-12-24; historical commits are not rewritten).

## 项目上下文工程（Context Engineering）

所有 Agent 的项目地图、任务路由与验证门禁位于 `docs/context-engineering/`。首次进入本仓库先读其 README（3 分钟上手路径）：

1. `docs/context-engineering/00-project-context.md` —— 仓库身份、修改边界、必须确认的操作。
2. `docs/context-engineering/05-task-routing.md` —— 任务类型 → 应读文档 → 可改文件 → 必须验证。
3. `docs/context-engineering/06-verification-gates.md` —— 改完之后如何验证。

规则冲突时以 `packs/official-ai-video/workflow/workflow-spec.md` 为最高解释顺序；上下文工程文档只是地图，不是第二份规范。

## 必须停止并请求用户确认的场景

- 任何消耗生成额度的操作（图片/视频生成、LibTV 真实执行）。
- 破坏性操作（`--force` 删除、重置、覆盖用户文件）。
- 修改已完成的步骤内容（先做影响分析并回报）。
- Step 1 创作决策未确认：进入 Step 1 先完成决策访谈（`01_概念策划/00_决策记录.md`），P0 决策未确认或未获用户委托前不写故事内核与剧本正文。
- 登记偏离（deviations.yaml）或放宽默认契约。
- commit / push。
- 发现规则与实际代码或文档不一致：登记到 `docs/context-engineering/07-decisions-and-open-questions.md` 并报告，不擅自修改业务行为。

## 对话引导（新手保障）

- 用户首次接触或咨询型输入时：先用两三句介绍工作位置模型（本仓库是工具仓库，只用于维护工作流产品本身；创作项目由 CLI 在别处生成，创作工作全部在项目目录内进行），再给出下一步选项。
- 每个实质性回复末尾以块引用附两行状态脚注：`> **【当前】** <位置与状态>` 与 `> **【下一步】** <具体动作>`，每行只说一件事。
- 引导只指向真实存在的命令、文件与门禁，不复述门禁正文；完整口径见 `docs/context-engineering/09-conversation-guidance.md`。

### 决策请求表达要求

- 需要用户拍板时，只用简体中文直白说明：需要决定什么、可选方案、每个方案的直接影响和推荐选项。
- 一次只提出一个核心决策；不得先倾倒实现细节、内部术语、代码编号或文件路径。
- 用户不需要拍板时直接执行；只有确实会改变产品规则、数据安全边界或工作范围时才请求决策。

## 阶段工作树规则（多阶段并行开发）

- **先建工作树，再写提示词**：任何交给阶段执行对话的任务书，必须在对应工作树已创建、且起点提交已现场核验之后才允许交付；不得先交付提示词、再让执行方自行建树。
- 建树前先只读核对四项：`git worktree list --porcelain`、`git for-each-ref refs/heads`、目标路径是否已存在、目标分支是否已存在。任一冲突即停下报告，不复用、不覆盖、不改名绕过。
- 建树后立刻记录并写入任务书：工作树绝对路径、阶段分支名、base HEAD（必须等于主分支现场 HEAD）。
- 一阶段一工作树；主工作区只作集成目标，不在主工作区直接实现阶段任务。
- 桌面阶段在分层测试全绿、领地无越界、既有零外呼断言保持通过后，由执行主对话自动合并回指定目标分支并按下条清理；仅异常上报，不再逐批等待用户审核合并。不推送远端；新文件合同及合同修订仍须逐条取得用户同意后登记。
- 阶段合并完成后删除该阶段工作树与阶段分支（`git worktree remove` + `git branch -d`），保持目录清爽；删除前确认工作区已干净、结果已合入目标分支。

### 桌面线补充：工作树与提示词流程（2026-10-26 规定）

- 桌面线（桌面智能体路线）全部构建工作树统一建于仓库外同级独立工作树根目录（按本机环境配置，`<worktree-root>`）；一阶段（或一轮构建）一棵树，阶段合并后按上节规则删树删分支。
- 在「先建工作树，再写提示词」之上再加一道闸：**本轮内容的所有待拍板项在主对话拍完（无任何待拍板项），才允许写提示词**。
- 提示词必须写明三条红线：**不得擅自合并进主分支**（仅执行主对话在分层测试全绿、领地无越界、零外呼断言保持后按本轮任务书自动合并）；不推送远端；不消耗生成额度（真实模型调用需用户单独授权）。
- 工作树对话工作结束且确认无任何待拍板项后，回复「发回主对话的报告」，固定回答五件事：做了什么 / 改了哪些文件 / 跑了哪些检查及结果 / 已知问题与限制 / 下一步建议。主对话审核；仍有要改的再生成新一轮提示词，循环直到该阶段验收通过。
- 可并行的内容同时创建多棵工作树并行做，各树各分支；合并顺序由主对话排，先到先审不抢道。
- 桌面线的阶段任务与验收口径见本地忽略目录中的桌面执行计划（`desktop-execution-plan-v1.md`，git 忽略区，不随库传播）。
- **子代理执行模式（2026-10-28 拍板；2026-10-29 自动合并政策修订）**：主对话可直接派子代理进入工作树绝对路径执行任务书，**workflow 编排的子代理与普通子代理同一套规则、不做区分**。要点：任务书必含三条红线；子代理只在所属阶段分支提交，不合并、不推送；执行主对话独立检查并满足自动合并门禁后统一合并，异常上报；需要独立复核时由主对话另派**不带执行上下文**的独立子代理；用户搬运提示词的模式保留为可选。

## Testing

### Trigger

When the user says they want to test, retest, or run end-to-end verification, follow the machine-global skill `avw-isolated-e2e-testing`. Do not improvise a separate test method.

### Required process

1. Load and read `avw-isolated-e2e-testing`.
2. Act as the main/orchestrator conversation.
3. Prepare an isolated test context:
   - A fresh test directory under the machine's isolated test root `<local-test-root>` outside the repository (machine-agnostic rule registered in `docs/context-engineering/07-decisions-and-open-questions.md` D12).
   - An initial idea file.
   - A repository link or a local bare-mirror link that simulates the published remote.
   - A test config file if a real external resource (for example a LibTV test canvas) is needed.
4. Start a `general-purpose` subagent with a self-contained task book.
5. The subagent task book may contain only:
   - repository link
   - test directory
   - initial idea path
   - scenario list
   - report requirements
6. The subagent must not receive:
   - the local working tree as its project source
   - reference project materials
   - historical test reports
   - existing production outputs
7. After the subagent returns, the main conversation performs comparison, review, issue classification, and final report.
8. Do not generate or consume credits unless the user explicitly allows it.

### Prompt formatting rules

- A main-conversation test prompt should be delivered as **one single text code block**.
- Do not nest triple backticks inside that block.
- Use indentation or plain text for commands and paths inside the block.
- Separate the main prompt from the subagent task book clearly, but keep both inside the same single code block when delivering the main prompt.
- The subagent task book should be self-contained and must not include reference project information.
