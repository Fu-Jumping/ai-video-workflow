# LibTV 素材 Adapter

`cranefilm libtv ...` 是 LibTV 素材执行适配层，只承担素材上传、引用、图片/视频生成与回传。

## 边界

- 事实源：Step 0-7 Markdown + `project.config.yaml`
- LibTV 负责：锚点上传、节点/引用边、图片/视频生成、结果下载
- 不负责：剧情、分镜设计、`script storyboard`
- 不自动改写 Step 源文件

## 命令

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

## 素材链路

```text
Step2 锚点图 -> Step4 关键帧图 -> Step5 视频
    上传            生成/回传          生成/回传
```

本地目录：

```text
02_世界设定/<角色|场景|道具|风格>/<主对象名>/<对象编号>_<中文短标题>[_<用途>]_v<NNN>_c<NN>.png
04_关键帧生成/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/<对象编号>_<中文短标题>_关键帧-NN_v<NNN>_c<NN>.png
05_视频生成/场-XXX_<场名>/镜头组-XXX_<组名>/镜头-NNN_<镜头短标题>/<对象编号>_<中文短标题>_v<NNN>_c<NN>.mp4
.libtv/project.json
.libtv/state.json
```

示例：`镜头-001_清晨前的邀请_关键帧-01_v001_c01.png`、`镜头-001_清晨前的邀请_v001_c01.mp4`。`outputs/` 只放 Step 6 成片导出与粗剪素材包，不放过程媒体。每次下载（成功保存 / 拿不到 URL / 本地保存失败）都写 `素材记录/` 与 `素材记录/生成批次/`，审核与选用由人填写。

手动下载的外部素材用 `media ingest --project <项目> --target <目标> --file <文件>` 收编：按当前短标题与递增轮次／候选号归档，来源记为「导入」，平台状态「平台已完成」、下载状态「已下载」，审核仍「未审」、选用仍「否」。废弃大文件用 `media prune --project <项目> --dry-run` 先看预览，再显式确认执行；只删「已审不可用」且未选用的文件，删后下载状态写「已清理（未本地保留）」，元数据与远端地址保留。镜头组短标题改名后，旧文件不搬动：候选记录冻结目录 + 组编号前缀回退保证仍能定位。

## 模型映射

可在 `project.config.yaml` 中配置：

```yaml
libtv:
  image_model: lib-image-2.6-s
  video_model: star-video2.5
```

未配置时使用内置默认映射：

- `midjourney -> mj-v8.2`
- `gpt-image-2 -> lib-image-2.6-s`
- `openai -> lib-image-2.6-s`
- `seedance -> star-video2.5`

> **模型区分说明（`lib-image-2.6-s` 与 `lib-image-2`）：**
> - **首版默认生图（`libtv apply`）**：当 `platforms.image.default` 为 `gpt-image-2`/`openai` 且未显式配置 `libtv.image_model` 时，默认调用 `lib-image-2.6-s`（`DEFAULT_LIBTV_IMAGE_MODEL`）。
> - **Step 4 发片总单合同标识与 `libtv refine` 精修模型**：Step 4 `## 平台执行参数` 固定写入 `平台：gpt-image-2` 与 `LibTV 模型：lib-image-2` 以通过 `verify` 合同校验（写 `lib-image-2.6-s` 亦可通过子串匹配），而 `libtv refine` 精修链路始终显式调用 `lib-image-2` 独立模型条目。

## 审阅与两阶段精修

关键帧/锚点首版生成后进入人工审阅闭环：

1. `libtv review <id> --decision direct|refine|regenerate [--feedback <text>]`：记录人工审阅决策（直接可用 / 需要精修 / 需要重生成）。`id` 形如 `group-001/shot-001/keyframe-01` 或 `@角色名三视图`。
2. `libtv refine <id> --instruction <中文修改指令> [--base first|current]`：基于人工反馈用 GPT Image 2（LibTV 模型 `lib-image-2`）创建精修节点。精修提示词由 CLI 按"只修改指定问题点、其余画面保持不变"模板动态生成；`--base first` 回到首版、`--base current` 基于当前轮。**精修会触发真实生成，CLI 强制显式 `--allow-generation`，不传即拒绝执行。**
3. `libtv approve <id>`：人工通过。若存在精修轮，`finalNodeId` 指向最近精修节点、关键帧状态置 `final_approved`，精修版进入主链供 Step 5 视频生成引用；无精修轮则指回首版（状态 `approved`）。

