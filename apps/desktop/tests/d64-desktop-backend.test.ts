// D64 桌面后端契约专项测试（全离线、零外部请求、零额度、临时目录隔离）：
// 覆盖：
// 1. Step 2 单实体目录/主文档/MediaRecord（含子 state/angle）/shot-overrides.json 原子改名、Windows 纯大小写改名、快照回滚
// 2. Windows 非法实体名拦截（含保留设备名、非法符号、尾点/尾空格、前导点）
// 3. saveStep2SettingEntity 拦截顶层主实体改名（防止目录与 H1 失步）
// 4. .cranefilm/shot-overrides.json 三态锁定（auto -> manual-locked -> manual-upstream-changed）、
//    常规保存保留 storedBaseSha256、三项冲突解决（acknowledge-upstream / merge / reset-to-upstream）、
//    schemaVersion: 2 轻快照核验与撤回、发片总单重建
// 5. structure-projection.ts 二进制媒体跳过过滤与 .cranefilm/shot-overrides.json 干跑保真
// 6. write-executor.ts isReadOnlySummarySheet 拦截直改三张只读总单
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const copiedSources: string[] = [];
const placeholderWrites: Array<{ dest: string; size: number }> = [];

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (
      source: Parameters<typeof actual.copyFile>[0],
      destination: Parameters<typeof actual.copyFile>[1],
      mode?: Parameters<typeof actual.copyFile>[2],
    ) => {
      copiedSources.push(String(source));
      return actual.copyFile(source, destination, mode);
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      const destStr = String(file);
      if (destStr.includes("avw-structure-preview-")) {
        const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : Buffer.isBuffer(data) ? data.length : 0;
        placeholderWrites.push({ dest: destStr, size });
      }
      return actual.writeFile(file, data, options);
    },
  };
});

import {
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
} from "cranefilm/lib/constants";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  describeMediaFile,
  readMediaRecord,
  writeMediaRecord,
  type MediaIdentity,
} from "cranefilm/lib/media-records";

import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import {
  CascadeEngineError,
  readShotOverrides,
  writeShotOverridesUnlocked,
} from "../src/service/project/cascade-engine.js";
import {
  previewStep5Prompt,
  readStep4Workspace,
  readStep5Workspace,
  resolveStep4Conflict,
  resolveStep5Conflict,
  saveStep4Prompt,
  saveStep5Prompt,
} from "../src/service/project/prompt-workspace.js";
import { peekReviewTarget } from "../src/service/project/review-peek-rebase.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  addStep2SettingVariant,
  createStep2SettingEntity,
  saveStep2SettingEntity,
  SettingEntityError,
} from "../src/service/project/setting-entities-service.js";
import {
  applySettingRename,
  previewSettingRename,
  restoreSettingRenameSnapshot,
  SettingRenameError,
  validateSettingEntityName,
} from "../src/service/project/setting-rename.js";
import { projectStructureFiles } from "../src/service/project/structure-projection.js";
import {
  executeProposalWrite,
  isReadOnlySummarySheet,
} from "../src/service/project/write-executor.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";

const tempDirs: string[] = [];

afterEach(async () => {
  copiedSources.length = 0;
  placeholderWrites.length = 0;
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeTinyMp4(): Buffer {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  ]);
}

