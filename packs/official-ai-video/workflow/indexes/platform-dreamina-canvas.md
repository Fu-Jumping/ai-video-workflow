# 即梦画布（dreamina-canvas）参考文档（公开命令行事实与工作流映射）

> 本文件是即梦画布（`dreamina-canvas`）公开命令行事实与本项目工作流映射的唯一固化位置。规则正文与技能只引用本文件的相对路径，不把平台私有参数写死为项目事实源。
> 本文档属于 `workflow/indexes/`，`sync` 会将该目录同步进全部 IDE 镜像。
> 说明：本文档仅记录通过 `dreamina-canvas version --format json` 与 `dreamina-canvas schema --format json` 核实到的公开用法（核实基线：`v1.5.4` public cn）及与本项目工作流的协同规矩；实际可用模型、分辨率、画幅、生成数量与时长上限必须以 `dreamina-canvas model ls --type image|video --format json` 实时返回结果为准。

## 第 1 部分 公开命令行事实与能力矩阵

### 1.1 只读探查与画布管理命令

- 版本与命令契约查询：
  - `dreamina-canvas version --format json`：返回已安装的 CLI 版本、构建信息与服务端地址配置。
  - `dreamina-canvas schema [command-path...] --format json`：返回对应子命令的参数、输入约束、返回字段、是否需要确认（`confirmation`）与退出码契约（只读，不产生写操作或扣分）。
- 模型与规格实时查询：
  - `dreamina-canvas model ls --type image --format json` / `dreamina-canvas model ls --type video --format json`：按类型列出当前可用模型、别名、生成模式、支持画幅/分辨率/时长、`--count` 上下限及参考素材约束；传 `--refresh` 可强制从服务端刷新目录。
  - `dreamina-canvas model <name> --type image|video --format json`：查询单个模型的完整规格（支持 `--kind generation` 或 `--kind post_edit`）。
- 空间与画布管理：
  - `dreamina-canvas space current --format json` / `dreamina-canvas space use ...`：查询或切换当前个人/团队空间。
  - `dreamina-canvas canvas ls --format json`：列举可访问画布摘要（`projectId` / `name` / `createdAt` / `updatedAt` / `webUrl`）。
  - `dreamina-canvas canvas create <name> [--use] --format json` / `dreamina-canvas canvas use <project-id> --format json` / `dreamina-canvas canvas current --format json`：创建、切换并核验当前工作画布。
  - 若需在桌面端与非桌面端之间延续同一画布及已有素材节点，由项目级画布绑定文件 `.cranefilm/dreamina-bindings.json` 承接画布 UUID 与参考图上传指纹映射；外部智能体可通过纯本地零额度命令 `cranefilm dreamina status|bind|unbind|lookup-upload|record-upload --project <项目路径>` 或只读 MCP 工具 `get_dreamina_status`（对应静态资源 `dreamina/status`）读写与查验该绑定，严禁将任何登录态、凭据或节点 ID 写回创作事实源 Markdown。
- 常用全局参数：
  - `--format json|table`（智能体调用统一使用 `json`）
  - `--non-interactive`（禁用交互提示，适合脚本与无头代理）
  - `--profile <name>`（默认 `default`，用于本地登录态隔离）
  - `--region cn`（默认 `cn`）
  - `--yes`（允许由参数确认的操作）

### 1.2 核心图片能力（`node create image` / `node edit image`）

- 支持生成模式（`--mode`）：
  - `t2i`（文生图）：无参考图片时使用。
  - `i2i`（图生图）：携带参考图片或上游节点时使用（提供生成参数时必须显式传入 `--mode`）。
- 典型能力与语言口径：
  - 支持如 `Seedream 5.5`、`Seedream 5.0 Lite` 等 2K 多比例生图模型（具体模型标识、可用比例/分辨率、`--quality` 与 `--count` 范围以 `dreamina-canvas model ls --type image --format json` 实时返回为准）。
  - **提示词语言**：使用中文自然语言正文，**不使用任何 Midjourney 参数**（如 `--v 8.2`、`--ar`、`--style raw`、`--stylize`、`--oref`、`--cref`、`::` 等）。
- 关键命令行参数：
  - `--project-id <UUID>`（省略时使用当前画布）
  - `--title <标题>`、`--mode t2i|i2i`、`--model <模型标识>`、`--prompt <完整中文提示词>`
  - `--ratio <比例>`（继承 `project.config.yaml` 的 `aspect_ratio`，如 `16:9`、`21:9`）、`--resolution <清晰度>`、`--quality <精细度>`、`--background <背景设置>`、`--count <数量>`
  - `--ref <type:value>`（可重复传入，按顺序绑定参考图或画布节点）
  - `--dry-run`：仅做本地参数校验并输出计划，不连接服务端、不写画布草稿、不报价或扣分。

