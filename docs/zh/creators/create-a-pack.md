# 创建 Pack

使用 `cranefilm new-pack --name my-pack`（等价形式：`node apps/cli/dist/index.js new-pack --name my-pack`）在**当前目录**创建 workflow pack 脚手架，例如 `my-pack/`。

## 生成的目录结构

```
my-pack/
├── pack.yaml                      # name / version / displayName（name 与 displayName 取 packName）
├── checks/
│   ├── required-files.yaml        # 必需文件清单（对齐官方包结构）
│   ├── link-rules.yaml            # 相对路径与禁绝对路径规则
│   ├── sync-rules.yaml            # 共享工作区与四端 IDE 同步目标
│   └── project-structure.yaml     # 步骤目录、Step 0 文件与 Step 4 合同
└── templates/
    ├── 06_执行计划/
    │   ├── 00_执行计划.md
    │   ├── 01_图片执行计划.md
    │   └── 02_视频执行计划.md
    └── 07_发布物料/
        ├── 00_发布总表.md
        ├── 01_标题.md
        ├── 02_简介正文.md
        ├── 03_话题标签.md
        └── 04_封面文案.md
```

`new-pack` 会先校验包名（与 `init --name` 相同的安全目录名校验），若目标目录为符号链接、非目录或已存在且非空则拒绝。模板目录与文件名与工作流消费的一致（`06_执行计划/00_执行计划.md`、`07_发布物料/00_发布总表.md` 等），且初始脚手架可直接通过 `init` + `verify`。

## 与现有结构的关系

- `scaffolds/workflow-pack/` 是仓库内的 pack 唯一脚手架源（`pack.yaml`、`checks/` 四个规则文件、`templates/06_执行计划/` 三个模板与 `templates/07_发布物料/` 五个模板）；`new-pack` 直接复制该脚手架并按用户提供的包名写入 `pack.yaml`。
- `packs/official-ai-video/` 是官方旗舰 pack，结构相同且内容完整（workflow/、checks/、全部步骤 templates/、skills/、starters/ 等），可作为扩展自定义 `checks/` 与 `templates/` 时的参考。

## 让自定义 pack 可用

把包放在仓库的 `packs/<name>/` 目录（含 `pack.yaml`），然后：

- `init --pack <name>` 用该 pack 播种项目（默认 `official-ai-video`）；自定义 pack 未提供的模板会自动回退到官方 pack，`starters/` 同理，因此部分自定义包也能生成可运行骨架。
- `project.config.yaml` 的 `pack` 字段接受任意安全目录名；`verify` / `mcp-context` / `mcp-server` 读取该字段，`sync` 按它同步 IDE 运行时镜像（先以官方 pack 为基线，再叠加自定义 pack 中的覆盖目录，确保部分覆盖的模板与技能在四端 IDE 镜像中保持完整相对链接）。
- 若 `pack` 指向的目录不存在（`init --pack` 或 `sync` 时），会给出明确报错。
- 完整规则/模板/技能编写规范见 `docs/zh/creators/write-rules.md`、`docs/zh/creators/write-templates.md` 与 `docs/zh/creators/write-skills.md`。