async function createD64Project(tag: string): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), `avw-d64-${tag}-`));
  tempDirs.push(parent);
  const projectRoot = await createProject({
    targetRoot: parent,
    projectName: `d64-${tag}`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await mkdir(shotDir, { recursive: true });
  await writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：测试开场",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：6秒",
      "- 引言：雨夜茶馆门外慢推。",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：中景。",
      "- 时长：6秒",
      "- 画面与动作：主角站在灯笼下回眸。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：灯笼光映亮侧脸。",
      "",
      "```text",
      "雨夜灯笼光下的古街中景，主角回眸。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：主角在细雨中缓缓转身回眸，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return projectRoot;
}

describe("D64 桌面后端目录契约与护栏回归", () => {
  it("Step 2 原子改名同步文件夹/主文档/父子 MediaRecord/shot-overrides、纯大小写改名与快照回滚", async () => {
    const projectRoot = await createD64Project("rename");
    const pngA = buildValidMockPngBuffer(4, 4, [10, 40, 80, 255]);
    const pngB = buildValidMockPngBuffer(4, 4, [90, 20, 30, 255]);

    const alice = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "Alice",
      overview: "主角",
      basePrompt: "青年女掌柜",
    });
    const aliceState = await addStep2SettingVariant(projectRoot, {
      parentId: alice.entityId,
      kind: "state",
      name: "淋雨",
      overview: "肩头微湿",
      basePrompt: "湿发青衣",
    });
    const aliceDirRel = "02_世界设定/角色/Alice";
    const aliceDirAbs = path.join(projectRoot, aliceDirRel);
    const alicePngAbs = path.join(aliceDirAbs, "alice.png");
    const aliceStatePngAbs = path.join(aliceDirAbs, "alice-rain.png");
    await writeFile(alicePngAbs, pngA);
    await writeFile(aliceStatePngAbs, pngB);
    const descA = (await describeMediaFile(alicePngAbs))!;
    const descB = (await describeMediaFile(aliceStatePngAbs))!;
    const now = new Date().toISOString();

    const charIdentity: MediaIdentity = {
      category: "character",
      objectId: alice.entityId,
      purpose: "foundation",
      mediaDir: aliceDirRel,
    };
    const stateIdentity: MediaIdentity = {
      category: "character",
      objectId: aliceState.entityId,
      purpose: "state",
      mediaDir: aliceDirRel,
    };
    await writeMediaRecord(projectRoot, {
      identity: charIdentity,
      displayName: "Alice",
      source: "imported",
      currentSelection: "alice.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "alice.png",
          mediaDir: aliceDirRel,
          relativePath: `${aliceDirRel}/alice.png`,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: descA.bytes,
          sha256: descA.sha256,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await writeMediaRecord(projectRoot, {
      identity: stateIdentity,
      displayName: "Alice · 淋雨",
      source: "imported",
      currentSelection: "alice-rain.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "alice-rain.png",
          mediaDir: aliceDirRel,
          relativePath: `${aliceDirRel}/alice-rain.png`,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: descB.bytes,
          sha256: descB.sha256,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    // 同步测试场景 + angle 子项 mediaDir 改写
    const teahouse = await createStep2SettingEntity(projectRoot, {
      category: "scene",
      name: "茶馆",
      overview: "老式木质茶馆",
      basePrompt: "古风茶馆内景",
    });
    const teahouseAngle = await addStep2SettingVariant(projectRoot, {
      parentId: teahouse.entityId,
      kind: "angle",
      name: "入口",
      overview: "正门平视",
      basePrompt: "茶馆正门",
    });
    const teahouseDirRel = "02_世界设定/场景/茶馆";
    const teahousePngAbs = path.join(projectRoot, teahouseDirRel, "entry.png");
    await writeFile(teahousePngAbs, pngA);
    const descT = (await describeMediaFile(teahousePngAbs))!;
    const angleIdentity: MediaIdentity = {
      category: "scene",
      objectId: teahouseAngle.entityId,
      purpose: "angle",
      mediaDir: teahouseDirRel,
    };
    await writeMediaRecord(projectRoot, {
      identity: angleIdentity,
      displayName: "茶馆 · 入口",
      source: "imported",
      currentSelection: "entry.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "entry.png",
          mediaDir: teahouseDirRel,
          relativePath: `${teahouseDirRel}/entry.png`,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: descT.bytes,
          sha256: descT.sha256,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    // 在 Step 3 分镜与 .cranefilm/shot-overrides.json 中同时埋入 Alice 引用和路径
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbWithRef = (await readFile(sbPath, "utf8")).replace(
      "主角站在灯笼下回眸。",
      `[@Alice三视图](ref:${alice.entityId}) 站在灯笼下回眸，参考 @Alice三视图。`,
    );
    await writeFile(sbPath, sbWithRef, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const originalOverrides = {
      version: 1 as const,
      updatedAt: now,
      shots: {
        "shot-001": {
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "灯笼光映亮侧脸。",
              syncMode: "manual-locked" as const,
              manualPrompt: `[@Alice三视图](ref:${alice.entityId}) 参考 ${aliceDirRel}/00_Alice.md`,
              leadText: "参考 @Alice三视图。",
              referenceOrder: [
                {
                  id: "ref-alice",
                  path: `${aliceDirRel}/alice.png`,
                  sha256: descA.sha256,
                  title: "Alice三视图",
                  intent: "character" as const,
                  strength: "balanced" as const,
                },
              ],
            },
          ],
          video: {
            syncMode: "manual-locked" as const,
            leadBinding: `绑定 [@Alice三视图](ref:${alice.entityId}) 与 ${aliceDirRel}/alice.png`,
            segmentLines: ["镜头1：@Alice三视图 缓慢转身。"],
            referenceOrder: [
              {
                id: "ref-alice",
                path: `${aliceDirRel}/alice.png`,
                sha256: descA.sha256,
                title: "Alice三视图",
                intent: "character" as const,
                strength: "balanced" as const,
              },
            ],
          },
        },
      },
    };
    await writeShotOverridesUnlocked(projectRoot, originalOverrides);
    const overridesBeforeText = await readFile(path.join(projectRoot, ".cranefilm", "shot-overrides.json"), "utf8");

    // 1. 常规改名 Alice -> Bob
    const previewBob = await previewSettingRename(projectRoot, { entityId: alice.entityId, newName: "Bob" });
    expect(previewBob.dirRename).toEqual({
      fromDirRel: "02_世界设定/角色/Alice",
      toDirRel: "02_世界设定/角色/Bob",
      fromFileRel: "02_世界设定/角色/Alice/00_Alice.md",
      toFileRel: "02_世界设定/角色/Bob/00_Bob.md",
    });
    const receiptBob = await applySettingRename(projectRoot, {
      previewId: previewBob.previewId,
      expectedFingerprints: Object.fromEntries(previewBob.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(receiptBob.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, "02_世界设定", "角色", "Alice"))).toBe(false);
    const bobDoc = await readFile(path.join(projectRoot, "02_世界设定", "角色", "Bob", "00_Bob.md"), "utf8");
    expect(bobDoc).toContain("# Bob");
    expect(bobDoc).toContain(`- ID：${alice.entityId}`);
    expect((await readFile(path.join(projectRoot, "02_世界设定", "角色", "Bob", "alice.png"))).equals(pngA)).toBe(true);

    const charRecAfter = await readMediaRecord(projectRoot, charIdentity);
    const stateRecAfter = await readMediaRecord(projectRoot, stateIdentity);
    expect(charRecAfter?.identity.mediaDir).toBe("02_世界设定/角色/Bob");
    expect(charRecAfter?.candidates[0]?.mediaDir).toBe("02_世界设定/角色/Bob");
    expect(charRecAfter?.candidates[0]?.relativePath).toBe("02_世界设定/角色/Bob/alice.png");
    expect(stateRecAfter?.identity.mediaDir).toBe("02_世界设定/角色/Bob");
    expect(stateRecAfter?.candidates[0]?.mediaDir).toBe("02_世界设定/角色/Bob");
    expect(stateRecAfter?.candidates[0]?.relativePath).toBe("02_世界设定/角色/Bob/alice-rain.png");

    const ovAfterBob = await readShotOverrides(projectRoot);
    const kfAfterBob = ovAfterBob.shots["shot-001"]?.keyframes?.[0];
    expect(kfAfterBob?.referenceOrder?.[0]?.path).toBe("02_世界设定/角色/Bob/alice.png");
    expect(kfAfterBob?.referenceOrder?.[0]?.title).toBe("Bob三视图");
    expect(kfAfterBob?.manualPrompt).toContain(`[@Bob三视图](ref:${alice.entityId})`);
    expect(kfAfterBob?.manualPrompt).toContain("02_世界设定/角色/Bob/00_Bob.md");
    expect(kfAfterBob?.leadText).toBe("参考 @Bob三视图。");
    expect(ovAfterBob.shots["shot-001"]?.video?.leadBinding).toContain("02_世界设定/角色/Bob/alice.png");
    expect(ovAfterBob.shots["shot-001"]?.video?.segmentLines?.[0]).toContain("@Bob三视图");
    expect(await readFile(path.join(projectRoot, SETTING_OVERVIEW_REL_PATH), "utf8")).toContain("Bob");

    // 2. 场景改名同步子角度 angle MediaRecord
    const previewTeahouse = await previewSettingRename(projectRoot, { entityId: teahouse.entityId, newName: "老茶馆" });
    await applySettingRename(projectRoot, {
      previewId: previewTeahouse.previewId,
      expectedFingerprints: Object.fromEntries(previewTeahouse.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    const angleRecAfter = await readMediaRecord(projectRoot, angleIdentity);
    expect(angleRecAfter?.identity.mediaDir).toBe("02_世界设定/场景/老茶馆");
    expect(angleRecAfter?.candidates[0]?.mediaDir).toBe("02_世界设定/场景/老茶馆");
    expect(angleRecAfter?.candidates[0]?.relativePath).toBe("02_世界设定/场景/老茶馆/entry.png");

    // 3. 快照撤销回滚 Bob -> Alice
    const restoredBob = await restoreSettingRenameSnapshot(projectRoot, receiptBob.snapshotId);
    expect(restoredBob.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, "02_世界设定", "角色", "Bob"))).toBe(false);
    expect(await readFile(path.join(projectRoot, "02_世界设定", "角色", "Alice", "00_Alice.md"), "utf8")).toContain("# Alice");
    expect((await readMediaRecord(projectRoot, charIdentity))?.identity.mediaDir).toBe("02_世界设定/角色/Alice");
    expect((await readMediaRecord(projectRoot, stateIdentity))?.identity.mediaDir).toBe("02_世界设定/角色/Alice");
    expect(await readFile(path.join(projectRoot, ".cranefilm", "shot-overrides.json"), "utf8")).toBe(overridesBeforeText);
    expect(await readFile(sbPath, "utf8")).toBe(sbWithRef);

    // 4. Windows 纯大小写改名 Alice -> alice（并校验快照回滚恢复原大小写 Alice）
    const previewCase = await previewSettingRename(projectRoot, { entityId: alice.entityId, newName: "alice" });
    const receiptCase = await applySettingRename(projectRoot, {
      previewId: previewCase.previewId,
      expectedFingerprints: Object.fromEntries(previewCase.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(receiptCase.assembledOk).toBe(true);
    const roleDirs = await readdir(path.join(projectRoot, "02_世界设定", "角色"));
    expect(roleDirs).toContain("alice");
    expect(roleDirs).not.toContain("Alice");
    const aliceFiles = await readdir(path.join(projectRoot, "02_世界设定", "角色", "alice"));
    expect(aliceFiles).toContain("00_alice.md");
    expect(aliceFiles).not.toContain("00_Alice.md");
    expect((await readMediaRecord(projectRoot, charIdentity))?.identity.mediaDir).toBe("02_世界设定/角色/alice");
    expect((await readShotOverrides(projectRoot)).shots["shot-001"]?.keyframes?.[0]?.referenceOrder?.[0]?.path).toBe(
      "02_世界设定/角色/alice/alice.png",
    );

    const restoredCase = await restoreSettingRenameSnapshot(projectRoot, receiptCase.snapshotId);
    expect(restoredCase.assembledOk).toBe(true);
    const roleDirsRestored = await readdir(path.join(projectRoot, "02_世界设定", "角色"));
    expect(roleDirsRestored).toContain("Alice");
    expect(roleDirsRestored).not.toContain("alice");
    const aliceFilesRestored = await readdir(path.join(projectRoot, "02_世界设定", "角色", "Alice"));
    expect(aliceFilesRestored).toContain("00_Alice.md");
    expect(aliceFilesRestored).not.toContain("00_Alice.md".toLowerCase());
  });

  it("拒绝 Windows 非法实体名（特殊符号、保留设备名、尾点/尾空格、前导点）", async () => {
    const projectRoot = await createD64Project("illegal-names");
    const alice = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "合法角色",
      overview: "概述",
      basePrompt: "提示词",
    });

    const invalidNames = [
      "a:b",
      "a/b",
      "a\\b",
      "a*b",
      "a?b",
      'a"b',
      "a<b",
      "a>b",
      "a|b",
      "CON",
      "NUL",
      "Alice.",
      "Alice ",
      ".Alice",
    ];
    for (const badName of invalidNames) {
      expect(() => validateSettingEntityName(badName), `validateSettingEntityName(${JSON.stringify(badName)})`).toThrow(
        SettingRenameError,
      );
      await expect(
        createStep2SettingEntity(projectRoot, { category: "prop", name: badName }),
        `createStep2SettingEntity(${JSON.stringify(badName)})`,
      ).rejects.toThrow(SettingRenameError);
      await expect(
        previewSettingRename(projectRoot, { entityId: alice.entityId, newName: badName }),
        `previewSettingRename(${JSON.stringify(badName)})`,
      ).rejects.toThrow(SettingRenameError);
    }
  });

  it("saveStep2SettingEntity 拒绝顶层实体改名以防止文件夹与 H1 标题失步", async () => {
    const projectRoot = await createD64Project("save-reject-rename");
    const alice = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "Alice",
      overview: "旧概述",
      basePrompt: "旧提示词",
    });

    await expect(
      saveStep2SettingEntity(projectRoot, {
        entityId: alice.entityId,
        name: "AliceNew",
        overview: "不应落盘",
      }),
    ).rejects.toMatchObject({
      name: "SettingEntityError",
      code: "invalid-input",
      httpStatus: 400,
    });
    expect(SettingEntityError).toBeDefined();
    expect(existsSync(path.join(projectRoot, "02_世界设定", "角色", "AliceNew"))).toBe(false);
    const diskAfterReject = await readFile(path.join(projectRoot, "02_世界设定", "角色", "Alice", "00_Alice.md"), "utf8");
    expect(diskAfterReject).toContain("# Alice");
    expect(diskAfterReject).toContain("旧概述");

    // 传入相同名称仅改概述时正常保存
    await saveStep2SettingEntity(projectRoot, {
      entityId: alice.entityId,
      name: "Alice",
      overview: "新概述",
    });
    const diskAfterSave = await readFile(path.join(projectRoot, "02_世界设定", "角色", "Alice", "00_Alice.md"), "utf8");
    expect(diskAfterSave).toContain("# Alice");
    expect(diskAfterSave).toContain("新概述");
  });

  it(".cranefilm/shot-overrides.json 三态锁定、常规保存保留 storedBaseSha256、三项冲突解决、schemaVersion 2 快照与总单重建", async () => {
    const projectRoot = await createD64Project("overrides-3state");
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");

    // 初始态：auto
    const ws4Init = await readStep4Workspace(projectRoot);
    const ws5Init = await readStep5Workspace(projectRoot);
    expect(ws4Init.shots[0]!.keyframes[0]!.syncState).toBe("auto");
    expect(ws5Init.shots[0]!.syncState).toBe("auto");

    // 手工保存 Step 4/5：auto -> manual-locked，生成 schemaVersion: 2 轻快照并刷新总单
    const manual4 = "手工锁定关键帧提示词 V1";
    const manual5 = "手工锁定视频提示词 V1，无配乐，无字幕。";
    const saved4 = await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: manual4,
      manualEdit: true,
    });
    const saved5 = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      assembledPrompt: manual5,
      manualEdit: true,
    });
    expect(saved4.keyframe.syncState).toBe("manual-locked");
    expect(saved5.shot.syncState).toBe("manual-locked");
    const base4AfterFirstLock = saved4.keyframe.storedBaseSha256!;
    const base5AfterFirstLock = saved5.shot.storedBaseSha256!;

    // 总单已同步反映手工文案，且不存在独立单镜提示词 .md
    expect(await readFile(path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH), "utf8")).toContain(manual4);
    expect(await readFile(path.join(projectRoot, STEP5_PROMPT_SHEET_REL_PATH), "utf8")).toContain(manual5);
    expect(existsSync(path.join(projectRoot, "04_关键帧生成", "场-001"))).toBe(false);
    expect(existsSync(path.join(projectRoot, "05_视频生成", "场-001"))).toBe(false);

    // 校验首次保存生成的 schemaVersion: 2 轻快照
    const snap4First = JSON.parse(await readFile(path.join(projectRoot, saved4.snapshotRelPath), "utf8")) as {
      schemaVersion: number;
      step: string;
      shotId: string;
      keyframeId?: string;
      entryBefore: unknown;
      sha256Before: string | null;
    };
    expect(snap4First.schemaVersion).toBe(2);
    expect(snap4First.step).toBe("step4");
    expect(snap4First.shotId).toBe("shot-001");
    expect(snap4First.keyframeId).toBe("keyframe-01");
    expect(snap4First.entryBefore).toBeNull();
    expect(snap4First.sha256Before).toBeNull();

    // 修改上游 Step 3 分镜正文，触发 manual-upstream-changed
    const sbV2 = (await readFile(sbPath, "utf8"))
      .replace("雨夜灯笼光下的古街中景，主角回眸。", "上游新版关键帧：晨雾青石板街。")
      .replace("镜头1：主角在细雨中缓缓转身回眸，无配乐，无字幕。", "镜头1：上游新版视频动作，无配乐，无字幕。");
    await writeFile(sbPath, sbV2, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const ws4Conflict = await readStep4Workspace(projectRoot);
    const ws5Conflict = await readStep5Workspace(projectRoot);
    const kfConflict = ws4Conflict.shots[0]!.keyframes[0]!;
    const shot5Conflict = ws5Conflict.shots[0]!;
    expect(kfConflict.syncState).toBe("manual-upstream-changed");
    expect(kfConflict.storedBaseSha256).toBe(base4AfterFirstLock);
    expect(kfConflict.upstreamBaseSha256).not.toBe(base4AfterFirstLock);
    expect(shot5Conflict.syncState).toBe("manual-upstream-changed");
    expect(shot5Conflict.storedBaseSha256).toBe(base5AfterFirstLock);
    expect(shot5Conflict.upstreamBaseSha256).not.toBe(base5AfterFirstLock);

    // 在冲突态做普通手工保存：绝不悄悄刷新 storedBaseSha256
    const manual4V2 = "手工锁定关键帧提示词 V2";
    const manual5V2 = "手工锁定视频提示词 V2，无配乐，无字幕。";
    const saved4V2 = await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: manual4V2,
      manualEdit: true,
    });
    const saved5V2 = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      assembledPrompt: manual5V2,
      manualEdit: true,
    });
    expect(saved4V2.keyframe.storedBaseSha256).toBe(base4AfterFirstLock);
    expect(saved4V2.keyframe.syncState).toBe("manual-upstream-changed");
    expect(saved5V2.shot.storedBaseSha256).toBe(base5AfterFirstLock);
    expect(saved5V2.shot.syncState).toBe("manual-upstream-changed");

    // 校验 V2 前生成的 schemaVersion: 2 快照可精确回滚到 V1（当前无独立 restorePromptSnapshot API，按快照 entryBefore 回写校验）
    const snap4V2 = JSON.parse(await readFile(path.join(projectRoot, saved4V2.snapshotRelPath), "utf8")) as {
      schemaVersion: number;
      entryBefore: Record<string, unknown>;
      sha256Before: string;
    };
    const snap5V2 = JSON.parse(await readFile(path.join(projectRoot, saved5V2.snapshotRelPath), "utf8")) as {
      schemaVersion: number;
      entryBefore: Record<string, unknown>;
      sha256Before: string;
    };
    expect(snap4V2.schemaVersion).toBe(2);
    expect(sha256(JSON.stringify(snap4V2.entryBefore))).toBe(snap4V2.sha256Before);
    expect(snap5V2.schemaVersion).toBe(2);
    expect(sha256(JSON.stringify(snap5V2.entryBefore))).toBe(snap5V2.sha256Before);
    const currentOverrides = await readShotOverrides(projectRoot);
    await writeShotOverridesUnlocked(projectRoot, {
      ...currentOverrides,
      shots: { ...currentOverrides.shots, "shot-001": snap4V2.entryBefore as typeof currentOverrides.shots[string] },
    });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect((await readStep4Workspace(projectRoot)).shots[0]!.keyframes[0]!.manualText).toBe(manual4);
    expect((await readStep5Workspace(projectRoot)).shots[0]!.manualText).toBe(manual5);
    expect(await readFile(path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH), "utf8")).toContain(manual4);
    expect(await readFile(path.join(projectRoot, STEP5_PROMPT_SHEET_REL_PATH), "utf8")).toContain(manual5);

    // 冲突解决 1: acknowledge-upstream（保留手工文案，推进 storedBaseSha256 到新上游，恢复 manual-locked）
    const ack4 = await resolveStep4Conflict(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      action: "acknowledge-upstream",
    });
    const ack5 = await resolveStep5Conflict(projectRoot, {
      shotId: "shot-001",
      action: "acknowledge-upstream",
    });
    expect(ack4.keyframe.syncState).toBe("manual-locked");
    expect(ack4.keyframe.manualText).toBe(manual4);
    expect(ack4.keyframe.storedBaseSha256).toBe(kfConflict.upstreamBaseSha256);
    expect(ack5.shot.syncState).toBe("manual-locked");
    expect(ack5.shot.manualText).toBe(manual5);
    expect(ack5.shot.storedBaseSha256).toBe(shot5Conflict.upstreamBaseSha256);

    // 再次变更上游 -> 冲突解决 2: merge
    const sbV3 = (await readFile(sbPath, "utf8"))
      .replace("上游新版关键帧：晨雾青石板街。", "上游V3关键帧：午后茶香小院。")
      .replace("镜头1：上游新版视频动作，无配乐，无字幕。", "镜头1：上游V3视频动作，无配乐，无字幕。");
    await writeFile(sbPath, sbV3, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const merged4 = await resolveStep4Conflict(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      action: "merge",
      mergedPrompt: "合并后的关键帧文案 V3",
    });
    const merged5 = await resolveStep5Conflict(projectRoot, {
      shotId: "shot-001",
      action: "merge",
      mergedPrompt: "合并后的视频文案 V3，无配乐，无字幕。",
    });
    expect(merged4.keyframe.syncState).toBe("manual-locked");
    expect(merged4.keyframe.manualText).toBe("合并后的关键帧文案 V3");
    expect(await readFile(path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH), "utf8")).toContain("合并后的关键帧文案 V3");
    expect(merged5.shot.syncState).toBe("manual-locked");
    expect(merged5.shot.manualText).toBe("合并后的视频文案 V3，无配乐，无字幕。");
    expect(await readFile(path.join(projectRoot, STEP5_PROMPT_SHEET_REL_PATH), "utf8")).toContain("合并后的视频文案 V3");

    // 再次变更上游 -> 冲突解决 3: reset-to-upstream
    const sbV4 = (await readFile(sbPath, "utf8"))
      .replace("上游V3关键帧：午后茶香小院。", "上游V4关键帧：黄昏廊桥。")
      .replace("镜头1：上游V3视频动作，无配乐，无字幕。", "镜头1：上游V4视频动作，无配乐，无字幕。");
    await writeFile(sbPath, sbV4, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const reset4 = await resolveStep4Conflict(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      action: "reset-to-upstream",
    });
    const reset5 = await resolveStep5Conflict(projectRoot, {
      shotId: "shot-001",
      action: "reset-to-upstream",
    });
    expect(reset4.keyframe.syncState).toBe("auto");
    expect(reset5.shot.syncState).toBe("auto");
    expect(await readFile(path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH), "utf8")).toContain("上游V4关键帧：黄昏廊桥。");
    expect(await readFile(path.join(projectRoot, STEP5_PROMPT_SHEET_REL_PATH), "utf8")).toContain("上游V4视频动作");
  });

  it("structure-projection.ts 跳过 02/04/05 二进制媒体并把 .cranefilm/shot-overrides.json 忠实带入预览沙盒", async () => {
    const projectRoot = await createD64Project("projection-skip-media");
    const png = buildValidMockPngBuffer(4, 4, [15, 30, 45, 255]);
    const mp4 = makeTinyMp4();

    const charDir = path.join(projectRoot, "02_世界设定", "角色", "阿青");
    const kfDir = path.join(projectRoot, "04_关键帧生成", "场-001", "镜头组-001", "镜头-001");
    const vidDir = path.join(projectRoot, "05_视频生成", "场-001", "镜头组-001", "镜头-001");
    await mkdir(charDir, { recursive: true });
    await mkdir(kfDir, { recursive: true });
    await mkdir(vidDir, { recursive: true });
    await writeFile(path.join(charDir, "00_阿青.md"), "# 阿青\n- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa\n", "utf8");
    const settingPng = path.join(charDir, "ref.png");
    const kfPng = path.join(kfDir, "kf.png");
    const vidMp4 = path.join(vidDir, "clip.mp4");
    await writeFile(settingPng, png);
    await writeFile(kfPng, png);
    await writeFile(vidMp4, mp4);

    // 写入覆盖项并先刷齐基准总单，确保干跑投影期间依赖 .cranefilm/shot-overrides.json 保持一致
    const manualKf = "沙盒保真手工关键帧提示词";
    await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: manualKf,
      manualEdit: true,
    });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const sbBefore = await readFile(path.join(projectRoot, sbRel), "utf8");
    const sbAfter = sbBefore.replace("主角站在灯笼下回眸。", "主角站在灯笼下轻轻抬头。");

    copiedSources.length = 0;
    placeholderWrites.length = 0;
    const plan = await projectStructureFiles(projectRoot, [{ relPath: sbRel, before: sbBefore, after: sbAfter }]);

    // 1. 验证 .png / .mp4 未拷入二进制内容，而是写入 0 字节占位文件以保真计数/预览
    const normalizedCopies = copiedSources.map((src) => src.replace(/\\/gu, "/"));
    const normalizedPlaceholders = placeholderWrites.map((item) => ({
      dest: item.dest.replace(/\\/gu, "/"),
      size: item.size,
    }));
    expect(normalizedCopies.some((src) => src.endsWith("02_世界设定/角色/阿青/ref.png"))).toBe(false);
    expect(normalizedCopies.some((src) => src.endsWith("04_关键帧生成/场-001/镜头组-001/镜头-001/kf.png"))).toBe(false);
    expect(normalizedCopies.some((src) => src.endsWith("05_视频生成/场-001/镜头组-001/镜头-001/clip.mp4"))).toBe(false);
    expect(normalizedCopies.some((src) => src.endsWith("02_世界设定/角色/阿青/00_阿青.md"))).toBe(true);
    expect(normalizedPlaceholders.some((item) => item.dest.endsWith("02_世界设定/角色/阿青/ref.png") && item.size === 0)).toBe(true);
    expect(normalizedPlaceholders.some((item) => item.dest.endsWith("04_关键帧生成/场-001/镜头组-001/镜头-001/kf.png") && item.size === 0)).toBe(true);
    expect(normalizedPlaceholders.some((item) => item.dest.endsWith("05_视频生成/场-001/镜头组-001/镜头-001/clip.mp4") && item.size === 0)).toBe(true);

    // 2. 验证 .cranefilm/shot-overrides.json 已复制进沙盒，且投影后的总单同步了主体状态变化并保留了手工锁定文案
    expect(normalizedCopies.some((src) => src.endsWith(".cranefilm/shot-overrides.json"))).toBe(true);
    expect(plan.some((item) => item.relPath === SETTING_OVERVIEW_REL_PATH)).toBe(false);
    const step4Plan = plan.find((item) => item.relPath === STEP4_PROMPT_SHEET_REL_PATH);
    expect(step4Plan).toBeDefined();
    expect(step4Plan?.after).toContain("主角站在灯笼下轻轻抬头。");
    expect(step4Plan?.after).toContain(manualKf);
    expect(plan.some((item) => item.relPath === sbRel)).toBe(true);
  });

  it("write-executor.ts isReadOnlySummarySheet 拒绝提案直接修改三张自动汇总只读总单（含大小写与 ../ 归一化）", async () => {
    const projectRoot = await createD64Project("readonly-sheets");
    const sheets = [
      SETTING_OVERVIEW_REL_PATH,
      STEP4_PROMPT_SHEET_REL_PATH,
      STEP5_PROMPT_SHEET_REL_PATH,
    ];
    for (const sheet of sheets) {
      expect(isReadOnlySummarySheet(sheet)).toBe(true);
      expect(isReadOnlySummarySheet(`./${sheet}`)).toBe(true);
      expect(isReadOnlySummarySheet(sheet.replace(/\//gu, "\\"))).toBe(true);
      expect(isReadOnlySummarySheet(sheet.replace(/\.md$/u, ".MD"))).toBe(true);
    }
    expect(isReadOnlySummarySheet("02_世界设定/角色/../00_设定总表.MD")).toBe(true);
    expect(isReadOnlySummarySheet("04_关键帧生成/场-001/../00_图片发片提示词总单.md")).toBe(true);
    expect(isReadOnlySummarySheet("05_视频生成/场-001/../00_视频发片提示词总单.MD")).toBe(true);
    expect(isReadOnlySummarySheet("02_世界设定/角色/林昼/00_林昼.md")).toBe(false);
    expect(isReadOnlySummarySheet("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBe(false);

    const store = createFileProposalStore(projectRoot);
    for (const sheet of sheets) {
      const sheetAbs = path.join(projectRoot, sheet);
      const before = await readFile(sheetAbs, "utf8");
      const proposal = await store.save({
        conversationId: "conv-d64",
        title: "尝试直改只读总单",
        origin: { userMessage: "直接改总单", agentRestatement: "验证只读拦截" },
        requirements: {
          original: [],
          newGoal: "拦截直改只读总单",
          candidateKeeps: [],
          conflicts: [],
        },
        targets: [
          {
            relPath: sheet,
            mode: "edit",
            anchor: { oldText: before.split(/\r?\n/u)[0] ?? "" },
            newText: "# 被非法改写",
            reason: "测试只读拦截",
            baselineSha256: sha256(before),
          },
        ],
      });
      const outcome = await executeProposalWrite({ projectRoot, store }, proposal, { auto: true });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code).toBe("readonly-summary-sheet");
      }
      expect(await readFile(sheetAbs, "utf8")).toBe(before);
    }
  });

  it("auto 态上游变更后首次手改 Step 4 / Step 5 应直接进入 manual-locked，不误报冲突", async () => {
    const projectRoot = await createD64Project("auto-first-edit");
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");

    // 写入 auto 态且带旧 storedBaseSha256
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: new Date().toISOString(),
      shots: {
        "shot-001": {
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "灯笼光映亮侧脸。",
              syncMode: "auto",
              storedBaseSha256: "0".repeat(64),
            },
          ],
          video: {
            syncMode: "auto",
            storedBaseSha256: "0".repeat(64),
          },
        },
      },
    });
    const updatedSb = (await readFile(sbPath, "utf8"))
      .replace("雨夜灯笼光下的古街中景，主角回眸。", "晨雾石桥上的古街中景，主角驻足。")
      .replace("镜头1：主角在细雨中缓缓转身回眸，无配乐，无字幕。", "镜头1：主角在晨雾中缓缓停下脚步，无配乐，无字幕。");
    await writeFile(sbPath, updatedSb, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const before4 = await readStep4Workspace(projectRoot);
    expect(before4.shots[0]!.keyframes[0]!.syncState).toBe("auto");
    const saved4 = await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: "基于最新晨雾石桥上游做的微调关键帧。",
      manualEdit: true,
    });
    expect(saved4.keyframe.syncState).toBe("manual-locked");

    const before5 = await readStep5Workspace(projectRoot);
    expect(before5.shots[0]!.syncState).toBe("auto");
    const saved5 = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      assembledPrompt: "基于最新晨雾石桥上游做的微调视频，无配乐，无字幕。",
      manualEdit: true,
    });
    expect(saved5.shot.syncState).toBe("manual-locked");
  });

  it("setting-rename 同步改写并迁移实体目录内同级附属 .md，不留旧目录幽灵且快照可完整恢复", async () => {
    const projectRoot = await createD64Project("rename-sibling-md");
    const created = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "阿辰",
      overview: "配角",
      basePrompt: "灰衣旅人",
    });
    const oldDir = path.join(projectRoot, "02_世界设定", "角色", "阿辰");
    const newDir = path.join(projectRoot, "02_世界设定", "角色", "顾辰");
    const noteRelOld = "02_世界设定/角色/阿辰/备注.md";
    const noteRelNew = "02_世界设定/角色/顾辰/备注.md";
    const noteOriginal = `# 备注\n\n这里记录 [@阿辰三视图](ref:${created.entityId}) 的补充说明。\n`;
    await writeFile(path.join(projectRoot, noteRelOld), noteOriginal, "utf8");

    const plan = await previewSettingRename(projectRoot, {
      entityId: created.entityId,
      newName: "顾辰",
    });
    const receipt = await applySettingRename(projectRoot, {
      previewId: plan.previewId,
      expectedFingerprints: Object.fromEntries(plan.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(receipt.assembledOk).toBe(true);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(path.join(projectRoot, noteRelNew))).toBe(true);
    expect(await readFile(path.join(projectRoot, noteRelNew), "utf8")).toContain("@顾辰三视图");

    const restored = await restoreSettingRenameSnapshot(projectRoot, receipt.snapshotId);
    expect(restored.assembledOk).toBe(true);
    expect(existsSync(newDir)).toBe(false);
    expect(existsSync(path.join(projectRoot, noteRelOld))).toBe(true);
    expect(await readFile(path.join(projectRoot, noteRelOld), "utf8")).toBe(noteOriginal);
  });

  it("D64 回归：isReadOnlySummarySheet 拦截首尾空白与尾斜杠变体", () => {
    expect(isReadOnlySummarySheet(`  ${SETTING_OVERVIEW_REL_PATH}  `)).toBe(true);
    expect(isReadOnlySummarySheet(`${STEP4_PROMPT_SHEET_REL_PATH}/`)).toBe(true);
    expect(isReadOnlySummarySheet(`  ./${STEP5_PROMPT_SHEET_REL_PATH}///  `)).toBe(true);
    expect(isReadOnlySummarySheet(`\\${STEP4_PROMPT_SHEET_REL_PATH}`.replace(/^\//u, ""))).toBe(false);
    expect(isReadOnlySummarySheet(`  04_关键帧生成\\00_图片发片提示词总单.MD\\  `)).toBe(true);
  });

  it("D64 回归：setting-rename 拦截主文档同目录冲突、符号链接主文档及改名后覆写恢复", async () => {
    const projectRoot = await createD64Project("rename-guards");
    const created = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "阿宁",
      overview: "测绘员",
      basePrompt: "蓝袍测绘员",
    });

    // 1. 同目录主文档重名碰撞（目标主文档名与同目录已有文件大小写不敏感冲突）
    const collideFile = path.join(projectRoot, "02_世界设定", "角色", "阿宁", "00_顾宁.MD");
    await writeFile(collideFile, "占位碰撞文件", "utf8");
    await expect(
      previewSettingRename(projectRoot, { entityId: created.entityId, newName: "顾宁" }),
    ).rejects.toThrow(SettingRenameError);
    await rm(collideFile, { force: true });

    // 2. 主文档被替换为符号链接时拒绝改名（Windows 无权限创建文件软链时跳过该断言）
    const primaryPath = path.join(projectRoot, created.relPath);
    const primaryRaw = await readFile(primaryPath, "utf8");
    const outsideFile = path.join(tempDirs[tempDirs.length - 1]!, "external-primary.md");
    await writeFile(outsideFile, primaryRaw, "utf8");
    let symlinkCreated = false;
    try {
      await rm(primaryPath, { force: true });
      await symlink(outsideFile, primaryPath, "file");
      symlinkCreated = true;
    } catch {
      await writeFile(primaryPath, primaryRaw, "utf8");
    }
    if (symlinkCreated) {
      try {
        await expect(
          previewSettingRename(projectRoot, { entityId: created.entityId, newName: "顾宁" }),
        ).rejects.toThrow(SettingRenameError);
      } finally {
        await rm(primaryPath, { force: true });
        await writeFile(primaryPath, primaryRaw, "utf8");
      }
    }

    // 3. 改名后外部再次编辑了主文档 -> restoreSettingRenameSnapshot 必须拒绝覆写（rename-conflict）
    const plan = await previewSettingRename(projectRoot, { entityId: created.entityId, newName: "顾宁" });
    const receipt = await applySettingRename(projectRoot, {
      previewId: plan.previewId,
      expectedFingerprints: Object.fromEntries(plan.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    const renamedPrimary = path.join(projectRoot, "02_世界设定", "角色", "顾宁", "00_顾宁.md");
    const afterRenameText = await readFile(renamedPrimary, "utf8");
    await writeFile(renamedPrimary, `${afterRenameText}\n- 改名后新增备注：保留这段内容。\n`, "utf8");
    await expect(restoreSettingRenameSnapshot(projectRoot, receipt.snapshotId)).rejects.toMatchObject({
      code: "rename-conflict",
    });
    expect(await readFile(renamedPrimary, "utf8")).toContain("改名后新增备注：保留这段内容。");
  });

  it("D64 回归：setting-entities-service 不把变体之后的非变体 ## 字段混入主实体 ownFields 导致保存重复", async () => {
    const projectRoot = await createD64Project("ownfields-boundary");
    const created = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "沈岚",
      overview: "掌灯人",
      basePrompt: "暗红披风",
    });
    await addStep2SettingVariant(projectRoot, {
      parentId: created.entityId,
      kind: "state",
      name: "雨夜",
      overview: "披风湿透",
      basePrompt: "湿发提灯",
    });
    const entityAbs = path.join(projectRoot, created.relPath);
    const withTrailingSection = `${await readFile(entityAbs, "utf8")}\n## 附录备注\n- 附录标记：仅出现一次\n`;
    await writeFile(entityAbs, withTrailingSection, "utf8");

    await saveStep2SettingEntity(projectRoot, {
      entityId: created.entityId,
      overview: "更新后的掌灯人概述",
    });
    const savedText = await readFile(entityAbs, "utf8");
    const occurrences = savedText.split("- 附录标记：仅出现一次").length - 1;
    expect(occurrences).toBe(1);
  });

  it("D64 回归：Step 5 改动 soundConstraints/styleLimit 且省略 tailStyle 时重算尾句而非保留旧 tailStyle", async () => {
    const projectRoot = await createD64Project("step5-tailstyle-recompute");
    const initial = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      tailStyle: "旧版手工尾句：暖黄煤油灯。",
    });
    expect(initial.shot.tailStyle).toBe("旧版手工尾句：暖黄煤油灯。");

    const previewed = await previewStep5Prompt(projectRoot, {
      shotId: "shot-001",
      styleLimitMode: "override",
      styleLimit: "冷青胶片颗粒",
      soundConstraints: { keepAmbient: false, noMusic: true, noSubtitle: true },
    });
    expect(previewed.tailStyle).toContain("冷青胶片颗粒");
    expect(previewed.tailStyle).not.toContain("旧版手工尾句");

    const saved = await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      styleLimitMode: "override",
      styleLimit: "冷青胶片颗粒",
      soundConstraints: { keepAmbient: false, noMusic: true, noSubtitle: true },
    });
    expect(saved.shot.tailStyle).toContain("冷青胶片颗粒");
    expect(saved.shot.tailStyle).not.toContain("旧版手工尾句");
    const overrides = await readShotOverrides(projectRoot);
    expect(overrides.shots["shot-001"]?.video?.tailStyle).toBeUndefined();
  });

  it("D64 回归：saveStep4Prompt / saveStep5Prompt 遇损坏 shot-overrides.json 拒绝覆盖写入", async () => {
    const projectRoot = await createD64Project("corrupt-overrides");
    const overridesAbs = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    await mkdir(path.dirname(overridesAbs), { recursive: true });
    const corruptRaw = "{not-valid-json";
    await writeFile(overridesAbs, corruptRaw, "utf8");

    await expect(
      saveStep4Prompt(projectRoot, {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        assembledPrompt: "不应清空损坏文件",
      }),
    ).rejects.toBeInstanceOf(CascadeEngineError);
    await expect(
      saveStep5Prompt(projectRoot, {
        shotId: "shot-001",
        assembledPrompt: "不应清空损坏文件",
      }),
    ).rejects.toBeInstanceOf(CascadeEngineError);
    expect(await readFile(overridesAbs, "utf8")).toBe(corruptRaw);
  });

  it("D64 回归：resolveStep4Conflict / resolveStep5Conflict merge 清空陈旧结构字段并拒绝空 mergedPrompt", async () => {
    const projectRoot = await createD64Project("merge-clear-subfields");
    await saveStep4Prompt(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      leadText: "陈旧引导句",
      visualBody: "陈旧视觉正文",
    });
    await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      leadBinding: "陈旧视频引导",
      overviewTask: "陈旧视频概述",
      segmentLines: ["镜头1：陈旧分段"],
      tailStyle: "陈旧视频尾句",
    });

    await expect(
      resolveStep4Conflict(projectRoot, {
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        action: "merge",
        mergedPrompt: "   ",
      }),
    ).rejects.toThrow("不能为空");
    await expect(
      resolveStep5Conflict(projectRoot, {
        shotId: "shot-001",
        action: "merge",
        mergedPrompt: "   ",
      }),
    ).rejects.toThrow("不能为空");

    await resolveStep4Conflict(projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      action: "merge",
      mergedPrompt: "全新合并关键帧文案",
    });
    await resolveStep5Conflict(projectRoot, {
      shotId: "shot-001",
      action: "merge",
      mergedPrompt: "全新合并视频文案",
    });

    const overrides = await readShotOverrides(projectRoot);
    const kf = overrides.shots["shot-001"]?.keyframes?.find((item) => item.id === "keyframe-01");
    expect(kf?.leadText).toBeUndefined();
    expect(kf?.visualBody).toBeUndefined();
    expect(kf?.manualPrompt).toBe("全新合并关键帧文案");
    const vid = overrides.shots["shot-001"]?.video;
    expect(vid?.leadBinding).toBeUndefined();
    expect(vid?.overviewTask).toBeUndefined();
    expect(vid?.segmentLines).toBeUndefined();
    expect(vid?.tailStyle).toBeUndefined();
    expect(vid?.manualPrompt).toBe("全新合并视频文案");
  });

  it("D64 回归：review-peek-rebase 受控放行 .cranefilm/shot-overrides.json 摘要、阻断其他 .cranefilm 文件且不跨实体误高亮 24 位 ID", async () => {
    const projectRoot = await createD64Project("peek-overrides-and-entity");
    const entityA = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "陆青",
      overview: "主角陆青独有特征：银色耳坠",
      basePrompt: "银色耳坠",
    });
    const entityB = await createStep2SettingEntity(projectRoot, {
      category: "character",
      name: "周明",
      overview: "配角周明独有特征：铜质怀表",
      basePrompt: "铜质怀表",
    });
    await saveStep5Prompt(projectRoot, {
      shotId: "shot-001",
      assembledPrompt: "测试覆盖摘要展示，无配乐，无字幕。",
      manualEdit: true,
    });
    await writeFile(path.join(projectRoot, ".cranefilm", "settings.json"), '{"secret":"nope"}\n', "utf8");
    const store = createFileProposalStore(projectRoot);
    const docABefore = await readFile(path.join(projectRoot, entityA.relPath), "utf8");
    const proposal = await store.save({
      origin: { userMessage: "修改陆青特征", agentRestatement: "仅修改陆青" },
      targets: [
        {
          relPath: entityA.relPath,
          anchor: { oldText: "银色耳坠" },
          newText: "黑曜石耳坠",
          reason: "强化辨识度",
          baselineSha256: sha256(docABefore),
        },
      ],
      requirements: { original: [], newGoal: "改陆青", candidateKeeps: [], conflicts: [] },
    });

    const session = createProjectSession();
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);

    // 1. 受控只读放行 .cranefilm/shot-overrides.json
    const ovPeek = await peekReviewTarget(session, { target: "rel:.cranefilm/shot-overrides.json" });
    expect(ovPeek.ok).toBe(true);
    if (ovPeek.ok) {
      expect(ovPeek.data.exists).toBe(true);
      expect(JSON.stringify(ovPeek.data)).toContain("手工锁定");
      expect(JSON.stringify(ovPeek.data)).not.toContain(projectRoot);
    }

    // 2. 其他 .cranefilm 文件仍被严格拦截
    const settingsPeek = await peekReviewTarget(session, { target: "rel:.cranefilm/settings.json" });
    expect(settingsPeek.ok).toBe(false);
    if (!settingsPeek.ok) {
      expect(settingsPeek.error.code).toBe("invalid-target");
    }

    // 3. 24-hex 实体 ID 高亮不得从陆青泄漏到周明
    const peekA = await peekReviewTarget(session, { target: `entity:${entityA.entityId}`, proposalId: proposal.id });
    const peekB = await peekReviewTarget(session, { target: `entity:${entityB.entityId}`, proposalId: proposal.id });
    expect(peekA.ok).toBe(true);
    expect(peekB.ok).toBe(true);
    if (peekA.ok && peekB.ok) {
      expect(peekA.data.touchedHints.length).toBeGreaterThan(0);
      expect(peekB.data.touchedHints.length).toBe(0);
    }
  });
});