### 1.3 核心视频能力（`node create video` / `node edit video`）

- 支持生成模式（`--mode`）：
  - `t2v`（文生视频）：纯文本生视频。
  - `first_last_frame`（首尾帧）：按顺序传 1 个首帧 `--ref`，或按顺序传首帧、尾帧 2 个 `--ref`。
  - `m2v`（多模态全能参考）：携多张角色、场景、道具、衔接帧或关键帧参考生成连续镜头视频。
- 典型能力与语言口径：
  - 支持如 `Seedance 2.5`、`Seedance 1.0 Fast` 等支持长时长或多模态全能参考的视频模型（具体模型标识、可选 `--duration` 时长集合、分辨率、`--count` 上限及参考数量约束以 `dreamina-canvas model ls --type video --format json` 实时返回为准）。
  - 兼容本项目 Step 5 四段式正文与「无配乐、无字幕」硬约束；画幅、时长、分辨率等执行参数通过 `--ratio`、`--duration`、`--resolution` 传递，**不写入可复制提示词正文**。
- 关键命令行参数：
  - `--project-id <UUID>`、`--title <标题>`、`--mode t2v|first_last_frame|m2v`、`--model <模型标识>`、`--prompt <完整视频提示词>`
  - `--ratio <比例>`、`--resolution <分辨率>`、`--duration <秒>`、`--count <数量>`、`--ref <type:value>`（可重复）
  - `--dry-run`：仅做本地参数校验与计划输出，零网络与零扣分副作用。

## 第 2 部分 认证与安全规矩

### 2.1 官方浏览器设备授权流程

- 登录检查：执行生成或查画布前，先用只读命令核验状态：
  - `dreamina-canvas auth status --format json`（查看本地登录状态与到期时间）
  - `dreamina-canvas auth account --format json`（查看当前服务端账号、可用积分与会员等级）
- 启动与完成授权（非桌面模式标准路径）：
  1. 未登录或登录失效时，执行 `dreamina-canvas auth login --format json` 启动设备授权（支持 `--force` 清除当前 profile 重新授权、`--no-browser` 不自动拉起浏览器），向用户展示授权链接/设备码并由用户在官方浏览器完成登录；
  2. 执行 `dreamina-canvas auth wait --device-code <deviceCode> --timeout 10m --format json` 等待设备授权完成；
  3. 刷新凭据用 `dreamina-canvas auth refresh --format json`，清除本地登录态用 `dreamina-canvas auth logout --format json`。
- `auth desktop` 仅面向桌面宿主私有标准输入协议，**非桌面形态一律使用 `auth login` + `auth wait`**。

### 2.2 凭据隔离与项目安全边界

- 所有登录凭据只由 `dreamina-canvas` 保存在本机对应 `--profile` 隔离存储中。
- **严禁**把明文密钥、登录凭据、账号信息、手机号码、Cookie、完整授权回执或本地绝对路径写入项目内的 `project.config.yaml`、步骤 Markdown、`素材记录/` 或提示词正文（仓库与项目 `verify` 会对文本文件中的敏感认证字样及绝对路径直接报错）。

## 第 3 部分 报价与扣费硬闸门

> 硬红线：任何图片/视频生成操作都可能消耗积分。在收到只读报价并获得用户明确同意之前，**严禁**跳过确认、**严禁**擅自设置过高上限并直接扣费运行。

### 3.1 推荐流程：分步只读报价 → 用户确认 → 批准凭证 → 触发运行

1. **只保存草稿节点（零扣费）**：调用 `dreamina-canvas node create image|video`（或 `node edit`）且**不传 `--run`**（可先带 `--dry-run` 验证参数），拿到稳定的 `nodeId`（如 `node_xxx`）。
2. **只读积分预估**：调用 `dreamina-canvas node quote --project-id <projectId> --node-id <nodeId> --format json`，读取返回的预计最大消耗积分（`totalMaxCredits`）与确认要求（`confirmable` / `confirmationRequired`）。
3. **向用户展示并请求明确同意**：向用户清楚汇报「目标对象（如角色三视图 / 镜头-NNN 关键帧-NN / 镜头-NNN 视频）、画布与模型、模式与画幅/分辨率/时长、生成数量、参考素材顺序、预计消耗积分与建议积分上限」，等待用户明确同意。
4. **取得短期确认凭证并运行**：用户同意后，先调用 `dreamina-canvas node confirm --project-id <projectId> --node-id <nodeId> --credit-ceiling <用户同意的上限> --format json` 获取短期批准凭证，再调用 `dreamina-canvas node run --project-id <projectId> --node-id <nodeId> --credit-token <批准凭证> --format json` 提交任务，并记录返回的 `submitId`。

