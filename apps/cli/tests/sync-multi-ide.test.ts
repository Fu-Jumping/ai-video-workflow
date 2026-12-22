import { createHash } from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { STEP_DIRS, SUPPORTED_IDES } from "../src/lib/constants.js";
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
    expect(await fs.pathExists(path.join(projectRoot, ".avw"))).toBe(false);
    expect(initialStatus.primaryIde).toBe("codex");
    expect(initialStatus.agentsMdExists).toBe(false);
    expect(initialStatus.sharedWorkspaceReady).toBe(false);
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
    expect(await fs.pathExists(path.join(realTarget, ".avw"))).toBe(false);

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
    expect(await fs.pathExists(path.join(realTarget, ".avw"))).toBe(false);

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
});
