<p align="center">
  <a href="#english">English</a> | <a href="#简体中文">简体中文</a>
</p>

# Security Policy / 安全策略

---

<a id="english"></a>

## English

### 1. Reporting a Vulnerability Privately

**Please do NOT report security vulnerabilities through public GitHub Issues, Discussions, or Pull Requests.**

Use GitHub's private Security Advisories workflow to report vulnerabilities directly to the maintainers:

- **Private Report Channel**: [https://github.com/Fu-Jumping/ai-video-workflow/security/advisories/new](https://github.com/Fu-Jumping/ai-video-workflow/security/advisories/new)

When submitting a report, please include:

- Affected component (CLI, Desktop App, MCP Server, or External Platform Adapter) and version / commit hash
- Clear reproduction steps or a minimal proof-of-concept
- Potential security impact (e.g., credential disclosure, path traversal, unauthorized credit spend, arbitrary command execution)
- Suggested mitigation or fix, if you have one

**Response Targets:**

- Initial acknowledgment within **3 business days**
- Triage and severity assessment within **7 business days**
- Coordinated fix, regression test, and public advisory credit (if desired) once verified

---

### 2. Security Boundaries & Trust Model (Four Runtime Surfaces)

AI Video Workflow operates across four local surfaces. Understanding each trust boundary helps determine whether an issue is a security vulnerability:

| Runtime Surface | Core Security Guarantees |
| --- | --- |
| **1. CLI (`apps/cli`)** | Operates strictly within the explicitly targeted project directory; validates entity/path names to block path traversal and symlink escapes; enforces cross-process two-level file locking; never runs remote shell pipes and never triggers live paid generation without explicit confirmation flags. |
| **2. Electron Desktop App (`apps/desktop`)** | Uses Electron context isolation and preload bridges; binds its internal local API server strictly to `127.0.0.1` with a per-session random Bearer token; performs **zero automatic outbound network calls** on startup or Settings/About views; enforces HTTPS-only update checks with redirect rejection; installs per-user without elevation (`perMachine: false`, `allowElevation: false`). |
| **3. MCP STDIO Server (`apps/cli/src/lib/mcp/` & Desktop bundled `mcp-entry.mjs`)** | Communicates solely over local STDIO between the user's chosen AI client and the active film project; exposes **12 read-only inspection tools** and **1 controlled review-push tool (`review_push`)**; sanitizes machine-local absolute paths and never returns API keys, cookies, or host secrets. |
| **4. External Platform Adapters (LibTV / Dreamina)** | Defaults to dry-run / read-only planning; requires explicit `--allow-generation` gates before any real generation spend and explicit confirmation before destructive deletes (`libtv project delete --yes`); prints a masked credential-source notice to `stderr` before live LibTV requests; stores cross-client Dreamina canvas bindings strictly under `.avw/dreamina-bindings.json` using a **whitelist schema** (canvas ID, alias, asset fingerprints only — **zero tokens, cookies, or private keys ever persisted on disk**). |

**Cross-Cutting Guarantees:**

- **Zero Unapproved Credit Spend**: Neither the Desktop app, CLI, MCP server, nor automated tests may consume live AI model, image, video, LibTV, or Dreamina credits without explicit user confirmation.
- **Zero Credential Persistence in Project Repos**: Project folders are designed to be version-controlled safely. Local state files (`.avw/`, `.libtv/`) are gitignored, and public repository builds enforce `pnpm audit:public-release:strict` (`PUB-01`–`PUB-07`) to prevent host-path and secret leakage.

---

### 3. Supported Versions & Scope

#### In Scope

- Current `master` branch of `Fu-Jumping/ai-video-workflow`
- Latest packaged Windows x64 Desktop release (`v0.1.0+`)
- Official `packs/official-ai-video` workflow pack, CLI commands, Desktop backend/IPC/renderer, MCP STDIO server, and LGPL FFmpeg packaging audit scripts

#### Out of Scope

- Outdated forks or unmaintained custom workflow packs authored outside this repository
- Server-side vulnerabilities, outages, or billing issues in third-party AI model or media generation platforms (please report those directly to the respective vendor)
- Secrets, API keys, or sensitive personal files intentionally placed inside a tracked project file by the user
- Vulnerabilities requiring physical access to an already unlocked local user account where the attacker already has full local filesystem write privileges

---

<a id="简体中文"></a>

## 简体中文

### 1. 私密漏洞上报渠道

**请勿通过公开的 GitHub Issues、Discussions 或 Pull Requests 披露尚未修复的安全漏洞。**

请通过 GitHub 官方私密安全公告（Security Advisories）通道直接提交给维护者：

- **私密上报入口**：[https://github.com/Fu-Jumping/ai-video-workflow/security/advisories/new](https://github.com/Fu-Jumping/ai-video-workflow/security/advisories/new)

上报时请尽量包含以下信息：

- 受影响组件（CLI、桌面端应用、MCP 服务或外部平台适配器）及版本号/提交哈希
- 清晰可复现的步骤或最小验证样例
- 潜在安全影响（例如凭据泄露、路径穿越、未经确认的额度消耗、任意命令执行等）
- 如已有修复思路或缓解建议，欢迎一并提供

**响应承诺：**

- **3 个工作日内**确认收到报告
- **7 个工作日内**完成复现定级与初步处置反馈
- 修复并补齐回归测试后协调发布安全说明，并在征得同意后致谢报告者

---

### 2. 四大运行面的安全边界与信任模型

AI Video Workflow 由四个本地运行面协同工作，各运行面的安全保证如下：

| 运行面 | 核心安全边界 |
| --- | --- |
| **1. CLI 命令行工具（`apps/cli`）** | 仅在用户显式指定的创作项目目录内读写；对路径与实体名做严格合法性校验，阻断路径穿越与符号链接逃逸；通过跨进程两级写锁保护并发写入；绝不执行远程管道安装脚本，绝不在未获明确授权时触发真实付费生成。 |
| **2. Electron 桌面端（`apps/desktop`）** | 启用上下文隔离与受控预加载桥；内置本地接口服务严格绑定 `127.0.0.1` 并使用单次启动随机 Bearer Token 鉴权；启动与设置/关于页面保持**零自动外呼网络请求**；手动检查更新强制 HTTPS 且拒绝重定向；采用每用户免提权安装（`perMachine: false`、`allowElevation: false`）。 |
| **3. MCP STDIO 服务（`apps/cli/src/lib/mcp/` 与桌面随包 `mcp-entry.mjs`）** | 仅通过本机标准输入输出（STDIO）与用户选定的外部 AI 客户端通信；暴露 **12 项只读自查工具** 与 **1 项受控推审工具（`review_push`）**；统一对本机绝对路径做脱敏处理，绝不输出任何 API Key、Cookie 或宿主机敏感信息。 |
| **4. 外部平台适配器（LibTV / 即梦）** | 默认干跑/只读规划；真实触发生成必须经过 `--allow-generation` 硬门禁，高危删除（`libtv project delete`）须显式 `--yes` 或交互确认；真实发起 LibTV 请求前在 `stderr` 输出脱敏后的凭据来源提醒；即梦跨端本地绑定文件 `.avw/dreamina-bindings.json` 采用**严格白名单字段模式**（仅记录画布 ID、别名与素材指纹，**零 Token、零 Cookie、零私钥落盘**）。 |

**全局底层保障：**

- **零自动消费生成额度**：桌面端、CLI、MCP 服务及自动化测试在未经用户明确授权前，绝不会调用真实大模型、生图、生视频、LibTV 或即梦付费额度。
- **零凭据落盘与路径脱敏**：创作项目目录默认可安全做版本控制；本地状态目录（`.avw/`、`.libtv/`）默认加入忽略规则；本仓库本身通过 `pnpm audit:public-release:strict`（`PUB-01`–`PUB-07`）强门禁严防本机路径、隐私目录与密钥进入公开代码库。

---

### 3. 支持范围与非范围说明

#### 在支持范围内

- `Fu-Jumping/ai-video-workflow` 当前 `master` 主干分支
- 最新发布的 Windows x64 桌面端安装包（`v0.1.0+`）
- 官方工作流包 `packs/official-ai-video`、CLI 命令、桌面端主进程/预加载/前端、MCP STDIO 服务以及 LGPL FFmpeg 打包审计脚本

#### 不在支持范围内

- 已过时的第三方分叉版本或非本仓库维护的自定义工作流包
- 第三方 AI 模型或视频生成平台自身的服务端漏洞、故障或计费争议（请直接联系对应平台厂商）
- 用户主动写入受版本跟踪文件里的个人密钥、API Key 或敏感隐私文件
- 攻击者已获得本机未锁定用户账户完整本地文件读写权限下的本机信任边界绕过