### 3.2 一体化 `--run` 拦截流程（退出码 `10` 硬停）

- 在 `node create|edit image|video` 中直接携带 `--run` 时，命令会按「保存 → 报价 → 批准 → 运行」顺序执行。
- 若未提前传入已批准凭证、或服务端最新报价超过 `--credit-ceiling`，命令会在真实运行扣费前停下并返回退出码 **`10`**，同时在输出中给出本次报价。
- 此时必须停止并把报价汇报给用户；只有在用户明确确认积分与上限后，才能复用同一 `--submit-id` 携带用户批准的 `--credit-ceiling` 或 `--credit-token` 继续运行。

### 3.3 公开退出码处置表

| 退出码 | 语义（以 `schema` 声明为准） | 规定动作 |
| --- | --- | --- |
| `0` | 执行成功 | 按返回结果进入等待终态或下载入库 |
| `1` | 通用或运行时错误 | 读取错误信息与 `diagnostics`，先查状态再决定是否修复重跑 |
| `2` | 命令行参数或格式错误 | 对照 `dreamina-canvas schema <子命令> --format json` 修正参数后重跑 |
| `10` | 需要确认或超出积分上限（停在扣费前） | 展示报价与上限，等待用户明确同意后再批准运行 |
| `11` | 认证失效或权限不足 | 引导执行 `auth login` + `auth wait` 或核对 `space` / `canvas` 权限 |
| `13` | 模型能力或策略限制 | 用 `model ls` / `model <name>` 核对参数组合与参考上限并调整 |
| `20` | 可恢复状态或等待超时 | 使用 `operation status <submitId>` / `operation wait <submitId>` 只读查询，**绝不直接重发扣费** |

## 第 4 部分 参考素材与提示词映射规则

### 4.1 事实源语义引用与执行期画布引用严格分离

- 本项目 Step 2、Step 3（`03_分镜与镜头/`）、Step 4（`04_关键帧生成/`）、Step 5（`05_视频生成/`）事实源中，参考素材一律使用语义标记：`@角色名三视图`、`@角色名_装束三视图`、`@场景名场景图`、`@场景名_机位场景图`、`@道具名道具图`、`@道具名_状态道具图`、`@风格名风格图`、`@名称衔接帧` 以及关键帧相对路径。
- **严禁**把 `{{node:<id>}}`、`{{res:<id>}}`、`{{Mixed N}}` 或画布 `nodeId` / `resourceId` 写回项目 Markdown 事实源或 `## 可复制提示词`。

### 4.2 Step 2 / Step 4 素材上传与画布节点绑定

1. **查本地已审选用版本**：优先从项目 `素材记录/` 核对当前选用且「已审可用」的本地文件（Step 2 参考图直接放在 `02_世界设定/<类别>/<主对象名>/`，Step 4 关键帧直接放在 `04_关键帧生成/<场目录>/<镜头组目录>/<镜头目录>/`，Step 5 衔接帧放在 `05_视频生成/_衔接帧/`）。
2. **上传登记为画布资源**：执行 `dreamina-canvas resource upload --project-id <projectId> --file <本地相对或工作路径> --type image --import-kind local_upload --name "<语义名称>" --format json`（建议先 `--dry-run` 校验；跨进程重试时复用同一 `--resource-id <UUID>` 保证幂等），获得 `resourceId`。
3. **挂为画布图片节点（优先建立节点上游）**：执行 `dreamina-canvas node create image --project-id <projectId> --title "<语义名称>" --resource-id <resourceId> --import-kind local_upload --format json`，获得稳定 `nodeId`（格式为 `node_` 前缀，如 `node_xxx`）。上传前可先调用 `cranefilm dreamina lookup-upload --project <项目路径> --file <相对路径>` 查询 `.cranefilm/dreamina-bindings.json`（或通过只读 MCP `get_dreamina_status` 检查）是否已有同指纹节点的 `nodeId`；若已存在则直接复用，新上传完成后调用 `cranefilm dreamina record-upload` 登记以供桌面端与后续镜头跨端复用，不重复上传。

### 4.3 下游 `--ref` 与提示词正文 `{{node:<id>}}` 映射

- 根据公开 `node create image|video` 的 `schema` 契约：
  - **画布已有来源节点时，优先使用 `node:<nodeId>` 与 `{{node:<nodeId>}}`**，以保留画布上的上游连线、确保跨镜头形象与场景一致性。
  - 仅在引用资产库无来源节点的素材或用户明确要求冻结素材时，才使用 `res:<resourceId>` 与 `{{res:<resourceId>}}`。
