# ai-video-workflow

`ai-video-workflow` 帮助 AI 视频创作者在不同 IDE、workflow pack 和生成模型/执行渠道之间运行同一套结构化工作流（生成效果由模型决定，LibTV、即梦等渠道只负责连接）。

- 用 `official-ai-video` 作为默认官方教学 pack。
- 用 CLI 做初始化、同步、校验、诊断和脚手架生成。
- 支持桌面端工作台 AVW Desktop `v0.1.0`（Windows LGPL 构建由 `.github/workflows/build-ffmpeg-lgpl.yml` 生成草稿发行物）以及敏捷直出视频与单镜关键帧灵活切换（D63：`workflow.profile: standard | agile`、`workflow.keyframe_mode: all | on_demand | skip`）。
- 用文档站理解工作流、模型与渠道接入和扩展方式。

## 继续阅读

- [快速开始](./quickstart/index.md)
- [新手：让智能体代跑 CLI](./quickstart/beginner-agent-init.md)
- [校验、审核与迭代（分步校验 / 内容审核预期 / init 播种范围）](./quickstart/verify-and-iterate.md)
- [影响面排查手册](./workflow/impact-analysis.md)
- [源层重写操作手册](./workflow/rewrite-handbook.md)
- [新手启动与初始化体验记录](./contributors/onboarding-initialization-notes.md)
- [工作流系统图](./contributors/workflow-system-map.md)
- [Adapter 边界](./contributors/adapter-boundaries.md)
- [智能体 Adapter Contract](./contributors/agent-adapter-contract.md)
- [跨智能体工作目录](./contributors/cross-agent-workspace.md)
- [LibTV 素材 Adapter](./contributors/libtv-asset-adapter.md)
- [MCP adapter](./contributors/mcp-adapter.md)
- [Obsidian Vault 投影](./contributors/obsidian-vault-projection.md)
- [测试](./contributors/testing.md)
- [发布流程](./contributors/release-process.md)
- [v0.2 路线图](./contributors/roadmap-v0.2.md)
