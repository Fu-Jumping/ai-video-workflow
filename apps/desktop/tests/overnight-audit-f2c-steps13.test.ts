import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const assembleMockState = vi.hoisted(() => ({
  failNextNonDryRun: false,
}));

vi.mock("cranefilm/lib/content-assemble", async (importOriginal) => {
  const actual = await importOriginal<typeof import("cranefilm/lib/content-assemble")>();
  return {
    ...actual,
    assembleContentTree: async (
      projectRoot: string,
      options?: Parameters<typeof actual.assembleContentTree>[1],
    ) => {
      if (assembleMockState.failNextNonDryRun && options?.dryRun !== true) {
        assembleMockState.failNextNonDryRun = false;
        return {
          ok: false,
          mode: "content-tree",
          changes: [],
          issues: [],
          writeFailures: [
            {
              relPath: "05_视频生成/00_视频发片提示词总单.md",
              message: "simulated post-write assemble failure",
            },
          ],
        };
      }
      return actual.assembleContentTree(projectRoot, options);
    },
  };
});

import { assembleContentTree, loadMaterialIndex } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  candidateMediaDirectory,
  readMediaRecord,
  videoPurpose,
  writeMediaRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { settingMediaIdentity } from "cranefilm/lib/setting-media";
import { parseYaml, stringifyYaml } from "cranefilm/lib/yaml";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import {
  computeShotUpstreamSourceHash,
  readCascadeImpacts,
  syncShotReferenceOrder,
} from "../src/service/project/cascade-engine.js";
import {
  analyzePlanningImpact,
  createPlanningItem,
  PlanningServiceError,
  resolvePlanningConflict,
  savePlanningDocument,
} from "../src/service/project/planning-service.js";
import { acknowledgeRecheck, buildFilteredRecheckMap } from "../src/service/project/recheck.js";
import {
  addStep2SettingVariant,
  createStep2SettingEntity,
  saveStep2SettingEntity,
} from "../src/service/project/setting-entities-service.js";
import { commitSettingGenerationStub, type SettingGenerationPlan } from "../src/service/project/setting-media.js";
import {
  applySettingRename,
  previewSettingRename,
  restoreSettingRenameSnapshot,
  SettingRenameError,
} from "../src/service/project/setting-rename.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import {
  resolveDanglingSettingRef,
  saveStoryboard,
  StoryboardEditError,
  updateShotSettingRef,
} from "../src/service/project/storyboard-write.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { buildStructureFilePlan } from "../src/service/project/structure-file-plan.js";
import { previewStructureEdit } from "../src/service/project/structure-impact.js";
import { readStructureSnapshot, structureHash } from "../src/service/project/structure-model.js";
import { pendingStructureRechecks } from "../src/service/project/structure-recheck.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";

