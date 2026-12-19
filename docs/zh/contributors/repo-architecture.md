# 仓库架构

仓库采用 pnpm workspace 结构，包含 CLI、桌面端工作台、docs、packs、scaffolds、examples、schemas 和 tests。

- `packs/official-ai-video/` 是工作流母版源（规则、模板、双层 skills、质量门槛、checks）。
- `apps/cli/` 是 TypeScript CLI（`init` / `sync` / `verify` / `doctor` / `impact` / `deviation` / `research` / `content` / `media` / `review` / `roughcut` / `obsidian` / `mcp` / `libtv`）。
- `apps/desktop/` 是 Electron + React 桌面端导演工作台（覆盖 Step 1–7 编辑、素材审阅选片、粗剪排镜、交付导出与外部智能体集中审核 `#/review`）。
- `docs/` 包含双语 VitePress 文档站；面向 Agent 的上下文工程材料保留在仓库目录中，不编入公开站点。

给 Agent 的完整结构说明、任务路由与验证门禁见仓库内 `docs/context-engineering/00-project-context.md`；面向人类的系统级讲解见 [workflow-system-map.md](./workflow-system-map.md)。
