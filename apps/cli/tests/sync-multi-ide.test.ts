import { createHash } from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  CORE_AGENT_SKILL_NAMES,
  EXTRA_HOST_POINTER_SPECS,
  MANAGED_HOST_POINTER_MARKER
} from "../src/lib/agent-workspace.js";
import { STEP_DIRS, SUPPORTED_IDES } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import {
  IDE_RUNTIME_REQUIREMENTS,
  inspectProjectIdeSyncStatus,
  syncProject,
  syncProjectIdes
} from "../src/lib/sync.js";
import type { Ide } from "../src/lib/types.js";
import { IDE_RUNTIME_REQUIREMENTS as VERIFY_IDE_RUNTIME_REQUIREMENTS, verifyProject } from "../src/lib/verify.js";

const repoRoot = path.resolve(__dirname, "../../..");
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedWorkflowProject(projectRoot: string, ide: Ide = "codex"): Promise<void> {
  await fs.ensureDir(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "projectName: 多宿主测试片",
      "pack: official-ai-video",
      `ide: ${ide}`,
      'aspect_ratio: "21:9"',
      "fps: 30",
      "platforms:",
      "  image:",
      "    default: openai",
      "  video:",
      "    default: seedance",
      "    max_shot_seconds: 12",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "  profile: agile",
      "  keyframe_mode: on_demand",
      "content:",
      "  format_version: 1",
      "libtv:",
      "  image_model: lib-image-2.6-s",
      "  video_model: star-video2.5"
    ].join("\n") + "\n",
    "utf8"
  );
  for (const stepDir of STEP_DIRS) {
    await fs.ensureDir(path.join(projectRoot, stepDir));
  }
}

async function fingerprintTree(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result.set(`${rel}/`, "dir");
        await walk(full);
      } else {
        const buf = await fs.readFile(full);
        const stat = await fs.stat(full);
        const sha = createHash("sha256").update(buf).digest("hex");
        result.set(rel, `${stat.size}:${stat.mtimeMs}:${sha}`);
      }
    }
  };
  await walk(root);
  return result;
}