- 在组装执行命令时：
  1. 按 Step 5 `## 画布执行卡`（或 Step 4 `## 参考资产`）的 1-based 上传顺序，依次重复传入 `--ref node:<nodeId>`；
  2. 在传给 `dreamina-canvas` 的临时执行 `--prompt` 文本中，将对应的 `@角色名三视图` / `@场景名场景图` / `@道具名道具图` / `@名称衔接帧` / 关键帧引用替换为 `{{node:<nodeId>}}`（若正文需要字面 `{{`，按契约写为 `\{{`）；
  3. Step 5 使用 `first_last_frame` 模式时，按顺序传入首帧 `--ref` 或首帧、尾帧 2 个 `--ref`；使用 `m2v` 全能参考模式时，传入角色/场景/道具/衔接帧/关键帧全部所需 `--ref` 并控制总槽位数不超过模型上限（以 `model ls --type video` 为准）。

## 第 5 部分 产物落地、失败三态与入库规则

### 5.1 等待终态与失败三态处理

- 任务提交取得 `submitId` 后，使用只读轮询等待终态：
  - `dreamina-canvas operation wait <submitId> --project-id <projectId> --timeout 10m --interval 5s --format json`
  - 若在 `node create|edit` 或 `node run` 阶段直接加 `--wait`（可选 `--emit-accepted` 先行输出受理回执），等待超时（退出码 `20`）后仍用 `operation status <submitId>` 或 `operation wait <submitId>` 恢复查询。
- 严格遵守本项目失败三态处理（`workflow-spec.md` §9.1）：
  1. **远端状态未知 / 超时**：先用 `operation status <submitId>` 与 `resource get <resourceId>` 只读查询真实状态，**绝不直接重发扣费**；
  2. **远端明确失败**（`failed` / `canceled`）：核对错误信息调整提示词或参数，再重新走报价与用户确认流程；
  3. **生成成功但本地保存失败**：任务已成功产出的 `resourceId` 可通过 `resource get <resourceId>` 核实后直接补下载，**绝不重新生成扣费**。

### 5.2 下载与 `cranefilm media ingest` 标准入库

- **禁止直接把下载文件堆进 `outputs/`**：`outputs/` 仅保留 Step 6 成片导出与粗剪素材包。
- 正确落地步骤：
  1. **下载到临时目录**：执行 `dreamina-canvas resource download <resourceId> --project-id <projectId> --output <临时目录或临时文件路径> --format json`，确认返回的 `path`、`size`、`sha256` 完整有效。
  2. **使用本项目 CLI 收编入库**（建议先加 `--dry-run` 预览归档路径，再正式执行；支持附带 `--platform`、`--model`、`--prompt`、`--note`、`--source-url` 来源留痕参数）：
     - Step 2 角色/场景/道具/风格/衔接帧参考图：
       - `cranefilm media ingest --project <项目路径> --target @角色名三视图 --file <临时文件> --platform dreamina --model <模型标识>`
       - （多装束写 `@角色名_装束三视图`，场景写 `@场景名场景图`，道具写 `@道具名道具图`，风格写 `@风格名风格图`，衔接帧写 `@名称衔接帧`；需直收项目通用参考库时可传 `--target reference`；批量参考图目录可用 `cranefilm media import-batch <临时目录> --project <项目路径> --category auto|character|scene|prop|style|transition --skip-duplicates` 按 SHA-256 自动跳过重复文件）
     - Step 4 关键帧：
       - `cranefilm media ingest --project <项目路径> --target 镜头-001/关键帧-01 --file <临时文件> --platform dreamina --model <模型标识>`
     - Step 5 镜头视频：
       - `cranefilm media ingest --project <项目路径> --target 镜头-001 --file <临时文件> --platform dreamina --model <模型标识>`
       - 若远端大体积视频暂不下载本地而只登记生成进度与积分消耗，可用 `cranefilm media mark-generated --project <项目路径> --shot 镜头-001 --status generated --credits <消耗积分>` 轻量回写记录。
  3. **刷新发片总单预览**：运行 `cranefilm content assemble --project <项目路径>`，自动刷新 `04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 中的「媒体预览」只读区块。
  4. **人审选片与废片瘦身**：`media ingest` 收编后的记录四态固定为「平台已完成 / 已下载 / 审核状态：未审 / 选用：否」，由用户审阅后在 `素材记录/`（或 Obsidian 审阅队列）决定可用性与选用；已审不可用且未选用的本地大文件通过 `cranefilm media prune --project <项目路径> --dry-run` 预览后再清理。