状态查看：`libtv status` 输出每个关键帧/锚点的 `review`（审阅决策）、`final`（主链节点）、`rounds`（精修轮数）；MCP `mcp-context` 同步暴露精修轮数，Obsidian 仪表盘展示精修轮数与最近精修节点。相关影响排查可用 `impact --image <节点> --project <path>` 从图片节点反查受影响 Step 4/5 文件。

## 边序与占位符

- 视频节点的 `imageListOrder` / `mixedListOrder` 会按 `--left` 传入顺序写入，保持引用顺序。
- 提示词中的 `&#123;&#123;Node "节点名"&#125;&#125;` 会自动按引用顺序替换为 `&#123;&#123;Image n&#125;&#125;`（或 `&#123;&#123;Mixed n&#125;&#125;`）。
- Step 5 `素材上传顺序` 已参与 `libtv verify-order` 校验（通过 `orderTokens` 与节点实际顺序比对）。

## 已实现能力

- 上传：优先使用本地已安装的官方 `libtv` CLI（可通过 `LIBTV_CLI_BINARY` 指定）；未安装时报错提示手动安装，不再自动运行远端安装脚本。
- 手机登录：`libtv login phone` 已实现发送验证码/验证码登录流程。
- 下载：单文件直接下载；多文件/水印参数走官方 CLI，支持 ZIP 与去水印参数。
- 管道：`libtv node <下游> --stdin` 支持显式从 stdin 读取 NDJSON 并作为左侧引用（默认不读取 stdin，避免非交互管道挂起）。
- 顺序合同：`libtv verify-order --write-contract` 可生成合同文件，之后 `verify-order` 会校验 orderHash。
- 模型可用性：`apply` 执行前会校验模型是否存在于当前账号。
- 审阅与精修：`libtv review` 记录 direct/refine/regenerate 决策；`libtv refine` 经 `lib-image-2` 创建精修节点并并入主链（见上文"审阅与两阶段精修"）。
- 离线校验与预演：`libtv verify`（不带 `--remote`）和 `libtv apply --dry-run` 无需加载登录凭据；仅在传 `--remote` 或真实执行时才读取凭据。
- D63 关键帧审核对齐：单个镜头存在计划关键帧时（含 `skip` 模式下单镜补帧）必须审核通过；`keyframe_mode: skip` / `on_demand` 及内容树 `all` 模式下的 0 帧镜头直接放行。
- 防双倍扣费与安全续查：
  - 发单请求前会先将确定性 `requestId`（`pendingRequestId`）写入 `.libtv/state.json`；当发单出现超时、连接中断、HTTP `408`/`502`/`503`/`504` 或未返回 `taskId` 时，统一归类为 `unknown`（`remote-unknown`），绝不误判为可直接重试的 `remote-failed`。
  - 对状态为 `unknown` 的关键帧/视频，普通 `libtv apply --allow-generation` 会优先按已有 `taskId`（或从画布节点 `taskInfo` / `requestId` 找回的 `taskId`）自动续查远端进度而不重新下单；`--retry` 会拒绝重提交 `unknown` 节点并保留原 `taskId`。对 `failed` 节点执行 `--retry` 时，若存在旧 `taskId`，须先确认远端终态失败（`status === 3`）才会清空并重新提交。
  - `libtv status` 在只读前提下会对进行中或 `unknown` 且带有 `taskId` 的节点批量查询远端进度并输出下一步建议（0 扣费、不改写 `.libtv/state.json`）。
- API 地址与重定向防护：`LibTvApiClient` 默认强制公网 `https://`、拒绝内嵌账密/内网与云元数据地址、保留代理基址子路径前缀，并禁止自动跟随全部 3xx 重定向以防自定义鉴权头（`token`、`x-account-id`）外泄；仅限本机联调测试时，可通过设置环境变量 `LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1` 显式放行回环地址（`127.0.0.1`/`localhost`/`[::1]`）。

## 已知限制

- 上传目前仅调用本机已安装的官方 `libtv` CLI（纯 HTTP 直传/预签名上传尚未实现）。
- `account info` 的 `user.id` 与官方 CLI 可能不完全一致。
- `login web` 已支持本机回调与 `--timeout <秒>`（默认 300 秒，超时自动关闭回调服务并退出）。
- `--mock`（mock 后端）状态只存在当前进程内存里：画布注册表等跨进程、跨命令不可见，新开一个进程就会报 `Mock project not found`；mock 只服务仓库自身测试，不能用于离线链路演示，mock 状态持久化尚未实现。
