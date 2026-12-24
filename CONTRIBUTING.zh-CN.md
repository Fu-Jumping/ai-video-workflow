<p align="center">
  <a href="CONTRIBUTING.md">English</a> | <strong>简体中文</strong>
</p>

# 参与贡献指南（Contributing）

感谢你关注并参与 **AI Video Workflow** 的开源共建！无论你是修复缺陷、完善中英双语文档、扩展新的工作流包与生成模型适配，还是改进桌面工作台与 MCP 服务，这份指南都会帮你快速了解仓库边界、本地验证命令与提交流程。

---

## 1. 仓库边界：工具仓库 vs. 创作项目

在动手改动前，请先牢记一条核心边界：

- **本仓库（`ai-video-workflow`）是工具仓库**：只用于维护命令行工具（`apps/cli`）、Electron 导演伴侣桌面端（`apps/desktop`）、官方工作流包（`packs/official-ai-video`）、公开文档（`docs/`）以及一份脱敏的官方示例项目（`examples/官方示例-云上早市/`）。
- **真实短片创作项目位于本仓库之外**：请勿将个人短片项目、生成的图片/视频成品、私人调研资料或本地运行状态目录（`.avw/`、`.libtv/`）提交进本仓库。

---

## 2. 开发环境与安装构建

### 环境要求

- **Node.js**：`24+`（CI 使用 Ubuntu + Node 24；Windows 下支持 Node 24 / 26）
- **pnpm**：`10+`（仓库声明 `packageManager: pnpm@10.19.0`）
- **Git**：`2.40+`

### 克隆、安装与构建

```bash
git clone https://github.com/Fu-Jumping/ai-video-workflow.git
cd ai-video-workflow
pnpm install
pnpm --filter ./apps/cli build
```

> **Windows 环境提示（Node 26 / Electron 宿主终端）：**
> - 在 Electron 类 IDE 或终端中运行桌面端测试前，务必先清空环境变量 `ELECTRON_RUN_AS_NODE`。
> - 在 Windows + Node 26 下运行 Vitest 测试套件时，如遇到实验性 WebStorage 提示或报错，请传入 `NODE_OPTIONS="--no-experimental-webstorage"`：
>   ```pwsh
>   $env:ELECTRON_RUN_AS_NODE = ""
>   $env:NODE_OPTIONS = "--no-experimental-webstorage"
>   pnpm desktop:test
>   ```

---

## 3. 全量本地验证命令

发起 Pull Request 前，请按改动范围在本地跑通下列检查。注意：涉及 `apps/cli/dist` 的构建与测试命令请**串行执行**，不要并发运行以免读写冲突。

| 命令 | 检查内容 |
| --- | --- |
| `pnpm audit:public-release:strict` | 零豁免公开合规审计（`PUB-01`–`PUB-07`）：本机路径脱敏、私有引用拦截、密钥模式、预编译二进制、危险安装脚本、公开文档死链、视觉资产登记 |
| `pnpm docs:check-bilingual` | 中英双语文档 1:1 对等校验（`README`、`CONTRIBUTING`、`docs/en/**` ↔ `docs/zh/**`）、全仓库关键目录零符号链接检查，以及 `.github/skills/*/SKILL.md` 元数据校验 |
| `pnpm verify:v0.2` | CLI 构建 + VitePress 文档构建（含死链检查）+ CLI 全量 Vitest 测试 + 官方示例 `sync` 与 `verify`（跑完后工作区须保持零脏改动） |
| `pnpm --filter ai-video-workflow exec tsc --noEmit` | CLI 严格 TypeScript 类型检查 |
| `pnpm --filter avw-desktop exec tsc --noEmit` | 桌面端严格 TypeScript 类型检查 |
| `pnpm desktop:build` | 桌面端 Electron 主进程、预加载脚本、随包 MCP 入口与前端完整构建 |
| `pnpm desktop:test` | 桌面端 Vitest 自动化测试套件（含服务端、界面、打包与安全契约测试） |
| `node --test scripts/audit-public-release.test.mjs` | 公开合规审计脚本自身回归测试 |

---

## 4. 代码、文档与合规规范

### 提交信息规范（全英文 Conventional Commits）

- 自 **2026-12-24** 起，本仓库**所有新的 Git 提交信息（标题与正文）以及 Pull Request 标题必须全部使用英文书写**（不得包含中文或其他 CJK 字符），统一遵循 Conventional Commits 前缀规范（`feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`、`ci:`、`build:`、`perf:`、`style:`、`revert:`）；2026-12-24 之前的历史提交不追溯改写。
- 示例：`fix(cli): handle empty duration fields when summarizing storyboards`
- Pull Request 阶段会由 `.github/workflows/pr-title.yml` 自动检查 PR 标题与 PR 内全部提交信息。

### 工程与安全红线

