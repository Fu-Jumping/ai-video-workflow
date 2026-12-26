import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import {
  addDeviation,
  applyAcceptedDeviations,
  DEVIATIONS_FILE,
  deviationScopeMatches,
  modeSuppressesIssue,
  normalizeDeviationShotId,
  readDeviations,
  removeDeviation,
  removeShotMode,
  setShotMode,
  setWorkflowMode,
  writeDeviations
} from "../src/lib/deviations.js";
import { createProject } from "../src/lib/init.js";
import { syncProject } from "../src/lib/sync.js";
import type { Ide } from "../src/lib/types.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "../../..");

async function createSyncedProject(root: string, ide: Ide = "codex"): Promise<string> {
  await createProject({
    targetRoot: root,
    projectName: "deviation-project",
    pack: "official-ai-video",
    ide,
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "deviation-project");
  await syncProject({ repoRoot, projectRoot, ide, pack: "official-ai-video" });
  return projectRoot;
}

const missingCharacterRelPath = "02_世界设定/角色/测试角色/00_测试角色.md";

async function seedMissingCharacterTriView(projectRoot: string): Promise<void> {
  const filePath = path.join(projectRoot, ...missingCharacterRelPath.split("/"));
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(
    filePath,
    [
      "# 测试角色",
      "",
      "- ID：chr-000000000000000000000009",
      "- 主角色：是",
      "- 外观特征：测试"
    ].join("\n"),
    "utf8"
  );
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => fs.remove(root)));
  tempRoots.length = 0;
});

