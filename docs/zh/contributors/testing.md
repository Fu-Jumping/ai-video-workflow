# 测试与质量门禁

`cranefilm` 的全部自动化检查均在本地零额度运行（一律使用 Mock 后端与确定性测试夹具，**严禁消耗任何真实 AI 生图、生视频、LibTV 或即梦额度**）。涉及 `apps/cli/dist` 的构建、测试与示例命令请**串行执行**，避免并行读写同一 `dist` 目录造成误报。

## 1. CLI、工作流包与官方示例校验

```powershell
pnpm build
pnpm test
pnpm example:verify
pnpm example:obsidian
pnpm example:obsidian:ui
pnpm example:obsidian:in-project
pnpm example:mcp-context
pnpm verify:v0.2
```

Obsidian 人工 QA 时，请打开 `examples/官方示例-云上早市/_views/obsidian/`，不要直接打开 `examples/官方示例-云上早市/`。

## 2. CraneFilm 桌面端构建与自动化测试

```powershell
pnpm desktop:build
pnpm desktop:test
```

> **Windows 内存提示**：在 Windows 上运行完整的 `apps/desktop`（Vitest + jsdom）测试套件时，若遇到 Node 堆内存上限，请先调高 `NODE_OPTIONS` 后再跑：
>
> ```powershell
> $env:NODE_OPTIONS="--max-old-space-size=4096"
> pnpm desktop:test
> ```

桌面端测试覆盖主进程服务、跨进程两级写锁、集中审核（`#/review`）局部保留与 `ANN-xxx` 返修单、`.cranefilm/shot-overrides.json` 手工锁定保护、11 家外部 AI 的 MCP 配置生成、参考素材库去重、暗房选片以及离线 FFmpeg / 剪辑工程导出体检。

## 3. 中英双语文档与 VitePress 站点门禁

```powershell
# 校验 docs/en 与 docs/zh 1:1 文件对等且零符号链接
pnpm docs:check-bilingual

# 构建 VitePress 文档站（必须 0 报错、0 死链）
pnpm docs:build
```

## 4. 纯 LGPL FFmpeg 打包合规审计

打包或发布 Windows 桌面端前，运行打包审计确保随包分发的 FFmpeg 运行时为纯 LGPL 编译（不含 GPL 专有编码器，且附带 OpenH264、Noto Sans CJK 字体与第三方许可声明）：

```powershell
pnpm --filter cranefilm-desktop desktop:audit-package
```

仅调试桌面端界面打包布局而不需要拉取 FFmpeg 二进制时，可运行 `pnpm --filter cranefilm-desktop desktop:dist:dev-no-ffmpeg`。

## 5. 零豁免公开发布合规门禁

合并面向公开仓库的改动或正式发版前，务必执行严格审查与空白检查：

```powershell
pnpm audit:public-release:strict
git diff --check
```

`audit:public-release:strict` 自动把关七条硬性红线：

- **PUB-01**：零本机盘符、宿主用户目录及系统个人配置路径泄露。
- **PUB-02**：零私有状态目录（`.cranefilm/`、`.libtv/`）与内部开发词残留。
- **PUB-03**：零 API Key、令牌、私钥与含口令链接。
- **PUB-04**：零误提交的预编译二进制与内部临时修补稿。
- **PUB-05**：零无校验的远程管道安装/执行命令。
- **PUB-06**：公开文档零相对死链、零 `file://` / `vscode://` / `cursor://` 专属链接。
- **PUB-07**：所有受跟踪图片、SVG 与字体均已在 `REGISTERED_ASSETS` 中完成归属登记。

## 6. 隔离端到端（E2E）测试原则

对「从仓库全新初始化并跑通完整创作链路」进行端到端验证时：

1. 在仓库目录之外的全新独立目录中建立隔离测试区。
2. 从零初始化创作项目（通过桌面端或 `init`），不向被测智能体注入历史测试报告或现有成品参考。
3. 按真实创作者视角跑通 Step 1–6、外部 AI 改稿 + `content assemble` + `verify`、桌面集中审核返修与粗剪交付，除非用户单独授权，全程严禁消耗真实生成额度。