const fixtures: HealthCheckFixture[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) fixtures.pop()!.cleanup();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function seedSingleFileShotProject(name: string): Promise<string> {
  const parentDir = await mkdtemp(path.join(tmpdir(), `f2c-single-${name}-`));
  tempDirs.push(parentDir);
  const projectRoot = await createProject({
    targetRoot: parentDir,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    profile: "agile",
  });
  const cfgPath = path.join(projectRoot, "project.config.yaml");
  await writeFile(
    cfgPath,
    (await readFile(cfgPath, "utf8")).replace("profile: agile", "profile: agile\n  single_file_shot: true"),
    "utf8",
  );
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  await mkdir(groupDir, { recursive: true });
  await writeFile(path.join(sceneDir, "00_场总览.md"), "# 场 001：茶馆\n", "utf8");
  await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组 001：入店\n", "utf8");
  await writeFile(
    path.join(groupDir, "镜头-001_甲.md"),
    [
      "# 镜头 001：甲",
      "",
      "- 观看顺序：1",
      "- 目标时长：8秒",
      "",
      "## 一、分镜段落",
      "",
      "### 分镜 01：源第一段",
      "",
      "- 对应分镜：分镜 1",
      "- 画面与动作：SRC_SEG1_UNIQUE_ACTION",
      "- 分镜时长：4 秒",
      "```text",
      "镜头1：源第一段画面。",
      "```",
      "",
      "### 分镜 02：源第二段",
      "",
      "- 对应分镜：分镜 2",
      "- 画面与动作：SRC_SEG2_UNIQUE_ACTION",
      "- 分镜时长：4 秒",
      "```text",
      "镜头2：源第二段独有画面。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(groupDir, "镜头-002_乙.md"),
    [
      "# 镜头 002：乙",
      "",
      "- 观看顺序：2",
      "- 目标时长：8秒",
      "",
      "## 一、分镜段落",
      "",
      "### 分镜 01：目标第一段",
      "",
      "- 对应分镜：分镜 1",
      "- 画面与动作：DST_SEG1_ORIGINAL_ACTION",
      "- 分镜时长：4 秒",
      "```text",
      "镜头1：目标第一段画面。",
      "```",
      "",
      "### 分镜 02：目标第二段",
      "",
      "- 对应分镜：分镜 2",
      "- 画面与动作：DST_SEG2_ORIGINAL_ACTION",
      "- 分镜时长：4 秒",
      "```text",
      "镜头2：目标第二段原始画面。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return projectRoot;
}

describe("F2c Steps 1-3, Rename & Structure regression suite", () => {
  it("01: 单文件镜头跨镜移动分镜时保留源段落正文而不偷取目标段落或清成占位文本", async () => {
    const projectRoot = await seedSingleFileShotProject("move-body");
    const snapshot = await readStructureSnapshot(projectRoot);
    const shot1 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-001"))!;
    const shot2 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-002"))!;
    const srcSeg2 = snapshot.nodes.find((n) => n.kind === "storyboard" && n.parentId === shot1.id && n.position === 2)!;

    const ops = [{ type: "move" as const, nodeId: srcSeg2.id, targetParentId: shot2.id, position: 2 }];
    const preview = await previewStructureEdit(projectRoot, ops);
    const plan = await buildStructureFilePlan(projectRoot, preview, ops, new Map());
    const dstChange = plan.find((item) => item.relPath === shot2.relPath);
    expect(dstChange?.after).toBeDefined();
    expect(dstChange!.after!).toContain("SRC_SEG2_UNIQUE_ACTION");
    expect(dstChange!.after!).toContain("DST_SEG2_ORIGINAL_ACTION");
    expect(dstChange!.after!).not.toContain("待补充本段画面与动作");
  });

  it("02: 单文件镜头多段结构化保存支持同时修改镜头名与多段正文", async () => {
    const projectRoot = await seedSingleFileShotProject("save-single");
    const source = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots.find((entry) => entry.shotId === "shot-001")!;
    expect(shot.segments).toHaveLength(2);

    const saved = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: {
        summarySha256: shot.summarySha256,
        segments: shot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })),
      },
      shot: { name: "甲新标题" },
      segments: [
        { relPath: shot.segments[0]!.relPath, fields: { action: "更新后的第一段动作", durationSeconds: 5 } },
        { relPath: shot.segments[1]!.relPath, fields: { action: "更新后的第二段动作", durationSeconds: 6 } },
      ],
    });
    expect(saved.receipt.status, saved.receipt.error).toBe("success");
    expect(saved.receipt.files).toHaveLength(1);
    const content = await readFile(path.join(projectRoot, shot.summaryRelPath), "utf8");
    expect(content).toContain("# 镜头 001：甲新标题");
    expect(content).toContain("- 画面与动作：更新后的第一段动作");
    expect(content).toContain("- 画面与动作：更新后的第二段动作");
    expect(content).toContain("- 分镜时长：5 秒");
    expect(content).toContain("- 分镜时长：6 秒");
  });

  it("02b: 单文件镜头按分镜编号部分保存只改目标段，缺少/冲突/重复标识时拒绝写入", async () => {
    const projectRoot = await seedSingleFileShotProject("save-single-partial");
    const source = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots.find((entry) => entry.shotId === "shot-001")!;
    expect(shot.segments).toHaveLength(2);
    const seg1OriginalAction = shot.segments[0]!.fields.action;
    const baseline = {
      summarySha256: shot.summarySha256,
      segments: shot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })),
    };

    // 1. 仅传第 2 段且缺少显式标识 -> storyboard-invalid，不得误覆写第 1 段
    const missingIdErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [{ relPath: shot.segments[1]!.relPath, fields: { action: "不应覆盖第一段" } }],
    }).catch((err: unknown) => err);
    expect(missingIdErr).toBeInstanceOf(StoryboardEditError);
    expect((missingIdErr as StoryboardEditError).code).toBe("storyboard-invalid");

    // 2. 分镜编号与分镜标识不一致 / 重复目标 -> storyboard-invalid
    const tree = await import("cranefilm/lib/content-tree").then((m) => m.buildContentTree(projectRoot));
    const treeShot = tree.shots.find((entry) => entry.shotId === "shot-001")!;
    const mismatchErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [{
        relPath: shot.segments[1]!.relPath,
        storyboardId: treeShot.storyboards[0]!.document.storyboardId,
        storyboardNumber: 2,
        fields: { action: "不应写入" },
      }],
    }).catch((err: unknown) => err);
    expect(mismatchErr).toBeInstanceOf(StoryboardEditError);
    expect((mismatchErr as StoryboardEditError).code).toBe("storyboard-invalid");

    const dupErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [
        { relPath: shot.segments[1]!.relPath, storyboardNumber: 2, fields: { action: "甲" } },
        { relPath: shot.segments[1]!.relPath, storyboardNumber: 2, fields: { action: "乙" } },
      ],
    }).catch((err: unknown) => err);
    expect(dupErr).toBeInstanceOf(StoryboardEditError);
    expect((dupErr as StoryboardEditError).code).toBe("storyboard-invalid");

    // 3. 仅传 storyboardNumber: 2 -> 只改第 2 段，第 1 段原封不动
    const saved = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [{
        relPath: shot.segments[1]!.relPath,
        storyboardNumber: 2,
        fields: { action: "仅更新第二段动作", durationSeconds: 8 },
      }],
    });
    expect(saved.receipt.status, saved.receipt.error).toBe("success");
    const refreshed = await createCliProjectDataSource(projectRoot);
    const updatedView = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const updatedShot = updatedView.scenes[0]!.groups[0]!.shots.find((entry) => entry.shotId === "shot-001")!;
    expect(updatedShot.segments[0]!.fields.action).toBe(seg1OriginalAction);
    expect(updatedShot.segments[1]!.fields.action).toBe("仅更新第二段动作");
    expect(updatedShot.segments[1]!.durationSeconds).toBe(8);
  });

  it("03: 存在 content-tree-pending 时结构恢复自检仍可通过并返回 rolled-back", async () => {
    const fixture = await createHealthCheckFixture("f2c-03");
    fixtures.push(fixture);
    const pendingShotDir = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
    await mkdir(pendingShotDir, { recursive: true });
    await writeFile(
      path.join(pendingShotDir, "00_镜头-002.md"),
      "# 镜头 002：空镜头\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 观看顺序：2\n",
      "utf8",
    );
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const editor = createStructureEditor(fixture.projectRoot);
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot1 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-001"))!;
    const prepared = await editor.prepare([{ type: "rename", nodeId: shot1.id, name: "临时改名" }]);
    const applied = await editor.apply({
      previewId: prepared.id,
      fingerprint: prepared.fingerprint,
      confirmationScope: prepared.confirmationScope,
    });
    expect(applied.status).toBe("success");

    const restored = await editor.restore({
      receiptId: applied.id,
      fingerprint: applied.fingerprint,
      confirmationScope: applied.confirmationScope,
    });
    expect(restored.status).toBe("rolled-back");
    expect(restored.restore?.status).toBe("success");
  });

  it("04: 保存主角色/主场景其他字段或显式引用时保留自定义三视图引用与场景图引用", async () => {
    const fixture = await createHealthCheckFixture("f2c-04");
    fixtures.push(fixture);
    const chr = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "老陈",
      isMain: true,
      overview: "初始概述",
    });
    const chrPath = path.join(fixture.projectRoot, chr.relPath);
    await writeFile(
      chrPath,
      (await readFile(chrPath, "utf8")).replace("@老陈三视图", "@老陈_雨夜三视图"),
      "utf8",
    );
    const savedOverview = await saveStep2SettingEntity(fixture.projectRoot, {
      entityId: chr.entityId,
      overview: "只改概述不改引用",
    });
    expect(savedOverview.sectionText).toContain("- 三视图引用：@老陈_雨夜三视图");

    const savedExplicit = await saveStep2SettingEntity(fixture.projectRoot, {
      entityId: chr.entityId,
      fields: [{ label: "三视图引用", value: "@老陈_特写三视图" }],
    });
    expect(savedExplicit.sectionText).toContain("- 三视图引用：@老陈_特写三视图");

    const scn = await createStep2SettingEntity(fixture.projectRoot, {
      category: "scene",
      name: "渡口",
      needsImage: true,
      overview: "初始场景",
    });
    const scnPath = path.join(fixture.projectRoot, scn.relPath);
    await writeFile(
      scnPath,
      (await readFile(scnPath, "utf8")).replace("@渡口场景图", "@渡口_夜雾场景图"),
      "utf8",
    );
    const savedScn = await saveStep2SettingEntity(fixture.projectRoot, {
      entityId: scn.entityId,
      overview: "只改场景概述",
    });
    expect(savedScn.sectionText).toContain("- 场景图引用：@渡口_夜雾场景图");
  });

  it("05: 通过软链接或目录联结打开项目时 Step 1 写入不再报 symlink-unsafe", async () => {
    const fixture = await createHealthCheckFixture("f2c-05");
    fixtures.push(fixture);
    const linkDir = path.join(fixture.tempRoot, "project-link");
    await symlink(fixture.projectRoot, linkDir, process.platform === "win32" ? "junction" : "dir");

    const created = await createPlanningItem(linkDir, {
      kind: "research",
      title: "联结测试材料",
      summary: "初始要点",
    });
    expect(created.relPath).toContain("联结测试材料.md");

    const saved = await savePlanningDocument(linkDir, {
      relPath: created.relPath,
      baseSha256: created.sha256,
      content: "# 联结测试材料\n\n已更新内容\n",
    });
    expect(saved.status).toBe("saved");

    if (saved.status === "saved") {
      await writeFile(path.join(fixture.projectRoot, created.relPath), "# 联结测试材料\n\n外部修改\n", "utf8");
      const conflict = await savePlanningDocument(linkDir, {
        relPath: created.relPath,
        baseSha256: saved.sha256,
        content: "# 联结测试材料\n\n草稿内容\n",
      });
      expect(conflict.status).toBe("conflict");
      if (conflict.status === "conflict") {
        const resolved = await resolvePlanningConflict(linkDir, {
          relPath: created.relPath,
          expectedDiskSha256: conflict.diskSha256,
          strategy: "merge",
          content: "# 联结测试材料\n\n合并后内容\n",
        });
        expect(resolved.status).toBe("resolved");
      }
    }
  });

  it("06: 改名正则支持左括号、方括号与英文标点后的 @角色三视图", async () => {
    const fixture = await createHealthCheckFixture("f2c-06");
    fixtures.push(fixture);
    const chr = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "老陈",
      isMain: true,
    });
    await addStep2SettingVariant(fixture.projectRoot, {
      parentId: chr.entityId,
      kind: "state",
      name: "默认",
      fields: [{ label: "状态参考图", value: "@老陈三视图（正侧背）" }],
    });
    const ovPath = path.join(fixture.projectRoot, ".cranefilm", "shot-overrides.json");
    await mkdir(path.dirname(ovPath), { recursive: true });
    await writeFile(
      ovPath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: {
          "shot-001": {
            video: {
              manualPrompt: "参考 @老陈三视图,镜头1 以及 @老陈三视图（雨夜）",
            },
          },
        },
      }, null, 2),
      "utf8",
    );
    const preview = await previewSettingRename(fixture.projectRoot, {
      entityId: chr.entityId,
      newName: "陈默",
    });
    const expectedFingerprints = Object.fromEntries(preview.files.map((file) => [file.relPath, file.beforeSha256]));
    await applySettingRename(fixture.projectRoot, {
      previewId: preview.previewId,
      expectedFingerprints,
    });
    const ovAfter = await readFile(ovPath, "utf8");
    expect(ovAfter).toContain("@陈默三视图,镜头1");
    expect(ovAfter).toContain("@陈默三视图（雨夜）");
    const step2After = await readFile(path.join(fixture.projectRoot, "02_世界设定", "角色", "陈默", "00_陈默.md"), "utf8");
    expect(step2After).toContain("@陈默三视图（正侧背）");
  });

  it("07: 新增分镜指定 position 时会顺延既有兄弟顺序并避免文件碰撞", async () => {
    const fixture = await createHealthCheckFixture("f2c-07");
    fixtures.push(fixture);
    const seg1Path = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const seg2Path = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-02.md");
    const seg1 = await readFile(seg1Path, "utf8");
    await writeFile(seg2Path, seg1.replaceAll("分镜-01", "分镜-02").replace("镜头1：", "镜头2："), "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot1 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-001"))!;
    const ops = [{
      type: "add" as const,
      parentId: shot1.id,
      kind: "storyboard" as const,
      id: "11111111-1111-4111-8111-111111111111",
      name: "插在开头的新分镜",
      position: 1,
    }];
    const preview = await previewStructureEdit(fixture.projectRoot, ops);
    const positions = preview.newSnapshot.nodes
      .filter((n) => n.kind === "storyboard" && n.parentId === shot1.id)
      .map((n) => n.position)
      .sort((a, b) => a - b);
    expect(positions).toEqual([1, 2, 3]);
    const plan = await buildStructureFilePlan(fixture.projectRoot, preview, ops, new Map());
    expect(plan.length).toBeGreaterThan(0);
  });

  it("08: 单文件镜头修复悬空引用与解绑设定时不产生重复写入或重复快照项", async () => {
    const projectRoot = await seedSingleFileShotProject("dedup-refs");
    const chr = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "老陈",
      isMain: true,
    });
    const danglingId = "prop-888888888888888888888888";
    const shotRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001_甲.md";
    const shotAbs = path.join(projectRoot, shotRel);
    const before = await readFile(shotAbs, "utf8");
    const injected = before
      .replace("SRC_SEG1_UNIQUE_ACTION", `[@老陈](ref:${chr.entityId}) 与 [@未知道具](ref:${danglingId})`)
      .replace("SRC_SEG2_UNIQUE_ACTION", `[@老陈](ref:${chr.entityId}) 与 [@未知道具](ref:${danglingId})`);
    await writeFile(shotAbs, injected, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const source = await createCliProjectDataSource(projectRoot);
    const stripped = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId: "shot-001",
      danglingRef: danglingId,
      action: "strip-ref",
    });
    expect(stripped.updatedFiles.filter((f) => f.relPath === shotRel)).toHaveLength(1);
    const danglingSnap = JSON.parse(await readFile(path.join(projectRoot, stripped.snapshotRelPath), "utf8")) as {
      files: Array<{ relPath: string }>;
    };
    expect(danglingSnap.files.filter((f) => f.relPath === shotRel)).toHaveLength(1);

    const unbound = await updateShotSettingRef(projectRoot, source.snapshot, {
      shotId: "shot-001",
      action: "unbind",
      entityId: chr.entityId,
    });
    expect(unbound.updatedFiles.filter((f) => f.relPath === shotRel)).toHaveLength(1);
    expect(unbound.snapshotRelPath).not.toBeNull();
    const unbindSnap = JSON.parse(await readFile(path.join(projectRoot, unbound.snapshotRelPath!), "utf8")) as {
      files: Array<{ relPath: string }>;
    };
    expect(unbindSnap.files.filter((f) => f.relPath === shotRel)).toHaveLength(1);
  });

  it("09: frames2video 模式下同步第 5 步参考顺序不会覆盖第 4 步关键帧参考顺序", async () => {
    const fixture = await createHealthCheckFixture("f2c-09");
    fixtures.push(fixture);
    const refA = path.join(fixture.projectRoot, "02_世界设定", "a.png");
    const refB = path.join(fixture.projectRoot, "02_世界设定", "b.png");
    await mkdir(path.dirname(refA), { recursive: true });
    const png = buildValidMockPngBuffer(4, 4);
    await writeFile(refA, png);
    await writeFile(refB, png);
    const slotA = { id: "a", path: "02_世界设定/a.png", sha256: sha256(png), title: "A", intent: "character" as const, strength: "balanced" as const };
    const slotB = { id: "b", path: "02_世界设定/b.png", sha256: sha256(png), title: "B", intent: "scene_mood" as const, strength: "balanced" as const };

    const ovPath = path.join(fixture.projectRoot, ".cranefilm", "shot-overrides.json");
    await mkdir(path.dirname(ovPath), { recursive: true });
    await writeFile(
      ovPath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: {
          "shot-001": {
            activeKeyframeId: "keyframe-01",
            keyframes: [{ id: "keyframe-01", no: "01", segmentNumber: 1, moment: "开场", referenceOrder: [slotA, slotB] }],
            video: { modeType: "frames2video", referenceOrder: [] },
          },
        },
      }, null, 2),
      "utf8",
    );

    const res = await syncShotReferenceOrder(fixture.projectRoot, "shot-001", "step5", [slotB]);
    expect(res.equalVisualReferenceOrder).toBe(false);
    expect(res.syncedSteps).toEqual(["step5"]);
    const after = JSON.parse(await readFile(ovPath, "utf8")) as {
      shots: Record<string, { keyframes?: Array<{ referenceOrder?: Array<{ id: string }> }> }>;
    };
    expect(after.shots["shot-001"]?.keyframes?.[0]?.referenceOrder?.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("10: commitSettingGenerationStub 保留既有记录的 mediaDir、active_variants、totalCredits 与 notes", async () => {
    const fixture = await createHealthCheckFixture("f2c-10");
    fixtures.push(fixture);
    const chrId = "chr-111111111111111111111111";
    const baseIdentity = settingMediaIdentity("foundation", chrId)!;
    const initial: MediaRecord = {
      identity: { ...baseIdentity, mediaDir: "custom/media/chr-1", shortTitle: "老陈" },
      displayName: "老陈",
      source: "imported",
      active_variants: [{ fileName: "front.png", enabled: true, status: "accepted" }],
      totalCredits: 12,
      notes: "保留备注",
      candidates: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await writeMediaRecord(fixture.projectRoot, initial);

    const plan: SettingGenerationPlan = {
      ok: true,
      kind: "foundation",
      stableId: chrId,
      identityKey: `${baseIdentity.category}:${baseIdentity.objectId}/${baseIdentity.purpose}`,
      baseIdentityKey: null,
      model: "openai-gpt-image-2",
      prompt: "test prompt",
      params: { ratio: "1:1" },
      references: [],
      expectedCount: 1,
    };
    const stub = await commitSettingGenerationStub(fixture.projectRoot, plan);
    expect("ok" in stub).toBe(false);
    const persisted = await readMediaRecord(fixture.projectRoot, baseIdentity);
    expect(persisted?.identity.mediaDir).toBe("custom/media/chr-1");
    expect(persisted?.identity.shortTitle).toBe("老陈");
    expect(persisted?.active_variants).toEqual(initial.active_variants);
    expect(persisted?.totalCredits).toBe(12);
    expect(persisted?.notes).toBe("保留备注");
    expect(persisted?.source).toBe("imported");
  });

  it("11: 扁平单文件镜头组编辑相邻镜头不会改变本镜上游哈希", async () => {
    const projectRoot = await seedSingleFileShotProject("flat-hash");
    const hashBefore = await computeShotUpstreamSourceHash(projectRoot, "shot-001");
    const shot2Path = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002_乙.md");
    await writeFile(shot2Path, (await readFile(shot2Path, "utf8")).replace("DST_SEG1_ORIGINAL_ACTION", "邻居镜头修改"), "utf8");
    const hashAfter = await computeShotUpstreamSourceHash(projectRoot, "shot-001");
    expect(hashAfter).toBe(hashBefore);
  });

  it("12: resolveEntityMediaStatus 按 currentSelection 命中的主候选展示审核状态", async () => {
    const fixture = await createHealthCheckFixture("f2c-12");
    fixtures.push(fixture);
    const chr = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "阿明",
      isMain: true,
    });
    const identity = settingMediaIdentity("foundation", chr.entityId)!;
    const png = buildValidMockPngBuffer(4, 4);
    const fileNameV1 = `${identity.objectId}_${identity.purpose}_v01_c01.png`;
    const fileNameV2 = `${identity.objectId}_${identity.purpose}_v02_c01.png`;
    const relDir = candidateMediaDirectory(identity, {});
    await mkdir(path.join(fixture.projectRoot, relDir), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, relDir, fileNameV1), png);
    await writeFile(path.join(fixture.projectRoot, relDir, fileNameV2), png);
    const record: MediaRecord = {
      identity,
      displayName: "阿明",
      source: "generated",
      currentSelection: fileNameV2,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: fileNameV1,
          relativePath: `${relDir}/${fileNameV1}`,
          sha256: sha256(png),
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: true,
        },
        {
          version: 2,
          candidate: 1,
          fileName: fileNameV2,
          relativePath: `${relDir}/${fileNameV2}`,
          sha256: sha256(png),
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: false,
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await writeMediaRecord(fixture.projectRoot, record);

    const segPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await writeFile(segPath, (await readFile(segPath, "utf8")).replace("主角推开工作室的门", `[@阿明](ref:${chr.entityId})推开门`), "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const ref = view.scenes[0]!.groups[0]!.shots[0]!.settingReferences.find((item) => item.entityId === chr.entityId);
    expect(ref?.stateLabel).toBe("已定妆");
  });

  it("13: 未选中的历史视频候选哈希漂移不会把当前已接受主视频标为待重看", async () => {
    const fixture = await createHealthCheckFixture("f2c-13");
    fixtures.push(fixture);
    const identity = { category: "video" as const, objectId: "镜头-001", purpose: videoPurpose };
    const v1Name = "镜头-001_视频_v01_c01.mp4";
    const v2Name = "镜头-001_视频_v02_c01.mp4";
    const dummyMp4 = Buffer.from("00000018667479706d70343200000000", "hex");
    const relDir = candidateMediaDirectory(identity, {});
    await mkdir(path.join(fixture.projectRoot, relDir), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, relDir, v1Name), dummyMp4);
    await writeFile(path.join(fixture.projectRoot, relDir, v2Name), dummyMp4);
    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头 001",
      source: "generated",
      currentSelection: v2Name,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: v1Name,
          relativePath: `${relDir}/${v1Name}`,
          sha256: "0".repeat(64),
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: false,
        },
        {
          version: 2,
          candidate: 1,
          fileName: v2Name,
          relativePath: `${relDir}/${v2Name}`,
          sha256: sha256(dummyMp4),
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    expect(view.scenes[0]!.groups[0]!.shots[0]!.videoStatus).toEqual({ label: "已选用", tone: "ok" });
  });

  it("14: 同名不同稳定 ID 的设定实体不会互相借图", async () => {
    const fixture = await createHealthCheckFixture("f2c-14");
    fixtures.push(fixture);
    const chrA = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    const chrB = "chr-bbbbbbbbbbbbbbbbbbbbbbbb";
    await mkdir(path.join(fixture.projectRoot, "02_世界设定", "角色", "阿青甲"), { recursive: true });
    await mkdir(path.join(fixture.projectRoot, "02_世界设定", "角色", "阿青乙"), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, "02_世界设定", "角色", "阿青甲", "00_阿青甲.md"), `# 阿青\n- ID：${chrA}\n- 主角色：是\n`, "utf8");
    await writeFile(path.join(fixture.projectRoot, "02_世界设定", "角色", "阿青乙", "00_阿青乙.md"), `# 阿青\n- ID：${chrB}\n- 主角色：是\n`, "utf8");

    const identityA = settingMediaIdentity("foundation", chrA)!;
    const png = buildValidMockPngBuffer(4, 4);
    const fileName = `${identityA.objectId}_${identityA.purpose}_v01_c01.png`;
    const relDir = candidateMediaDirectory(identityA, {});
    await mkdir(path.join(fixture.projectRoot, relDir), { recursive: true });
    await writeFile(path.join(fixture.projectRoot, relDir, fileName), png);
    await writeMediaRecord(fixture.projectRoot, {
      identity: identityA,
      displayName: "阿青",
      source: "generated",
      currentSelection: fileName,
      candidates: [{
        version: 1,
        candidate: 1,
        fileName,
        relativePath: `${relDir}/${fileName}`,
        sha256: sha256(png),
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true,
      }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const segPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await writeFile(segPath, (await readFile(segPath, "utf8")).replace("主角推开工作室的门", `[@阿青](ref:${chrB})推开门`), "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const refB = view.scenes[0]!.groups[0]!.shots[0]!.settingReferences.find((item) => item.entityId === chrB);
    expect(refB?.statusKind).toBe("missing-image");
    expect(refB?.missingImage).toBe(true);
  });

  it("15: 镜头汇总文档编辑拒绝修改完整视频提示词预览或伪造 avw:auto 标记", async () => {
    const fixture = await createHealthCheckFixture("f2c-15");
    fixtures.push(fixture);
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;
    const summaryAbs = path.join(fixture.projectRoot, shot.summaryRelPath);
    const before = await readFile(summaryAbs, "utf8");
    const tamperedPreview = before.replace(
      /(<!-- avw:auto:start name=完整视频提示词预览 -->\n)([\s\S]*?)(\n<!-- avw:auto:end name=完整视频提示词预览 -->)/u,
      "$1被篡改预览$3",
    );
    const errPreview = await saveStoryboard(fixture.projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: { summarySha256: structureHash(before), segments: shot.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })) },
      shot: {},
      segments: [],
      documentEdit: { relPath: shot.summaryRelPath, sha256: structureHash(before), content: tamperedPreview === before ? `${before}\n<!-- avw:auto:start name=完整视频提示词预览 -->\n篡改\n<!-- avw:auto:end name=完整视频提示词预览 -->\n` : tamperedPreview },
    }).catch((reason: unknown) => reason);
    expect(errPreview).toBeInstanceOf(StoryboardEditError);
    expect((errPreview as StoryboardEditError).code).toBe("storyboard-protected");

    const forged = `${before}\n<!-- avw:auto:start name=伪造 -->\n伪造\n<!-- avw:auto:end name=伪造 -->\n`;
    const errForged = await saveStoryboard(fixture.projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: { summarySha256: structureHash(before), segments: shot.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })) },
      shot: {},
      segments: [],
      documentEdit: { relPath: shot.summaryRelPath, sha256: structureHash(before), content: forged },
    }).catch((reason: unknown) => reason);
    expect(errForged).toBeInstanceOf(StoryboardEditError);
    expect((errForged as StoryboardEditError).code).toBe("storyboard-protected");
  });

  it("16: resolveDanglingSettingRef(create-setting) 在无正文命中时不创建孤儿设定", async () => {
    const fixture = await createHealthCheckFixture("f2c-16");
    fixtures.push(fixture);
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const err = await resolveDanglingSettingRef(fixture.projectRoot, source.snapshot, {
      shotId: "shot-001",
      danglingRef: "prop-999999999999999999999999",
      action: "create-setting",
      createCategory: "prop",
      createName: "不存在的孤儿道具",
    }).catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(StoryboardEditError);
    expect((err as StoryboardEditError).code).toBe("storyboard-dangling-missing");
    expect(existsSync(path.join(fixture.projectRoot, "02_世界设定", "道具", "不存在的孤儿道具"))).toBe(false);
  });

  it("17: acknowledgeRecheck 拒绝覆盖损坏记录并清理同镜陈旧别名键", async () => {
    const fixture = await createHealthCheckFixture("f2c-17");
    fixtures.push(fixture);
    const ackPath = path.join(fixture.projectRoot, ".cranefilm", "recheck-acks.json");
    await mkdir(path.dirname(ackPath), { recursive: true });
    await writeFile(ackPath, "{corrupt-json", "utf8");
    await expect(acknowledgeRecheck(fixture.projectRoot, { shotId: "镜头-001", scope: "all" })).rejects.toThrow();
    expect(await readFile(ackPath, "utf8")).toBe("{corrupt-json");

    await writeFile(
      ackPath,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        shots: {
          "shot-001": {
            all: {
              acknowledgedAt: "2026-01-01T00:00:00.000Z",
              mediaFingerprint: "a".repeat(64),
              upstreamFingerprint: "b".repeat(64),
              upstreamSourceHash: "c".repeat(64),
              reasonFingerprints: {},
            },
          },
        },
      }, null, 2),
      "utf8",
    );
    await acknowledgeRecheck(fixture.projectRoot, { shotId: "镜头-001", scope: "all" });
    const stored = JSON.parse(await readFile(ackPath, "utf8")) as { shots: Record<string, unknown> };
    expect("shot-001" in stored.shots).toBe(false);
    expect("镜头-001" in stored.shots).toBe(true);
    const filtered = await buildFilteredRecheckMap(fixture.projectRoot, { scope: "all" });
    expect(filtered.has("shot-001")).toBe(false);
  });

  it("18: media-review.json 损坏时 pendingStructureRechecks 不会吞掉损坏结构回执错误", async () => {
    const fixture = await createHealthCheckFixture("f2c-18");
    fixtures.push(fixture);
    const reviewPath = path.join(fixture.projectRoot, ".cranefilm", "media-review.json");
    const receiptPath = path.join(
      fixture.projectRoot,
      ".cranefilm",
      "snapshots",
      "structure-edits",
      "22222222-2222-4222-8222-222222222222.json",
    );
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeFile(reviewPath, "{invalid-review", "utf8");
    await writeFile(receiptPath, "{invalid-receipt", "utf8");
    const index = await loadMaterialIndex(fixture.projectRoot);
    await expect(pendingStructureRechecks(fixture.projectRoot, index)).rejects.toThrow();
  });

  it("19: restoreSettingRenameSnapshot 在改名后文件被删除时报错 rename-conflict", async () => {
    const fixture = await createHealthCheckFixture("f2c-19");
    fixtures.push(fixture);
    const chr = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "老陈",
      isMain: true,
    });
    const segPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await writeFile(segPath, (await readFile(segPath, "utf8")).replace("主角推开工作室的门", `[@老陈](ref:${chr.entityId})推开门`), "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const preview = await previewSettingRename(fixture.projectRoot, { entityId: chr.entityId, newName: "陈默" });
    const receipt = await applySettingRename(fixture.projectRoot, {
      previewId: preview.previewId,
      expectedFingerprints: Object.fromEntries(preview.files.map((file) => [file.relPath, file.beforeSha256])),
    });
    await unlink(segPath);
    const err = await restoreSettingRenameSnapshot(fixture.projectRoot, receipt.snapshotId).catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(SettingRenameError);
    expect((err as SettingRenameError).code).toBe("rename-conflict");
  });

  it("20: 结构预览读取项目时长上限并在移走最后一段分镜时拒绝空镜头", async () => {
    const fixture = await createHealthCheckFixture("f2c-20");
    fixtures.push(fixture);
    const cfgPath = path.join(fixture.projectRoot, "project.config.yaml");
    const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    const platforms = (cfg.platforms as Record<string, Record<string, unknown>>) ?? {};
    cfg.libtv = { ...((cfg.libtv as Record<string, unknown> | undefined) ?? {}), video_model: "custom-60s-model" };
    cfg.platforms = { ...platforms, video: { ...(platforms.video ?? {}), max_shot_seconds: 60 } };
    await writeFile(cfgPath, `${stringifyYaml(cfg)}\n`, "utf8");

    const seg1Path = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await writeFile(
      seg1Path,
      (await readFile(seg1Path, "utf8")).replace("- 景别与视角：", "- 分镜时长：30 秒\n- 景别与视角："),
      "utf8",
    );
    const shot2Dir = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
    await mkdir(shot2Dir, { recursive: true });
    await writeFile(path.join(shot2Dir, "00_镜头-002.md"), "# 镜头 002：接收镜头\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 观看顺序：2\n", "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot1 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-001"))!;
    const shot2 = snapshot.nodes.find((n) => n.kind === "shot" && n.id.endsWith("shot-002"))!;
    const seg1 = snapshot.nodes.find((n) => n.kind === "storyboard" && n.parentId === shot1.id)!;

    const previewAdd = await previewStructureEdit(fixture.projectRoot, [{
      type: "add",
      parentId: shot1.id,
      kind: "storyboard",
      id: "33333333-3333-4333-8333-333333333333",
      name: "超过30秒仍允许",
    }]);
    expect(previewAdd.newSnapshot.nodes.some((n) => n.id.endsWith("33333333-3333-4333-8333-333333333333"))).toBe(true);

    await expect(
      previewStructureEdit(fixture.projectRoot, [{
        type: "move",
        nodeId: seg1.id,
        targetParentId: shot2.id,
        position: 1,
      }]),
    ).rejects.toThrow("须保留 1—6 个分镜");
  });

  it("21: analyzePlanningImpact 省略 nextHeading 时不会拼出字面量 undefined", async () => {
    const fixture = await createHealthCheckFixture("f2c-21");
    fixtures.push(fixture);
    await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "def",
      isMain: true,
    });
    const scriptRel = "01_概念策划/剧本.md";
    const scriptAbs = path.join(fixture.projectRoot, scriptRel);
    await mkdir(path.dirname(scriptAbs), { recursive: true });
    await writeFile(scriptAbs, "# 测试剧本\n\n## 第 1 场 开场\n\ndef 在门边站着。\n\n## 第 2 场 续\n\ndef 转身离开。\n", "utf8");
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const impact = await analyzePlanningImpact(fixture.projectRoot, source.snapshot, {
      relPath: scriptRel,
      sceneEdit: { headingLine: 3, nextBody: "角色推门走进教室。" },
    });
    expect(impact.affectedScenes).toHaveLength(0);
  });

  it("22: createPlanningItem 拒绝 Windows 保留名并去除 .md 前多余点号", async () => {
    const fixture = await createHealthCheckFixture("f2c-22");
    fixtures.push(fixture);
    const err = await createPlanningItem(fixture.projectRoot, {
      kind: "research",
      title: "CON",
    }).catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(PlanningServiceError);
    expect((err as PlanningServiceError).code).toBe("planning-invalid-name");

    const created = await createPlanningItem(fixture.projectRoot, {
      kind: "research",
      title: "draft..md",
    });
    expect(created.relPath).toBe("00_前期研究/draft.md");
  });

  it("23: saveStoryboard 写盘后整理自检失败时仍记录联动待重看标记", async () => {
    const fixture = await createHealthCheckFixture("f2c-23");
    fixtures.push(fixture);
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;

    assembleMockState.failNextNonDryRun = true;
    const result = await saveStoryboard(fixture.projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: {
        summarySha256: shot.summarySha256,
        segments: shot.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { action: "触发自检失败的动作更新" } }],
    });
    expect(result.receipt.status).toBe("self-check-failed");
    const impacts = await readCascadeImpacts(fixture.projectRoot);
    expect(impacts.get(shot.shotId)?.length ?? 0).toBeGreaterThan(0);
  });

  it("24: addStep2SettingVariant 查重不区分大小写", async () => {
    const fixture = await createHealthCheckFixture("f2c-24");
    fixtures.push(fixture);
    const chr = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "阿宁",
      isMain: true,
    });
    await addStep2SettingVariant(fixture.projectRoot, {
      parentId: chr.entityId,
      kind: "state",
      name: "Rain",
    });
    await expect(
      addStep2SettingVariant(fixture.projectRoot, {
        parentId: chr.entityId,
        kind: "state",
        name: "rain",
      }),
    ).rejects.toThrow("已存在同名子项");
  });
});