1. **新代码禁用 `RegExp.prototype.exec`**：正则提取请统一使用 `String.prototype.match` 或 `String.prototype.matchAll`；同时禁止在 `apps/cli/src/lib/libtv/register.ts` 中引入调用系统 shell 的子进程包装（如 `exec(`、`execSync(` 或 `shell: true`），仅允许白名单参数且 `shell: false` 的 `execFile`。
2. **严禁创建符号链接（Zero Symlinks）**：仓库内（含 `docs/`、`.github/`、`packs/`、`apps/`）不得提交任何符号链接，确保 Windows 用户克隆与打包不踩坑。
3. **严禁未经确认消耗生成额度**：测试、脚本与 CI 中绝不触发任何真实的生图、生视频、LibTV 或即梦远端扣费调用，一律使用 Mock 或本地测试夹具。
4. **严禁本机绝对路径与凭据泄露**：文档、模板与测试中统一使用 `<project-path>`、`~` 或 `%APPDATA%` 占位符，禁止写入本机盘符、个人用户名目录、API Key、Cookie 或私钥。
5. **新增视觉与字体资产必须登记**：凡新纳入 Git 跟踪的图片、SVG 或字体文件（`.png`、`.jpg`、`.webp`、`.svg`、`.woff2`、`.ttf`、`.otf`），必须同步登记到 `scripts/audit-public-release.mjs` 的 `REGISTERED_ASSETS`（写清来源、许可证与用途）；若属第三方资产，同时更新 `THIRD-PARTY-NOTICES.md`。
6. **公开文档中英双语同步**：任何公开文档改动都必须同步维护 `README.md` ↔ `README.zh-CN.md`、`CONTRIBUTING.md` ↔ `CONTRIBUTING.zh-CN.md` 以及 `docs/en/**` ↔ `docs/zh/**` 的 1:1 对等关系，并跑通 `pnpm docs:check-bilingual` 与 `pnpm docs:build`。
7. **工作流包与帧对齐契约**：保持 Step 3 与 Step 4 帧对齐、Step 4/5 文件契约完整；维护官方工作流包时须确保 `packs/official-ai-video/skills/*/SKILL.md` 与 `packs/official-ai-video/skills-longform/*.md` 9 套双层技能的 7 个二级标题一致，并保持 `packs/official-ai-video/workflow/indexes/template-index.md` 与 `packs/official-ai-video/templates/` 1:1 双向对等。
8. **保护桌面端打包与 CI 契约**：修改 `.github/workflows/ci.yml` 时不得删改既有核心门禁命令；未同步更新并通过 `apps/desktop/tests/b4-packaging-and-settings.test.ts` 前，不得擅自修改 `.github/workflows/build-ffmpeg-lgpl.yml` 或 `apps/desktop/resources/LICENSES/`。

---

## 5. Pull Request 提交流程

1. **先查重再动手**：提交前先检索已有 Open/Closed Issues 与 PR。涉及新工作流包、新生成平台适配或较大架构变更时，建议先开 Issue 对齐设计边界。
2. **基于 `master` 切出聚焦分支**：例如 `feat/your-feature` 或 `fix/your-bug`，保持单次 PR 主题清晰、改动边界明确。
3. **补齐自动化测试**：每个新功能或缺陷修复都应附带可复现的回归测试。
4. **跑通本地全量验证**：至少执行 `pnpm audit:public-release:strict`、`pnpm docs:check-bilingual`、`pnpm verify:v0.2`；若改动涉及 `apps/desktop/` 或 `.github/`，同步跑通桌面端类型检查、构建与测试。
5. **完整填写 `.github/PULL_REQUEST_TEMPLATE.md`**：写清改动摘要、改前/改后对比、验证命令结果；涉及桌面 UI 改动时请附上深浅主题截图。
6. **配合评审与合入**：根据维护者评审意见完善提交；请勿未经确认自动推送或强推覆盖无关记录。

---

## 6. 面向外部 AI 编程助手的仓库协作技能（`.github/skills/`）

我们欢迎你使用各类 AI 编程助手（Cursor、Claude Code、Codex、Antigravity、GitHub Copilot 等）协助参与开源贡献！为了帮 AI 助手准确遵循本仓库规范，我们在 [`.github/skills/README.md`](.github/skills/README.md) 中内置了一套**仓库开源维护专用技能**：

- `contrib-create-pr` — 规范准备 PR 描述、提交信息与全套本地门禁
- `contrib-create-issue` — 检索已有 Issue 防重复，自动剥离隐私路径与密钥后再生成工单草稿
- `contrib-docs-sync` — 保持中英双语文档 1:1 同步并跑通文档门禁与构建
- `contrib-public-release-audit` — 执行 `PUB-01`–`PUB-07`、资产登记与 LGPL 合规核查
- `contrib-author-pack` — 规范编写或扩展工作流包与模型适配，守住双层技能与模板契约

> **职责隔离提示**：`.github/skills/` 仅用于**参与本工具仓库的开源协作**；终端用户在创作项目中使用的影视制作技能独立存放在 `packs/official-ai-video/skills/`。无论是否借助 AI 助手，人类贡献者均需对提交的代码与内容完成审阅、验证并承担最终责任。

---

## 7. 社区准则与安全上报

所有社区参与者请共同遵守 [行为准则（CODE_OF_CONDUCT.md）](CODE_OF_CONDUCT.md)。如发现安全漏洞，请严格通过 [安全策略（SECURITY.md）](SECURITY.md) 中列出的私密渠道上报，切勿在公开 Issue 中披露细节。
