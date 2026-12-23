# 多元参与贡献指南

**AI Video Workflow** 欢迎开发者、AI 短片导演、提示词创作者、工作流设计者与技术文档作者共同参与建设。你不需要通读整个技术栈才能做出高价值贡献——按你的专长挑选一条最顺手的赛道即可起步。

## 四条低门槛贡献赛道

### 1. 代码功能与缺陷修补（`apps/cli/` 与 `apps/desktop/`）

参与打磨确定性 CLI、MCP 服务与 Electron + React 导演工作台：

- **命令行与 MCP（`apps/cli/`）**：结构校验规则、Prompt Linter 质量检查、内容树拼装（`content assemble`）、素材收编/清理/备份工具、Obsidian 投影与只读 MCP 诊断能力。
- **导演桌面端（`apps/desktop/`）**：暗房工作台交互体验、集中审核（`#/review`）字段级差异比对、参考素材库与暗房选片流程、粗剪时间线与本地 FFmpeg / 剪映导出稳定性。
- **推荐切入点**：带有 `good first issue` 标签的议题、报错文案可读性优化、Windows/macOS 跨平台路径边界用例，以及 `apps/cli/tests/` 与 `apps/desktop/` 的回归测试。

### 2. 自定义工作流包（`packs/` 与 `scaffolds/workflow-pack/`）

无需改动 TypeScript 源码，即可贡献面向特定题材的制片方法论（如纪录片短片、商业产品广告、二次元番剧或三维科普流程）：

- 使用 `ai-video-workflow new-pack --name <pack-name>` 生成脚手架。
- 配套编写对齐的规则、`skills-longform/` + `skills/<skill>/SKILL.md` 双层技能、交付模板（`templates/`）与自动化检查配置（`checks/`）。
- 参考编写手册：[创建工作流包](../creators/create-a-pack.md)、[编写 Rules](../creators/write-rules.md)、[编写 Skills](../creators/write-skills.md)、[编写 Templates](../creators/write-templates.md)。

### 3. 生成模型与外部 AI 适配器

随着生图/生视频模型与外部 AI 编程工具持续演进，适配贡献能让同一套创作流程通吃更多新工具而不分裂事实源：

- **生成模型规范与目录**：在 [按任务选择生成模型](../generation-platforms/by-task.md)、工作流包索引与参数规则中补充新模型能力与参数边界（坚持「模型决定画质、渠道只负责连接」）。
- **外部 AI 客户端与素材适配器**：优化规则同步、MCP 一键配置模板或无侵入素材桥接，并严格遵循 [Adapter 边界](./adapter-boundaries.md) 与 [智能体 Adapter Contract](./agent-adapter-contract.md)。

### 4. 双语文档与示例作品（`docs/` 与 `examples/`）

清晰的教程和可运行的短片示例能直接帮无数新手少走弯路：

- 保持 `docs/en/` 与 `docs/zh/` 严格的 **1:1 文件镜像对等**（零孤儿文件、零符号链接、零相对死链）。
- 贡献实战指南、排障经验或小而完整的公开短片示例项目，展示真实 Step 0–7 制片范式（严禁夹带未授权第三方版权素材）。

## 仓库协作规范与开源协作 Skill

提交 Pull Request 前，请先查阅仓库根目录的社区规范与面向 AI 编程助手的开源协作技能卡：

- 贡献流程与 PR 清单：[CONTRIBUTING.zh-CN.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CONTRIBUTING.zh-CN.md) · [CONTRIBUTING.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CONTRIBUTING.md)
- 仓库内开源协作 Skill（供在本仓库施工的外部 AI 助手读取）：[.github/skills/README.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/.github/skills/README.md)
- 安全与隐私边界：[SECURITY.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/SECURITY.md)
- 社区行为准则：[CODE_OF_CONDUCT.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CODE_OF_CONDUCT.md)

## 本地验证门禁清单

因构建、CLI 测试与示例校验共用 `apps/cli/dist`，提 PR 前请**串行**跑通以下本地门禁：

```powershell
# 1. 零豁免公开发布合规审查（本机路径、死链、密钥与资产登记）
pnpm audit:public-release:strict

# 2. 中英双语 1:1 对等与 VitePress 文档站构建（0 报错、0 死链）
pnpm docs:check-bilingual
pnpm docs:build

# 3. CLI 构建、全量测试与官方示例校验
pnpm verify:v0.2

# 4. 桌面端构建与自动化测试（改动 apps/desktop 或共享 CLI 库时必跑）
pnpm desktop:build
pnpm desktop:test

# 5. 空白与格式检查
git diff --check
```

> 所有自动化测试与 CI 严禁消耗真实 AI 生图、生视频、LibTV 或即梦额度；统一使用 Mock 后端与零额度测试夹具。

## 相关阅读

- [工作流系统全景图](./workflow-system-map.md)
- [仓库架构](./repo-architecture.md)
- [测试与质量门禁](./testing.md)
- [发布流程](./release-process.md)
