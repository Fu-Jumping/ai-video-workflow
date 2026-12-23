# 影响面排查手册

修改已经完成的步骤内容时，默认必须补做影响分析，并把检查结果先回报到对话中（见 `packs/official-ai-video/workflow/quality-gates.md` §1 全局门槛）。本手册把「影响面排查」沉淀为可执行流程。

> 现状说明：结构层影响（`@` 资产继承、跨步链接、编号唯一、镜头段连续性）由 `verify` 自动检查；语义层影响（人物取舍、色彩纪律、动作指纹、视线落点、时长值一致性、母题口径）没有机器检查，需要结合下方自动化定位工具与人工逐项核对。

## 自动化排查工具（CLI 与 MCP）

动笔修改已完成步骤前，先通过 CLI 或只读 MCP 工具快速定位候选文件与镜头（严格零写盘）：

- **CLI 关键词追踪**：`ai-video-workflow impact <关键词> --project <project-path>` —— 在项目工作流文件中检索命中并附加同镜头下游链路提示。
- **CLI LibTV 图片节点追踪**：`ai-video-workflow impact --image <node-id> --project <project-path>` —— 从 `.libtv/state.json` 追踪指定 LibTV 图片节点，直接反查受影响的下游 Step 4/5 镜头与文件。
- **MCP 只读工具 `analyze_impact`**：已接入 MCP 的外部 AI 可直接调用 `analyze_impact({ keyword: "<关键词>" })` 或 `analyze_impact({ imageNode: "<node-id>" })`（二者互斥、严格零写盘、输出路径全脱敏），先拿到完整影响清单再提出修改计划。

## 一、继承链

内容沿固定链条向下继承，排查也沿这条链走：

```text
Step 0 前期研究（SRC 来源卡）→ Step 1 故事内核 → Step 2 世界设定（单实体目录）
→ Step 3 分镜与镜头树 → Step 4/5 自动发片总单 → Step 6 执行计划 → Step 7 发布物料
```

- Step 1 的资产清单（角色、场景、结构锚点、色彩纪律、防混淆判据）是下游的「总开关」。
- Step 2 的 6 类稳定 ID（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`）与 `@角色名三视图` / `@场景名场景图` 是 Step 3 → 4 → 5 的继承令牌。
- Step 3 `分镜-NN.md` 中的 `#### 关键帧 NN` 区块驱动自动汇总的 Step 4 发片总单，并继续由 Step 5 消费（叠加尊重 `.avw/shot-overrides.json` 手工锁定）。

## 二、排查步骤

1. **定位改动面**：先运行 `ai-video-workflow impact <关键词> --project <project-path>`（或 `impact --image <node>`、MCP `analyze_impact`）列出所有候选文件与镜头。
2. **按继承链筛掉误命中**：宽泛关键词（如「15 秒」）可能命中全部镜头文件，按「文件所属步骤 + 是否位于该镜头继承链上」人工筛选。
3. **逐层联动**：
   - 改 Step 1（人物/场景/结构锚点）→ 检查 Step 2 对应单实体目录（`02_世界设定/<类别>/<对象名>/00_<对象名>.md`）、`03_分镜与镜头/` 受影响源文稿、重新拼装后的 Step 4/5 只读发片总单、Step 6 执行计划行与 Step 7 来源亮点。
   - 改 Step 2（角色/场景/道具/风格设定）→ 检查 `03_分镜与镜头/` 中引用该实体的镜头（`` `[@显示名](ref:...)` ``）以及 Step 4/5 的 `@` 引用与已写事实。
   - 改 Step 3（分镜）→ 检查 Step 4 关键时刻/构图、Step 5 镜头段数量与时长配比，并核对受影响镜头是否存在桌面端 `.avw/shot-overrides.json` 手工锁定。
   - 改 Step 4（关键帧区块）→ 检查 Step 5 继承视觉事实与负面约束。
   - 改 Step 5（视频提示词）→ 检查 Step 6 执行计划行。
4. **查语义判据**（`verify` 不检查的项）：
   - 色彩纪律（「全片唯一高亮暖调」等全局约束）是否被改动打破；
   - 动作指纹/姿态指纹（防同构）是否与新内容冲突；
   - 视线落点、次级视线声明（Step 2 场景设定 ↔ Step 3 分镜 ↔ Step 5 提示词）；
   - 时长/画幅等数值在 Step 3–6 多处的一致性，以及 Step 0 研究简报基线与成片规格的漂移；
   - 母题或结构锚点表述是否在 Step 1、镜头组总览与 Step 7 高光中保持同步。
5. **拼装、校验与推审**：修改后依次运行 `content assemble`、全量 `verify` 与 `doctor --freshness`（或 MCP `run_project_verify`、`lint_project_prompts`、`check_project_freshness`）；外部 AI 改动经 `review push` / MCP `review_push` 推送审阅；若启用 Obsidian 观看层则重跑 `export-obsidian` 与 `verify-obsidian`。

## 三、常见场景速查

| 场景 | 典型影响面 |
| --- | --- |
| 换掉一名入选人物 | Step 0 来源卡（新增/归档）、Step 1 资产清单与备选池、Step 2 角色目录（`02_世界设定/角色/<角色名>/00_<角色名>.md`）、`03_分镜与镜头/` 受影响镜头与组总览、重新拼装后的 Step 4/5 发片总单、Step 6 两执行计划、Step 7 亮点 |
| 修改某镜头时长 | Step 3 镜头汇总与 `分镜-NN.md`、Step 4 关键时刻、Step 5 元信息与镜头段时长配比、Step 6 执行计划 |
| 修改色彩纪律 | Step 1 视觉工程基线、Step 2 场景与风格目录（`02_世界设定/场景/` 与 `02_世界设定/风格/`）、`03_分镜与镜头/` 受影响镜头、重新拼装后的 Step 4/5 发片总单 |
| 修改场景设定 | Step 2 对应场景目录（`02_世界设定/场景/<场景名>/00_<场景名>.md`）、`03_分镜与镜头/` 引用该场景的源文稿、重新拼装后的 Step 4/5 只读发片总单中的空间事实与负面约束 |
