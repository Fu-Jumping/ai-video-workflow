# 桌面端结构化审阅设计

> **Archival Note**: Historical Chinese desktop structured-review design index (archived 2026-11-25). Current active maps live in [../README.md](../README.md) and [../03-step-contracts.md](../03-step-contracts.md).

2026-11-25 归档。样板覆盖官方工作流第 3 步分镜。手动排序留作后续设计，样板保留对应演示。集中审核、其他工作区的模式覆盖和最新版桌面首版整体验收仍待处理。

| 场景 | 阅读入口 |
| --- | --- |
| 新做或重做任意桌面页面 | [桌面信息与交互设计指南](./design-guide.md)，含这轮改版中的失误、取舍和设计检查项 |
| 从分镜推广到其他界面 | [推广计划](./rollout-plan.md)，含首批页面、并行边界、共用部分与验收经验 |
| 实现、评审或验收分镜工作区 | [分镜产品规格](./storyboard-spec.md)，含交互、状态、写回、真实数据关系与验收场景 |
| 安排实施工作树、交接或独立验收 | [实施计划](./implementation-plan.md)，含分批领地、依赖、提交切片、验证和回退 |
| 核对分镜已确认的规则和存储合同 | [决策与缺口 Q55](../07-decisions-and-open-questions.md) |

正式规范以 `packs/official-ai-video/workflow/workflow-spec.md` 为准。这里记录已确认的产品方向、样板可观察行为和推广边界。`14a4f13e90310de89886255c3f9d87ed5b679147` 是分镜实施起点，`91c2f03c20a6af4b1fa1f33f7e9296a6ce68903a` 是已合入的分镜实现。其他页面开工时读取实际集成分支。

交互样板的独立 HTML、打开说明、截图和便携包放在本地忽略区桌面讨论归档（`structured-review-handoff/`）。本机执行者可从本地归档目录读取。仅有独立仓库检出或远程环境的执行者需要便携包。设计指南和分镜规格足以核对功能规则，样板用于复查布局和交互。