describe("multi-host IDE sync inspection and batch sync", () => {
  test("shares a single IDE_RUNTIME_REQUIREMENTS source between sync.ts and verify.ts", () => {
    expect(IDE_RUNTIME_REQUIREMENTS).toBe(VERIFY_IDE_RUNTIME_REQUIREMENTS);
    for (const ide of SUPPORTED_IDES) {
      expect(IDE_RUNTIME_REQUIREMENTS[ide].length).toBeGreaterThan(0);
    }
  });

  test("inspectProjectIdeSyncStatus is strictly read-only and accurately reports missing and present mirrors", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-inspect-ide-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");

    const before = await fingerprintTree(projectRoot);
    const initialStatus = await inspectProjectIdeSyncStatus(projectRoot, "codex");
    const after = await fingerprintTree(projectRoot);

    expect(after).toEqual(before);
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(false);
    expect(initialStatus.primaryIde).toBe("codex");
    expect(initialStatus.agentsMdExists).toBe(false);
    expect(initialStatus.sharedWorkspaceReady).toBe(false);
    expect(initialStatus.agentSkillsReady).toBe(false);
    expect(initialStatus.extraHostPointersReady).toBe(false);
    expect(initialStatus.ides).toHaveLength(SUPPORTED_IDES.length);
    for (const item of initialStatus.ides) {
      expect(item.synced).toBe(false);
      expect(item.presentCount).toBe(0);
      expect(item.missingRelPaths).toHaveLength(item.requiredCount);
      expect(item.isPrimary).toBe(item.ide === "codex");
    }

    // 同步单个 codex 后再做只读探测，确认准确区分已同步与未同步宿主
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    const afterSingleSyncBeforeProbe = await fingerprintTree(projectRoot);
    const partialStatus = await inspectProjectIdeSyncStatus(projectRoot, "codex");
    expect(await fingerprintTree(projectRoot)).toEqual(afterSingleSyncBeforeProbe);

    expect(partialStatus.agentsMdExists).toBe(true);
    expect(partialStatus.sharedWorkspaceReady).toBe(true);
    expect(partialStatus.agentSkillsReady).toBe(true);
    expect(partialStatus.extraHostPointersReady).toBe(true);
    const byIde = new Map(partialStatus.ides.map((item) => [item.ide, item]));
    expect(byIde.get("codex")).toMatchObject({
      synced: true,
      isPrimary: true,
      missingRelPaths: [],
      presentCount: IDE_RUNTIME_REQUIREMENTS.codex.length,
      requiredCount: IDE_RUNTIME_REQUIREMENTS.codex.length
    });
    expect(byIde.get("cursor")?.synced).toBe(false);
    expect(byIde.get("claude-code")?.synced).toBe(false);
    expect(byIde.get("trae")?.synced).toBe(false);
    // trae 依赖的 AGENTS.md 已因共享工作区生成，其余 4 个 .trae/ 文件缺失
    expect(byIde.get("trae")?.presentCount).toBe(1);
  });

  test("syncProjectIdes syncs all 4 IDEs to coexist cleanly and updates primary ide without losing other config fields", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-multi-ide-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");

    const result = await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: ["cursor", "claude-code", "codex", "trae", "cursor"],
      primaryIde: "claude-code"
    });

    expect(result.syncedIdes).toEqual(["cursor", "claude-code", "codex", "trae"]);
    expect(result.primaryIde).toBe("claude-code");
    expect(result.configUpdated).toBe(true);
    expect(result.status.primaryIde).toBe("claude-code");
    expect(result.status.sharedWorkspaceReady).toBe(true);
    expect(result.status.agentsMdExists).toBe(true);
    expect(result.status.agentSkillsReady).toBe(true);
    expect(result.status.extraHostPointersReady).toBe(true);
    expect(result.status.ides.every((item) => item.synced)).toBe(true);
    expect(result.status.ides.find((item) => item.ide === "claude-code")?.isPrimary).toBe(true);

    // 校验 project.config.yaml 已更新主 IDE 且保留全部其余配置
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(issues).toEqual([]);
    expect(config).not.toBeNull();
    expect(config?.ide).toBe("claude-code");
    expect(config?.projectName).toBe("多宿主测试片");
    expect(config?.aspect_ratio).toBe("21:9");
    expect(config?.fps).toBe(30);
    expect(config?.workflow.profile).toBe("agile");
    expect(config?.workflow.keyframe_mode).toBe("on_demand");
    expect(config?.platforms.video.max_shot_seconds).toBe(12);
    expect(config?.libtv?.image_model).toBe("lib-image-2.6-s");
    expect(config?.libtv?.video_model).toBe("star-video2.5");

    // 4 宿主共存互不破坏：逐一验证无缺失运行镜像或共享工作区问题
    for (const ide of SUPPORTED_IDES) {
      const verifyResult = await verifyProject({
        projectRoot,
        ide,
        pack: "official-ai-video"
      });
      const runtimeIssues = verifyResult.issues.filter(
        (issue) =>
          issue.code === "missing-ide-runtime" ||
          issue.code === "missing-shared-agent-entry" ||
          issue.code === "missing-shared-agent-doc" ||
          issue.code === "agent-runtime-conflict"
      );
      expect(runtimeIssues).toEqual([]);
    }
  });

  test("syncProjectIdes is idempotent, supports switching already-synced primaryIde, and validates inputs", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-multi-ide-idem-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");

    // 指定 cursor 同步列表但主 IDE 设为未同步的 claude-code：自动补齐同步 claude-code
    const first = await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: ["cursor"],
      primaryIde: "claude-code"
    });
    expect(first.syncedIdes).toEqual(["cursor", "claude-code"]);
    expect(first.configUpdated).toBe(true);
    expect(first.status.ides.find((item) => item.ide === "cursor")?.synced).toBe(true);
    expect(first.status.ides.find((item) => item.ide === "claude-code")?.synced).toBe(true);

    // 重复调用相同参数：幂等且不重写配置
    const second = await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: ["cursor", "claude-code"],
      primaryIde: "claude-code"
    });
    expect(second.configUpdated).toBe(false);
    expect(second.primaryIde).toBe("claude-code");

    // 仅切换主 IDE 到已同步的 cursor（空 ides 列表）：无需重复同步，直接更新配置
    const switched = await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: [],
      primaryIde: "cursor"
    });
    expect(switched.syncedIdes).toEqual([]);
    expect(switched.configUpdated).toBe(true);
    expect(switched.primaryIde).toBe("cursor");
    expect((await readProjectConfig(projectRoot)).config?.ide).toBe("cursor");

    // 非法输入校验
    await expect(syncProjectIdes({ repoRoot, projectRoot, ides: [] })).rejects.toThrow(/at least one/iu);
    await expect(
      syncProjectIdes({ repoRoot, projectRoot, ides: ["unknown-ide" as Ide] })
    ).rejects.toThrow(/Unsupported IDE/iu);
  });

  test("P2-6: syncProjectIdes rejects symlink, file, or missing projectRoot before acquiring write lock", async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "avw-multi-ide-symlink-"));
    tempRoots.push(sandbox);

    const realTarget = path.join(sandbox, "real-project");
    await seedWorkflowProject(realTarget, "codex");
    expect(await fs.pathExists(path.join(realTarget, ".cranefilm"))).toBe(false);

    // 符号链接（Windows 用 junction 无需管理员权限，POSIX 用 dir symlink）必须在加写锁前被拒且目标目录零写入
    const linkPath = path.join(sandbox, "symlink-project");
    await fs.symlink(realTarget, linkPath, process.platform === "win32" ? "junction" : "dir");
    await expect(
      syncProjectIdes({
        repoRoot,
        projectRoot: linkPath,
        ides: ["cursor"]
      })
    ).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.pathExists(path.join(realTarget, ".cranefilm"))).toBe(false);

    // 普通文件与不存在路径也在加写锁前被拒
    const filePath = path.join(sandbox, "not-a-dir.txt");
    await fs.writeFile(filePath, "hello\n", "utf8");
    await expect(
      syncProjectIdes({
        repoRoot,
        projectRoot: filePath,
        ides: ["cursor"]
      })
    ).rejects.toThrow(/non-symlink directory/iu);

    const missingPath = path.join(sandbox, "does-not-exist");
    await expect(
      syncProjectIdes({
        repoRoot,
        projectRoot: missingPath,
        ides: ["cursor"]
      })
    ).rejects.toThrow(/does not exist/iu);
  });

  test("Phase 4A: syncProject generates .agents/skills (all 9 pack skills) + 4 host pointers, preserves custom files/skills, updates .gitignore, and passes full verifyProject", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-phase4a-open-std-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");

    // 预置用户自定义的 .agents/skills 自定义技能、以及无托管标记的 GEMINI.md / .windsurfrules
    const customSkillFile = path.join(projectRoot, ".agents", "skills", "my-custom-skill", "SKILL.md");
    await fs.ensureDir(path.dirname(customSkillFile));
    await fs.writeFile(customSkillFile, "# My Custom Skill\n\nKeep me intact.\n", "utf8");

    const customGeminiPath = path.join(projectRoot, "GEMINI.md");
    const customWindsurfPath = path.join(projectRoot, ".windsurfrules");
    await fs.writeFile(customGeminiPath, "# User Custom Gemini Rules\n\nDo not overwrite me.\n", "utf8");
    await fs.writeFile(customWindsurfPath, "# User Custom Windsurf Rules\n\nKeep custom rules.\n", "utf8");

    // 预置旧版含托管标记的 .clinerules，验证托管文件会被自动更新
    const managedClinePath = path.join(projectRoot, ".clinerules");
    await fs.writeFile(managedClinePath, `${MANAGED_HOST_POINTER_MARKER}\n# Outdated Cline Pointer\n`, "utf8");

    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    // 1. 全部 9 份 pack 技能同步至 .agents/skills/，同时保留用户自建技能
    expect(CORE_AGENT_SKILL_NAMES).toHaveLength(9);
    for (const skillName of CORE_AGENT_SKILL_NAMES) {
      const skillPath = path.join(projectRoot, ".agents", "skills", skillName, "SKILL.md");
      expect(await fs.pathExists(skillPath), `missing .agents/skills/${skillName}/SKILL.md`).toBe(true);
    }
    expect(await fs.readFile(customSkillFile, "utf8")).toBe("# My Custom Skill\n\nKeep me intact.\n");

    // 2. 4 份轻量宿主引导指针均存在；无托管标记的用户文件未被覆盖；有托管标记与新建文件均写入最新指针内容
    expect(EXTRA_HOST_POINTER_SPECS).toHaveLength(4);
    expect(await fs.readFile(customGeminiPath, "utf8")).toBe("# User Custom Gemini Rules\n\nDo not overwrite me.\n");
    expect(await fs.readFile(customWindsurfPath, "utf8")).toBe("# User Custom Windsurf Rules\n\nKeep custom rules.\n");

    const updatedCline = await fs.readFile(managedClinePath, "utf8");
    expect(updatedCline).toContain(MANAGED_HOST_POINTER_MARKER);
    expect(updatedCline).toContain("[AGENTS.md](AGENTS.md)");
    expect(updatedCline).toContain("[.agents/skills/](.agents/skills/)");
    expect(updatedCline).toContain("[文档/智能体工作区/入口说明.md](文档/智能体工作区/入口说明.md)");
    expect(updatedCline).toContain("[文档/智能体工作区/边界与交接.md](文档/智能体工作区/边界与交接.md)");

    const copilotPath = path.join(projectRoot, ".github", "copilot-instructions.md");
    expect(await fs.pathExists(copilotPath)).toBe(true);
    const copilotContent = await fs.readFile(copilotPath, "utf8");
    expect(copilotContent).toContain(MANAGED_HOST_POINTER_MARKER);
    expect(copilotContent).toContain("[AGENTS.md](../AGENTS.md)");
    expect(copilotContent).toContain("[.agents/skills/](../.agents/skills/)");
    expect(copilotContent).toContain("[文档/智能体工作区/入口说明.md](../文档/智能体工作区/入口说明.md)");
    expect(copilotContent).toContain("[文档/智能体工作区/边界与交接.md](../文档/智能体工作区/边界与交接.md)");

    // 3. .gitignore 包含 .agents/ 与 4 份轻量入口路径，但不宽泛忽略整个 .github/
    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    const gitignoreLines = new Set(gitignore.split(/\r?\n/u).map((line) => line.trim()));
    expect(gitignoreLines.has(".agents/")).toBe(true);
    expect(gitignoreLines.has("GEMINI.md")).toBe(true);
    expect(gitignoreLines.has(".windsurfrules")).toBe(true);
    expect(gitignoreLines.has(".clinerules")).toBe(true);
    expect(gitignoreLines.has(".github/copilot-instructions.md")).toBe(true);
    expect(gitignoreLines.has(".github/")).toBe(false);

    // 4. 在一个真实 createProject 初始化的纯净项目中运行 syncProject + verifyProject（含 .github/copilot-instructions.md 与 .agents/），零死链、零冲突、零嵌套误报
    const cleanParent = await fs.mkdtemp(path.join(os.tmpdir(), "avw-phase4a-verify-"));
    tempRoots.push(cleanParent);
    const cleanRoot = await createProject({
      targetRoot: cleanParent,
      projectName: "phase4a-verify-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "midjourney",
      videoPlatform: "seedance",
      startFrom: "script"
    });

    await syncProject({ repoRoot, projectRoot: cleanRoot, ide: "codex", pack: "official-ai-video" });
    // 在 .agents/ 内放一份假 project.config.yaml，验证 verifyNestedProjects 显式跳过 .agents
    const nestedFixture = path.join(cleanRoot, ".agents", "sandbox-nested", "project.config.yaml");
    await fs.ensureDir(path.dirname(nestedFixture));
    await fs.writeFile(nestedFixture, "pack: official-ai-video\n", "utf8");

    const geminiContent = await fs.readFile(path.join(cleanRoot, "GEMINI.md"), "utf8");
    expect(geminiContent).toContain(MANAGED_HOST_POINTER_MARKER);
    expect(geminiContent).toContain("[AGENTS.md](AGENTS.md)");

    const verification = await verifyProject({
      projectRoot: cleanRoot,
      ide: "codex",
      pack: "official-ai-video"
    });
    expect(verification.issues).toEqual([]);
    expect(verification.ok).toBe(true);
  });

  test("P1-1 & P2-5 回归：verify 跳过 .agents/skills/custom；BOM 托管标记/正文提及不误覆、pack 技能清理陈旧文件不碰自定义技能、syncProjectIdes 缺技能或指针时触发修复", async () => {
    const cleanParent = await fs.mkdtemp(path.join(os.tmpdir(), "avw-p1p2-sync-verify-"));
    tempRoots.push(cleanParent);
    const projectRoot = await createProject({
      targetRoot: cleanParent,
      projectName: "sync-verify-hardening",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });

    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    // P1-1: 用户在 .agents/skills/custom/SKILL.md 中写入坏相对链接、示例盘符路径与敏感词样本文本，verify 不误拦
    const customSkillMd = path.join(projectRoot, ".agents", "skills", "custom", "SKILL.md");
    const sampleAbsPath = ["C:", "Users", "example", "notes.md"].join("\\");
    await fs.ensureDir(path.dirname(customSkillMd));
    await fs.writeFile(
      customSkillMd,
      [
        "# Custom Third-Party Skill",
        "",
        `参考示例：[缺失文件](./does-not-exist.md) 与路径 ${sampleAbsPath}。`,
        "示例字段：token: demo_placeholder_only",
        ""
      ].join("\n"),
      "utf8"
    );
    const verifyRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);

    // P2-5 (a): 仅在正文提及 MANAGED_HOST_POINTER_MARKER（非文件首部）的用户自定义文件不得被覆盖
    const customGemini = path.join(projectRoot, "GEMINI.md");
    const userGeminiBody = `# My Custom Gemini Guide\n\n说明：受管文件会带 ${MANAGED_HOST_POINTER_MARKER} 标记。\n`;
    await fs.writeFile(customGemini, userGeminiBody, "utf8");

    // P2-5 (b): 带 UTF-8 BOM 的受管 .clinerules 仍被识别并原子更新
    const managedCline = path.join(projectRoot, ".clinerules");
    await fs.writeFile(managedCline, `\uFEFF  ${MANAGED_HOST_POINTER_MARKER}\n# Old BOM Pointer\n`, "utf8");

    // P2-5 (c): pack 技能目录内残留陈旧文件应被清理，但用户自建 .agents/skills/custom 保持原样不动
    const stalePackFile = path.join(projectRoot, ".agents", "skills", "film-workflow", "obsolete-stale.md");
    await fs.writeFile(stalePackFile, "# Stale File\n", "utf8");

    const syncWithCustom = await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(syncWithCustom.skippedCustomHostPointers).toContain("GEMINI.md");

    expect(await fs.readFile(customGemini, "utf8")).toBe(userGeminiBody);
    expect(await fs.readFile(managedCline, "utf8")).toContain("[AGENTS.md](AGENTS.md)");
    expect(await fs.pathExists(stalePackFile)).toBe(false);
    expect(await fs.pathExists(customSkillMd)).toBe(true);

    // P2-5 (d): 当 .agents/skills/ 或轻量引导指针缺失时，即使主 IDE 已同步且 ides=[]，syncProjectIdes 仍触发同步修复
    await fs.remove(path.join(projectRoot, ".agents", "skills", "film-workflow"));
    await fs.remove(path.join(projectRoot, ".windsurfrules"));
    const beforeRepair = await inspectProjectIdeSyncStatus(projectRoot, "codex");
    expect(beforeRepair.agentSkillsReady).toBe(false);
    expect(beforeRepair.extraHostPointersReady).toBe(false);

    const repaired = await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: [],
      primaryIde: "codex"
    });
    expect(repaired.syncedIdes).toEqual(["codex"]);
    expect(repaired.skippedCustomHostPointers).toContain("GEMINI.md");
    expect(repaired.status.agentSkillsReady).toBe(true);
    expect(repaired.status.extraHostPointersReady).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, ".agents", "skills", "film-workflow", "SKILL.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, ".windsurfrules"))).toBe(true);
  });

  test("U-025: 4 IDE mirrors prune stale pack files while preserving user custom skills and writing gitignore/rules atomically", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-sync-u025-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");

    await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: ["codex", "cursor", "claude-code", "trae"]
    });

    // 在 4 家 IDE 托管镜像子目录中植入陈旧文件，同时在各自 skills/ 中植入用户自建非 pack 技能
    const staleMirrorFiles = [
      path.join(projectRoot, ".codex", "cranefilm", "templates", "obsolete-v0.md"),
      path.join(projectRoot, ".codex", "skills", "film-workflow", "obsolete-skill-file.md"),
      path.join(projectRoot, ".cursor", "cranefilm", "workflow", "obsolete-v0.md"),
      path.join(projectRoot, ".claude", "cranefilm", "templates", "obsolete-v0.md"),
      path.join(projectRoot, ".trae", "specs", "cranefilm", "obsolete-spec.md"),
      path.join(projectRoot, ".trae", "documents", "cranefilm", "templates", "obsolete-v0.md")
    ];
    for (const staleFile of staleMirrorFiles) {
      await fs.outputFile(staleFile, "# obsolete\n", "utf8");
    }

    const customUserSkills = [
      path.join(projectRoot, ".codex", "skills", "my-custom-skill", "SKILL.md"),
      path.join(projectRoot, ".cursor", "skills", "my-custom-skill", "SKILL.md"),
      path.join(projectRoot, ".claude", "skills", "my-custom-skill", "SKILL.md"),
      path.join(projectRoot, ".trae", "skills", "my-custom-skill", "SKILL.md")
    ];
    for (const customSkill of customUserSkills) {
      await fs.outputFile(customSkill, "# My Custom Skill\n", "utf8");
    }

    await syncProjectIdes({
      repoRoot,
      projectRoot,
      ides: ["codex", "cursor", "claude-code", "trae"]
    });

    for (const staleFile of staleMirrorFiles) {
      expect(await fs.pathExists(staleFile)).toBe(false);
    }
    for (const customSkill of customUserSkills) {
      expect(await fs.readFile(customSkill, "utf8")).toBe("# My Custom Skill\n");
    }
    // 原子写后不应残留任何 .tmp 临时文件
    const rootEntries = await fs.readdir(projectRoot);
    expect(rootEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});