describe("workflow deviation registry", () => {
  test("registered deviation suppresses matching issue by default and strict mode reports it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-accept-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);
    await seedMissingCharacterTriView(projectRoot);

    const before = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(before.ok).toBe(false);
    expect(before.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-character-triview" })])
    );

    await addDeviation(projectRoot, {
      rule: "missing-character-triview",
      scope: missingCharacterRelPath,
      reason: "scene-basis"
    });

    const accepted = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(accepted.ok).toBe(true);
    expect(accepted.acceptedDeviations).toHaveLength(1);
    expect(accepted.acceptedDeviations?.[0]?.code).toBe("missing-character-triview");

    const strict = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-character-triview" })])
    );
    expect(strict.acceptedDeviations).toBeUndefined();
  });

  test("scope mismatch does not suppress an issue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-scope-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);
    await seedMissingCharacterTriView(projectRoot);

    await addDeviation(projectRoot, {
      rule: "missing-character-triview",
      scope: "02_世界设定/场景/测试场景/00_测试场景.md",
      reason: "wrong file"
    });

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.ok).toBe(false);
    expect(result.acceptedDeviations).toBeUndefined();
  });

  test("add/list/remove round-trips a deviation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-crud-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);

    await addDeviation(projectRoot, {
      rule: "missing-scene-reference-image",
      scope: "02_世界设定/场景/大漠/00_大漠.md#大漠",
      reason: "scene-basis"
    });

    const listed = await readDeviations(projectRoot);
    expect(listed.deviations).toHaveLength(1);
    expect(listed.deviations[0]).toMatchObject({
      rule: "missing-scene-reference-image",
      scope: "02_世界设定/场景/大漠/00_大漠.md#大漠"
    });

    await removeDeviation(projectRoot, "missing-scene-reference-image", "02_世界设定/场景/大漠/00_大漠.md#大漠");
    const afterRemove = await readDeviations(projectRoot);
    expect(afterRemove.deviations).toHaveLength(0);
  });

  test("global scene-basis mode suppresses asset errors by default and strict reports them", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-mode-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);
    await seedMissingCharacterTriView(projectRoot);

    await setWorkflowMode(projectRoot, "scene-basis");

    const accepted = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(accepted.ok).toBe(true);
    expect(accepted.acceptedDeviations).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-character-triview" })])
    );

    const strict = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-character-triview" })])
    );
  });

  test("setShotMode persists a per-shot mode and modeSuppressesIssue matches expected codes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-shot-mode-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);

    await setShotMode(projectRoot, "shot-002", "minimal-video", "不建关键帧");
    const listed = await readDeviations(projectRoot);
    expect(listed.shots).toEqual([
      expect.objectContaining({ id: "shot-002", mode: "minimal-video", reason: "不建关键帧" })
    ]);

    expect(modeSuppressesIssue("minimal-video", "invalid-keyframe-mapping")).toBe(true);
    expect(modeSuppressesIssue("minimal-video", "missing-character-triview")).toBe(false);
    expect(modeSuppressesIssue("scene-basis", "missing-character-triview")).toBe(true);
  });

  test("U-005: deviations read/write blocks symlinked projectRoot and symlinked deviations.yaml, and writes atomically", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-u005-"));
    tempRoots.push(root);
    const realProject = path.join(root, "real-project");
    const linkedProject = path.join(root, "linked-project");
    await fs.ensureDir(realProject);
    await fs.symlink(realProject, linkedProject, process.platform === "win32" ? "junction" : "dir");

    await expect(
      writeDeviations(linkedProject, [{ rule: "missing-character-triview" }])
    ).rejects.toThrow(/non-symlink directory/iu);
    await expect(
      addDeviation(linkedProject, { rule: "missing-character-triview", reason: "test" })
    ).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.pathExists(path.join(realProject, DEVIATIONS_FILE))).toBe(false);

    // Normal atomic write leaves no leftover .tmp files
    await addDeviation(realProject, { rule: "missing-character-triview", reason: "atomic-check" });
    const filesAfterWrite = await fs.readdir(realProject);
    expect(filesAfterWrite).toContain(DEVIATIONS_FILE);
    expect(filesAfterWrite.some((name) => name.endsWith(".tmp"))).toBe(false);
    await fs.remove(path.join(realProject, DEVIATIONS_FILE));

    // Symlinked deviations.yaml target must be rejected on both read and write without modifying external file
    const outsideDir = path.join(root, "outside");
    await fs.ensureDir(outsideDir);
    const outsideFile = path.join(outsideDir, "sentinel.yaml");
    await fs.writeFile(outsideFile, "mode: standard\ndeviations: []\nshots: []\n", "utf8");
    const deviationsPath = path.join(realProject, DEVIATIONS_FILE);

    let fileLinkCreated = false;
    try {
      await fs.symlink(outsideFile, deviationsPath, "file");
      fileLinkCreated = true;
    } catch {
      // Unprivileged Windows may restrict file symlinks; fall back to directory junction at deviations.yaml below.
    }
    if (fileLinkCreated) {
      const readRes = await readDeviations(realProject);
      expect(readRes.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "invalid-deviations-yaml" })])
      );
      await expect(
        writeDeviations(realProject, [{ rule: "missing-character-triview" }])
      ).rejects.toThrow(/符号链接/u);
      expect(await fs.readFile(outsideFile, "utf8")).toBe("mode: standard\ndeviations: []\nshots: []\n");
      await fs.remove(deviationsPath);
    }

    await fs.symlink(outsideDir, deviationsPath, process.platform === "win32" ? "junction" : "dir");
    const readJunctionRes = await readDeviations(realProject);
    expect(readJunctionRes.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-deviations-yaml" })])
    );
    await expect(
      writeDeviations(realProject, [{ rule: "missing-character-triview" }])
    ).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideDir)).toEqual(["sentinel.yaml"]);
  });

  test("U-024: removeDeviation matches unscoped strictly unless allScopes=true, normalizes scope paths and shot IDs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-deviation-u024-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root);

    await addDeviation(projectRoot, {
      rule: "missing-character-triview",
      scope: "02_世界设定/角色/测试角色/00_测试角色.md",
      reason: "scoped-1"
    });
    await addDeviation(projectRoot, {
      rule: "missing-character-triview",
      scope: "02_世界设定/角色/配角/00_配角.md",
      reason: "scoped-2"
    });
    // 等效路径（带 ./ 前缀与尾斜杠）去重生效
    await expect(
      addDeviation(projectRoot, {
        rule: "missing-character-triview",
        scope: "./02_世界设定/角色/测试角色/00_测试角色.md/",
        reason: "dup"
      })
    ).rejects.toThrow(/already exists/iu);

    // 不带 scope 删除时，尚无全局条目：必须报错且绝不误删带 scope 的记录
    await expect(removeDeviation(projectRoot, "missing-character-triview")).rejects.toThrow(/Deviation not found/iu);
    expect((await readDeviations(projectRoot)).deviations).toHaveLength(2);

    // 增加一条全局无 scope 记录后，不带 scope 删除仅删全局那一条
    await addDeviation(projectRoot, { rule: "missing-character-triview", reason: "global" });
    expect((await readDeviations(projectRoot)).deviations).toHaveLength(3);
    await removeDeviation(projectRoot, "missing-character-triview");
    const afterGlobalRemove = await readDeviations(projectRoot);
    expect(afterGlobalRemove.deviations).toHaveLength(2);
    expect(afterGlobalRemove.deviations.every((item) => Boolean(item.scope))).toBe(true);

    // 显式 allScopes: true 才批量删除该规则下全部作用域记录（且不可同时传 scope）
    await expect(
      removeDeviation(projectRoot, "missing-character-triview", "02_世界设定/角色/配角/00_配角.md", { allScopes: true })
    ).rejects.toThrow(/Cannot combine/iu);
    await removeDeviation(projectRoot, "missing-character-triview", undefined, { allScopes: true });
    expect((await readDeviations(projectRoot)).deviations).toHaveLength(0);

    // Windows 大小写路径作用域匹配
    if (process.platform === "win32") {
      expect(deviationScopeMatches("Assets/Library/Ref.png", "assets/library/ref.png")).toBe(true);
    }

    // 镜头编号规范化（中文/大写/数字/后缀）与历史记录兼容
    expect(normalizeDeviationShotId("镜头-002")).toBe("shot-002");
    expect(normalizeDeviationShotId("SHOT-002")).toBe("shot-002");
    expect(normalizeDeviationShotId("2")).toBe("shot-002");
    expect(normalizeDeviationShotId("镜头 7a")).toBe("shot-007a");

    await setShotMode(projectRoot, "镜头-002", "minimal-video", "无关键帧");
    expect((await readDeviations(projectRoot)).shots).toEqual([
      expect.objectContaining({ id: "shot-002", mode: "minimal-video" })
    ]);
    await setShotMode(projectRoot, "SHOT-002", "scene-basis", "改模式去重");
    expect((await readDeviations(projectRoot)).shots).toEqual([
      expect.objectContaining({ id: "shot-002", mode: "scene-basis" })
    ]);

    // 历史未规范化的 SHOT-002 在 applyAcceptedDeviations 中仍能匹配 shot-002
    const suppressed = applyAcceptedDeviations(
      [{ code: "invalid-keyframe-mapping", message: "test", path: "03_分镜与镜头/镜头-002.md" }],
      [],
      false,
      "standard",
      [{ id: "SHOT-002", mode: "minimal-video" }],
      new Map([["03_分镜与镜头/镜头-002.md", "shot-002"]])
    );
    expect(suppressed.issues).toHaveLength(0);
    expect(suppressed.acceptedDeviations).toHaveLength(1);

    await removeShotMode(projectRoot, "镜头-002");
    expect((await readDeviations(projectRoot)).shots).toHaveLength(0);
  });
});
