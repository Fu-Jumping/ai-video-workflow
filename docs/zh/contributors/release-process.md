# 发布流程

第一阶段先聚焦本地构建、校验与 pack 完整性。

## 发布说明

- [v0.3 Obsidian vault 投影](./release-notes-v0.3.md)

## v0.3 验证门槛

构建、测试和示例命令都会使用 `apps/cli/dist`，因此发版检查需要串行运行。

```bash
pnpm build
pnpm test
pnpm example:verify
pnpm example:obsidian
pnpm example:obsidian:ui
pnpm example:obsidian:in-project
pnpm example:mcp-context
pnpm desktop:test
pnpm audit:public-release:strict
pnpm verify:v0.2
git diff --check
```

AVW Desktop `v0.1.0` 的 Windows 安装包与 LGPL FFmpeg 运行时由仓库工作流 `.github/workflows/build-ffmpeg-lgpl.yml` 手动触发构建（默认 `release_tag: v0.1.0`，仅创建草稿 Release，不自动公开发布）。

Obsidian 相关发版还需要运行 v0.3 发布说明中记录的绝对链接扫描。人工 QA 应在 Obsidian 中打开 `examples/官方示例-云上早市/_views/obsidian/`，不要打开 `examples/官方示例-云上早市/`。
