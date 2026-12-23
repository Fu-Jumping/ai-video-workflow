# 发布流程

每次发布前都必须依次通过工作流包完整性、CLI 确定性、AVW Desktop 打包与纯 LGPL 运行时审计、双语文档对等以及零豁免公开合规检查，确认无误后再公开产物。

## 更新日志与历史发布说明

- 仓库完整更新日志：[CHANGELOG.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/CHANGELOG.md)
- 历史里程碑说明：[v0.3 Obsidian Vault 投影](./release-notes-v0.3.md)

## 发版前全量验证门禁（串行执行）

构建、CLI 测试与示例校验共用 `apps/cli/dist`，务必按顺序串行执行：

```powershell
# 1. 零豁免公开发布合规审查（隐私路径、死链、凭据与资产归属登记）
pnpm audit:public-release:strict

# 2. 中英文档 1:1 对等与 VitePress 文档站构建（0 报错、0 死链）
pnpm docs:check-bilingual
pnpm docs:build

# 3. CLI 构建、全量测试、官方示例与 Obsidian/MCP 校验
pnpm build
pnpm test
pnpm example:verify
pnpm example:obsidian
pnpm example:obsidian:ui
pnpm example:obsidian:in-project
pnpm example:mcp-context
pnpm verify:v0.2

# 4. 桌面端构建与自动化测试（Windows 若内存紧张可先设置 NODE_OPTIONS=--max-old-space-size=4096）
pnpm desktop:build
pnpm desktop:test

# 5. 空白与格式检查
git diff --check
```

## AVW Desktop Windows 发行物与 LGPL 审计（`v0.1.0`）

Windows x64 桌面安装包与随包纯 LGPL FFmpeg 运行时由手动触发工作流 `.github/workflows/build-ffmpeg-lgpl.yml` 构建（默认 `release_tag: v0.1.0`）：

1. **仅生成草稿 Release**：工作流只产出 GitHub 草稿发行物，绝不绕过人工核验自动公开发布。
2. **纯 LGPL FFmpeg 打包审计**：执行 `pnpm --filter avw-desktop desktop:audit-package`（带 `--require-ffmpeg-binaries`），核验随包 **FFmpeg 7.1.1**、**OpenH264** 与 **Noto Sans CJK** 字体不含 GPL 专有编码器，且完整附带 [THIRD-PARTY-NOTICES.md](https://github.com/Fu-Jumping/ai-video-workflow/blob/master/THIRD-PARTY-NOTICES.md)。
3. **免提权 NSIS 安装包与校验清单**：打包用户级安装包 `AVW-Desktop-<version>-x64-Setup.exe` 并生成 `SHA256SUMS.txt`，方便用户在经过 Windows SmartScreen 提示前核对哈希完整性。

## 正式公开前人工 QA 清单

- 在 Obsidian 中打开 `examples/官方示例-云上早市/_views/obsidian/`（不要直接打开项目根目录），核验面板、Canvas 与单镜联查链接完好。
- 在干净用户环境中核对 `SHA256SUMS.txt` 并安装草稿 Windows x64 安装包：新建作品、测试「项目配置 → 外部 AI 协作」随包免安装 MCP 配置、打开 `#/review` 并执行一次本地离线 FFmpeg MP4 导出。
- 确认 `CHANGELOG.md` 与发行说明准确记录用户可见变更，零本机路径与内部开发痕迹泄露。
