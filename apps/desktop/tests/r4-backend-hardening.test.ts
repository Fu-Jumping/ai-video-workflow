// Round 4 桌面后端安全、结构、设定、编解码与边界回归测试（全离线、零额度、零个人路径）。
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import { mediaRecordPath, readMediaRecord, writeMediaRecord } from "cranefilm/lib/media-records";

import { CascadeEngineError, syncShotReferenceOrder } from "../src/service/project/cascade-engine.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { rollbackDirectEditSnapshot, saveDirectEditSnapshot } from "../src/service/project/direct-edit-snapshots.js";
import { buildGenerationCatalog } from "../src/service/project/generation-catalog.js";
import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { readExplicitProjectDocument, readProjectDocuments } from "../src/service/project/project-documents.js";
import { peekReviewTarget, rebaseProposal, sanitizeCreatorText } from "../src/service/project/review-peek-rebase.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  addStep2SettingVariant,
  createStep2SettingEntity,
  readStep2SettingsWorkspace,
  saveStep2SettingEntity,
} from "../src/service/project/setting-entities-service.js";
import { adoptReferenceAsSetting } from "../src/service/project/setting-media.js";
import { applySettingRename, previewSettingRename } from "../src/service/project/setting-rename.js";
import { buildStaticPreview } from "../src/service/project/static-preview.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { decodeWebpPixels } from "../src/service/publish/image-codecs.js";
import { cropReferenceImage } from "../src/service/references/crop.js";
import { importReferenceAsset } from "../src/service/references/library.js";
import { assertSafeProjectMediaReferenceSync, SafeMediaRefError } from "../src/service/references/safe-media-ref.js";
import {
  assertResolvedHostSafe,
  classifyProviderHost,
  validateProviderAddress,
} from "../src/service/settings/provider-address.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, seedShot } from "./helpers/project-fixture.js";

// 合成 16×16 VP8 关键帧（yMode=3 TM_PRED, uvMode=3 TM_PRED, skip_coeff=1），
// 按 RFC 6386 §20.14 MB(0,0) 应预测 Y=129, U=129, V=129 → RGB(133, 130, 134)。
const VP8_16X16_TM_PRED_SKIP = Buffer.from(
  "UklGRiMAAABXRUJQVlA4IBcAAAAwAQCdASoQABAAAAAAAAAYV9sAAAAAAA==",
  "base64",
);

const tempDirs: string[] = [];
const linksToClean: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir"): Promise<boolean> {
  try {
    await symlink(target, linkPath, process.platform === "win32" && type === "dir" ? "junction" : type);
    linksToClean.push(linkPath);
    return true;
  } catch {
    return false;
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePalettePng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // indexed-color palette PNG (unsupported by decodePngToRgba)
  const plte = Buffer.from([255, 0, 0, 0, 255, 0]);
  const idat = deflateSync(Buffer.from([0, 0, 0, 0, 1, 1]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function seedExtraShot(projectRoot: string, shotFolder: string, displayName: string, watchOrder: number): Promise<void> {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", shotFolder);
  await mkdir(shotDir, { recursive: true });
  await writeFile(
    path.join(shotDir, "00_镜头摘要.md"),
    [
      `# ${shotFolder}：${displayName}`,
      "",
      `- 观看顺序：${watchOrder}`,
      "- 目标时长：4秒",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      `# 分镜-01：${displayName}`,
      "",
      "- 景别：中景",
      "- 机位与角度：平视",
      "- 画面与动作：角色推门停步观察。",
      "- 运镜类型：固定",
      "- 运镜描述：稳定构图",
      "- 声音：室内环境声",
      "- 分镜时长：4 秒",
      "",
      "## 二、关键帧",
      "",
      "### 关键帧 01：起势",
      "- 关键时刻：推门瞬间。",
      "```text",
      "Medium shot of character pausing at doorway.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：中景平视，角色推门停步观察，4秒。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}
function make16BitPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 16; // 16-bit RGB PNG (valid container, unsupported by pure-Node 8-bit decoder)
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.alloc(2 * (1 + 2 * 6)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTinyJpeg(): Buffer {
  // Minimal valid baseline 8x8 grayscale JPEG (DQT + DHT + SOF0 + SOS + EOI).
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  const dhtDc = Buffer.concat([Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x00, 0x01]), Buffer.alloc(15, 0), Buffer.from([0x00])]);
  const dhtAc = Buffer.concat([Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x10, 0x01]), Buffer.alloc(15, 0), Buffer.from([0x00])]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 8, 0x00, 0x08, 0x00, 0x08, 1, 1, 0x11, 0]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), dqt, dhtDc, dhtAc, sof, sos, Buffer.from([0x00, 0xff, 0xd9])]);
}

afterEach(async () => {
  for (const linkPath of linksToClean.splice(0).reverse()) {
    await rm(linkPath, { recursive: false, force: true }).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 4 后端安全、结构、设定与编解码加固", () => {
  it("P0-1: project-documents 拒绝项目内指向 .env/.cranefilm/非 md 的软链", async () => {
    const fixture = await createHealthCheckFixture("r4-p0-1-docs");
    tempDirs.push(fixture.tempRoot);
    const secretFile = path.join(fixture.projectRoot, ".env");
    await writeFile(secretFile, "API_KEY=should-never-leak\n", "utf8");
    const targetDoc = path.join(fixture.projectRoot, "01_概念策划", "00_决策记录.md");
    await rm(targetDoc, { force: true });
    const created = await tryCreateSymlink(secretFile, targetDoc, "file");
    if (!created) return;

    const session = createProjectSession();
    const opened = await session.openProject(fixture.projectRoot);
    expect(opened.ok).toBe(true);
    if (!opened.ok || !session.dataSource) return;

    const view = await readProjectDocuments(session.dataSource.snapshot, "planning");
    expect(view.documents.some((d) => d.relPath === "01_概念策划/00_决策记录.md")).toBe(false);
    expect((view.warnings ?? []).some((w) => /拒绝|项目外|逃逸/u.test(w))).toBe(true);
    expect(await readExplicitProjectDocument(session.dataSource.snapshot, "01_概念策划/00_决策记录.md")).toBeNull();
  });

  it("P0-2: direct-edit-snapshots 回滚前不在项目外软链目录下提前 mkdir", async () => {
    const projectRoot = await makeTempDir("avw-r4-p0-2-proj-");
    const outsideDir = await makeTempDir("avw-r4-p0-2-out-");
    const linkDir = path.join(projectRoot, "escape-link");
    const created = await tryCreateSymlink(outsideDir, linkDir, "dir");
    if (!created) return;

    const relPath = "escape-link/nested/deep/file.md";
    const snapshot = await saveDirectEditSnapshot({
      projectRoot,
      conversationId: "conv-1",
      turnId: "turn-1",
      title: "symlink test",
      summary: "must reject without creating outside dir",
      targets: [
        {
          relPath,
          existedBefore: true,
          sha256Before: createHash("sha256").update("before").digest("hex"),
          contentBefore: "before",
          sha256After: createHash("sha256").update("after").digest("hex"),
          contentAfter: "after",
        },
      ],
    });

    await expect(
      rollbackDirectEditSnapshot({ projectRoot, directEditId: snapshot.directEditId, force: true }),
    ).rejects.toThrow();
    expect(existsSync(path.join(outsideDir, "nested"))).toBe(false);
  });

  it("P0-3: provider-address 识别 NAT64/IPv4-translated/6to4/100:: 并拒绝空 DNS 结果", async () => {
    expect(classifyProviderHost("[64:ff9b::169.254.169.254]")).toBe("forbidden");
    expect(classifyProviderHost("[64:ff9b::127.0.0.1]")).toBe("loopback");
    expect(classifyProviderHost("[64:ff9b::10.0.0.1]")).toBe("lan");
    expect(classifyProviderHost("[64:ff9b:1::1]")).toBe("forbidden");
    expect(classifyProviderHost("[::ffff:0:169.254.169.254]")).toBe("forbidden");
    expect(classifyProviderHost("[::ffff:0:127.0.0.1]")).toBe("loopback");
    expect(classifyProviderHost("[2002:a9fe:a9fe::]")).toBe("forbidden");
    expect(classifyProviderHost("[2002:7f00:0001::]")).toBe("loopback");
    expect(classifyProviderHost("[2002:c0a8:0101::]")).toBe("lan");
    expect(classifyProviderHost("[100::1]")).toBe("forbidden");

    expect(validateProviderAddress("https://[64:ff9b::169.254.169.254]/v1").ok).toBe(false);
    expect(validateProviderAddress("https://[::ffff:0:169.254.169.254]/v1").ok).toBe(false);
    expect(validateProviderAddress("https://[2002:a9fe:a9fe::]/v1").ok).toBe(false);

    await expect(
      assertResolvedHostSafe("https://example.invalid", { lookupImpl: async () => [] }),
    ).rejects.toThrow(/未解析出任何/u);
    await expect(
      assertResolvedHostSafe("https://example.invalid", {
        lookupImpl: async () => [{ address: "64:ff9b::169.254.169.254", family: 6 }],
      }),
    ).rejects.toThrow();
  });

  it("P1-1: VP8 16×16 TM_PRED 在 MB(0,0) 使用 tl=127 输出 Y=129 (RGB 133,130,134)", () => {
    const decoded = decodeWebpPixels(VP8_16X16_TM_PRED_SKIP);
    expect(decoded.width).toBe(16);
    expect(decoded.height).toBe(16);
    expect(decoded.pixels[0]).toBe(133);
    expect(decoded.pixels[1]).toBe(130);
    expect(decoded.pixels[2]).toBe(134);
  });

  it("P1-2 & P1-3: 总览归一关键帧中文用途并正确计入未选用未审设定/衔接帧待挑片", async () => {
    const fixture = await createHealthCheckFixture("r4-p1-2-3-ov");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });

    const kfDir = path.join(fixture.projectRoot, "04_关键帧生成", "场-001", "镜头组-001", "镜头-001");
    await mkdir(kfDir, { recursive: true });
    const png = buildValidMockPngBuffer(4, 4, [10, 20, 30, 255]);
    const kfFile = "镜头-001_关键帧-01_v001_c01.png";
    await writeFile(path.join(kfDir, kfFile), png);
    const pngSha = createHash("sha256").update(png).digest("hex");
    const now = new Date().toISOString();
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", mediaDir: "04_关键帧生成/场-001/镜头组-001/镜头-001" },
      displayName: "关键帧 01",
      source: "generated",
      currentSelection: kfFile,
      candidates: [{ version: 1, candidate: 1, fileName: kfFile, sha256: pngSha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true }],
      createdAt: now,
      updatedAt: now,
    });

    const settingDir = path.join(fixture.projectRoot, "02_世界设定", "角色", "林舟");
    await mkdir(settingDir, { recursive: true });
    const setFile = "chr-aabbccddeeff001122334455_base_v001_c01.png";
    await writeFile(path.join(settingDir, setFile), png);
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "character", objectId: "chr-aabbccddeeff001122334455", purpose: "base", mediaDir: "02_世界设定/角色/林舟" },
      displayName: "林舟基底",
      source: "generated",
      candidates: [{ version: 1, candidate: 1, fileName: setFile, sha256: pngSha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed", selected: false }],
      createdAt: now,
      updatedAt: now,
    });

    const transDir = path.join(fixture.projectRoot, "05_视频生成", "_衔接帧");
    await mkdir(transDir, { recursive: true });
    const transFile = "衔接帧-001_衔接帧_v001_c01.png";
    await writeFile(path.join(transDir, transFile), png);
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "transition", objectId: "衔接帧-001", purpose: "衔接帧", mediaDir: "05_视频生成/_衔接帧" },
      displayName: "衔接帧",
      source: "generated",
      candidates: [{ version: 1, candidate: 1, fileName: transFile, sha256: pngSha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed", selected: false }],
      createdAt: now,
      updatedAt: now,
    });

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const ov = await buildOverviewDashboard(session);
    expect(ov.ok).toBe(true);
    if (!ov.ok) return;
    expect(ov.data.keyframes.ready).toBe(1);
    const shotRow = ov.data.scenes.flatMap((s) => s.shots).find((s) => s.shotId === "shot-001");
    expect(shotRow?.kf).toBe("ok");
    expect(ov.data.todos.some((t) => t.id === "media:pick:settings")).toBe(true);
    expect(ov.data.todos.some((t) => t.id === "media:pick:transitions")).toBe(true);

    // 同一身份已有 accepted 候选后，未审未选旧候选不再触发待挑片。
    const acceptedFile = "chr-aabbccddeeff001122334455_base_v002_c01.png";
    await writeFile(path.join(settingDir, acceptedFile), png);
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "character", objectId: "chr-aabbccddeeff001122334455", purpose: "base", mediaDir: "02_世界设定/角色/林舟" },
      displayName: "林舟基底",
      source: "generated",
      currentSelection: acceptedFile,
      candidates: [
        { version: 1, candidate: 1, fileName: setFile, sha256: pngSha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed", selected: false },
        { version: 2, candidate: 1, fileName: acceptedFile, sha256: pngSha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await session.dataSource?.rebuild();
    const ov2 = await buildOverviewDashboard(session);
    expect(ov2.ok).toBe(true);
    if (!ov2.ok) return;
    expect(ov2.data.todos.some((t) => t.id === "media:pick:settings")).toBe(false);
    expect(ov2.data.todos.some((t) => t.id === "media:pick:transitions")).toBe(true);
  });

  it("P1-4 & P1-5 & P2-5: single_file_shot 多分镜快照、排序重编号、保留 auto 块与代码围栏、预演不重复台词", async () => {
    const parentDir = await makeTempDir("avw-r4-p1-4-5-");
    await createProject({
      targetRoot: parentDir,
      projectName: "single-file-hardening",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      profile: "agile",
    });
    const projectRoot = path.join(parentDir, "single-file-hardening");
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
    const shotFile = path.join(groupDir, "镜头-001_推门.md");
    await writeFile(
      shotFile,
      [
        "# 镜头 001：推门",
        "",
        "- 观看顺序：1",
        "- 目标时长：8秒",
        "",
        "## 一、分镜段落",
        "",
        "### 分镜 01：推开木门",
        "",
        "- 对应分镜：分镜 1",
        "- 对白：\"有人吗？\"",
        "- 分镜时长：4 秒",
        "```text",
        "### 假标题不应切段",
        "镜头1：近景推开木门，4秒。",
        "```",
        "",
        "### 分镜 02：扫视屋内",
        "",
        "- 对应分镜：分镜 2",
        "- 对白：\"茶凉了。\"",
        "- 分镜时长：4 秒",
        "```text",
        "镜头2：镜头环视空茶桌，4秒。",
        "```",
        "",
        "<!-- avw:auto:start name=图片提示词 -->",
        "<!-- avw:auto:end name=图片提示词 -->",
        "",
        "<!-- avw:manual:start name=补充备注 -->",
        "保留内容-不应被吞并或删除",
        "<!-- avw:manual:end name=补充备注 -->",
        "",
      ].join("\n"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const snap = await readStructureSnapshot(projectRoot);
    const sbNodes = snap.nodes.filter((n) => n.kind === "storyboard");
    expect(sbNodes).toHaveLength(2);
    expect(sbNodes[0]!.id).not.toBe(sbNodes[1]!.id);
    expect(sbNodes[0]!.id).toContain("#");
    expect(sbNodes[0]!.name).toBe("推开木门");
    expect(sbNodes[1]!.name).toBe("扫视屋内");
    const shotFileEntries = snap.files.filter((f) => f.relPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001_推门.md");
    expect(shotFileEntries).toHaveLength(1);

    const editor = createStructureEditor(projectRoot);
    const shotNode = snap.nodes.find((n) => n.kind === "shot")!;
    const preview = await editor.prepare([
      { type: "reorder", parentId: shotNode.id, orderedIds: [sbNodes[1]!.id, sbNodes[0]!.id] },
    ]);
    const receipt = await editor.apply({
      previewId: preview.id,
      fingerprint: preview.fingerprint,
      confirmationScope: preview.confirmationScope,
    });
    expect(receipt.status).toBe("success");

    const updatedText = await readFile(shotFile, "utf8");
    expect(updatedText).toContain("### 分镜 01：扫视屋内");
    expect(updatedText).toContain("- 对应分镜：分镜 1\n- 对白：\"茶凉了。\"");
    expect(updatedText).toContain("镜头1：镜头环视空茶桌，4秒。");
    expect(updatedText).toContain("### 分镜 02：推开木门");
    expect(updatedText).toContain("镜头2：近景推开木门，4秒。");
    expect(updatedText).toContain("### 假标题不应切段");
    expect(updatedText).toContain("保留内容-不应被吞并或删除");
    expect(updatedText.indexOf("<!-- avw:auto:start name=图片提示词 -->")).toBeGreaterThan(
      updatedText.indexOf("### 分镜 02：推开木门"),
    );
    expect(updatedText.indexOf("<!-- avw:manual:start name=补充备注 -->")).toBeGreaterThan(
      updatedText.indexOf("### 分镜 02：推开木门"),
    );

    // P2-5: static preview must not duplicate dialogue across single-file storyboards
    const previewRes = await buildStaticPreview(projectRoot);
    expect(previewRes.ok).toBe(true);
    if (previewRes.ok && previewRes.data.segments.length > 0) {
      const seg = previewRes.data.segments[0]!;
      const joined = seg.subtitle ?? "";
      expect((joined.match(/有人吗/gu) ?? []).length).toBeLessThanOrEqual(1);
      expect((joined.match(/茶凉了/gu) ?? []).length).toBeLessThanOrEqual(1);
    }
  });

  it("P1-6, P1-7 & P2-8: state overview 回读、配角/无需场景图改名保留占位引用、校验失败回滚新建文件", async () => {
    const fixture = await createHealthCheckFixture("r4-p1-6-7");
    tempDirs.push(fixture.tempRoot);

    const sideChar = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "店小二",
      overview: "端茶伙计",
      basePrompt: "清秀青年",
      isMain: false,
    });
    const state = await addStep2SettingVariant(fixture.projectRoot, {
      parentId: sideChar.entityId,
      kind: "state",
      name: "淋雨",
      overview: "肩膀湿透、发梢滴水",
      basePrompt: "湿发青衣",
    });

    const plainScene = await createStep2SettingEntity(fixture.projectRoot, {
      category: "scene",
      name: "走廊",
      overview: "通用木廊",
      basePrompt: "木廊",
      needsImage: false,
    });

    const ws1 = await readStep2SettingsWorkspace(fixture.projectRoot);
    const charEntity = ws1.groups.find((g) => g.category === "character")!.entities.find((e) => e.entityId === sideChar.entityId)!;
    const stateVar = charEntity.variants.find((v) => v.entityId === state.entityId)!;
    expect(stateVar.overview).toBe("肩膀湿透、发梢滴水");

    // D64 起 saveStep2SettingEntity 拒绝直接改主实体名称，改走 previewSettingRename + applySettingRename 原子改名
    await expect(
      saveStep2SettingEntity(fixture.projectRoot, { entityId: sideChar.entityId, name: "老伙计" }),
    ).rejects.toThrow(/改名/u);
    const charRenamePreview = await previewSettingRename(fixture.projectRoot, { entityId: sideChar.entityId, newName: "老伙计" });
    await applySettingRename(fixture.projectRoot, {
      previewId: charRenamePreview.previewId,
      expectedFingerprints: Object.fromEntries(charRenamePreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    const sceneRenamePreview = await previewSettingRename(fixture.projectRoot, { entityId: plainScene.entityId, newName: "后廊" });
    await applySettingRename(fixture.projectRoot, {
      previewId: sceneRenamePreview.previewId,
      expectedFingerprints: Object.fromEntries(sceneRenamePreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });

    const charDoc = await readFile(path.join(fixture.projectRoot, "02_世界设定", "角色", "老伙计", "00_老伙计.md"), "utf8");
    const sceneDoc = await readFile(path.join(fixture.projectRoot, "02_世界设定", "场景", "后廊", "00_后廊.md"), "utf8");
    expect(charDoc).toContain("无（配角不声明三视图）");
    expect(charDoc).not.toContain("@老伙计三视图");
    expect(sceneDoc).toContain("无（通用空间无需独立场景图）");
    expect(sceneDoc).not.toContain("@后廊场景图");

    // P2-8: 若存在重复 ID 导致 verifyAllSettingDocsOrThrow 失败，新建设定会回滚磁盘文件
    const propPathA = path.join(fixture.projectRoot, "02_世界设定", "道具", "甲", "00_甲.md");
    const propPathB = path.join(fixture.projectRoot, "02_世界设定", "道具", "乙", "00_乙.md");
    const dupId = "prop-111111111111111111111111";
    const badPropContentA = `# 甲\n- ID：${dupId}\n`;
    const badPropContentB = `# 乙\n- ID：${dupId}\n`;
    await mkdir(path.dirname(propPathA), { recursive: true });
    await mkdir(path.dirname(propPathB), { recursive: true });
    await writeFile(propPathA, badPropContentA, "utf8");
    await writeFile(propPathB, badPropContentB, "utf8");
    await expect(
      createStep2SettingEntity(fixture.projectRoot, { category: "prop", name: "茶壶" }),
    ).rejects.toThrow();
    expect(await readFile(propPathA, "utf8")).toBe(badPropContentA);
    expect(existsSync(path.join(fixture.projectRoot, "02_世界设定", "道具", "茶壶"))).toBe(false);

    // 同名目录已存在或主文档为不可读取目录时，不得误删既有目录
    const stylePath = path.join(fixture.projectRoot, "02_世界设定", "风格", "水墨", "00_水墨.md");
    await mkdir(stylePath, { recursive: true });
    await expect(
      createStep2SettingEntity(fixture.projectRoot, { category: "style", name: "水墨" }),
    ).rejects.toThrow();
    expect(existsSync(stylePath)).toBe(true);
  });

  it("P1-8: syncShotReferenceOrder 遇到损坏 shot-overrides.json 抛出 409 且不清空文件", async () => {
    const fixture = await createHealthCheckFixture("r4-p1-8-corrupt");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);
    await mkdir(path.join(fixture.projectRoot, ".cranefilm"), { recursive: true });
    const overridesPath = path.join(fixture.projectRoot, ".cranefilm", "shot-overrides.json");
    const corrupt = "{broken json";
    await writeFile(overridesPath, corrupt, "utf8");

    await expect(
      syncShotReferenceOrder(fixture.projectRoot, "shot-001", "step4", []),
    ).rejects.toMatchObject({ code: "shot-overrides-corrupt", httpStatus: 409 });
    expect(await readFile(overridesPath, "utf8")).toBe(corrupt);
    expect(CascadeEngineError).toBeDefined();
  });

  it("P1-9: adoptReferenceAsSetting 拦截目录与保留元数据，cropReferenceImage 捕获坏图格式", async () => {
    const root = await makeTempDir("avw-r4-p1-9-");
    await mkdir(path.join(root, "assets"), { recursive: true });

    const dotRes = await adoptReferenceAsSetting(root, {
      kind: "foundation",
      stableId: "chr-222222222222222222222222",
      sourceRelativePath: ".",
    });
    expect(dotRes.ok).toBe(false);
    if (!dotRes.ok) expect(dotRes.code).toBe("media-file-missing");

    const dirRes = await adoptReferenceAsSetting(root, {
      kind: "foundation",
      stableId: "chr-222222222222222222222222",
      sourceRelativePath: "assets",
    });
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.code).toBe("media-file-missing");

    const identity = { category: "character" as const, objectId: "chr-222222222222222222222222", purpose: "foundation" };
    const now = new Date().toISOString();
    await writeMediaRecord(root, {
      identity,
      displayName: "测试角色",
      source: "generated",
      active_variants: [{ fileName: "old.png", subtag: "front", enabled: true, status: "accepted" }],
      totalCredits: 12,
      notes: "保留备注",
      candidates: [],
      createdAt: now,
      updatedAt: now,
    });
    const png = buildValidMockPngBuffer(4, 4, [20, 40, 60, 255]);
    const adopted = await adoptReferenceAsSetting(root, {
      kind: "foundation",
      stableId: "chr-222222222222222222222222",
      bytesBase64: png.toString("base64"),
      fileName: "ok.png",
    });
    expect(adopted.ok).toBe(true);
    const savedRecord = await readMediaRecord(root, identity);
    expect(savedRecord?.active_variants).toHaveLength(1);
    expect(savedRecord?.totalCredits).toBe(12);
    expect(savedRecord?.notes).toBe("保留备注");
    expect(mediaRecordPath(identity)).toBeTruthy();

    // cropReferenceImage on palette PNG (colorType=3) now succeeds cleanly (U-076)
    const imported = await importReferenceAsset(root, {
      bytesBase64: buildValidMockPngBuffer(4, 4, [10, 20, 30, 255]).toString("base64"),
      fileName: "base.png",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    await writeFile(path.join(root, imported.item.relativePath), makePalettePng());
    const paletteCrop = await cropReferenceImage(root, {
      referenceId: imported.item.id,
      rect: { x: 0, y: 0, width: 1, height: 1 },
    });
    expect(paletteCrop.ok).toBe(true);

    // cropReferenceImage on 16-bit PNG without croppedPngBase64 -> invalid-media-format (no throw)
    await writeFile(path.join(root, imported.item.relativePath), make16BitPng());
    const badPngCrop = await cropReferenceImage(root, {
      referenceId: imported.item.id,
      rect: { x: 0, y: 0, width: 1, height: 1 },
    });
    expect(badPngCrop.ok).toBe(false);
    if (!badPngCrop.ok) expect(badPngCrop.code).toBe("invalid-media-format");

    // cropReferenceImage on JPEG + supplied PNG with corrupt IHDR -> invalid-media-format (no throw)
    await writeFile(path.join(root, imported.item.relativePath), makeTinyJpeg());
    const corruptPng = Buffer.alloc(30);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(corruptPng, 0);
    corruptPng.write("IHDR", 12);
    const badSuppliedCrop = await cropReferenceImage(root, {
      referenceId: imported.item.id,
      rect: { x: 0, y: 0, width: 2, height: 2 },
      croppedPngBase64: corruptPng.toString("base64"),
    });
    expect(badSuppliedCrop.ok).toBe(false);
    if (!badSuppliedCrop.ok) expect(badSuppliedCrop.code).toBe("invalid-media-format");
  });

  it("P2-1, P2-2, P2-3, P2-6 & P2-7: 补插镜 shot-007a、CRLF create rebase、大小写路径、mediaStatus 归一与同步安全校验", async () => {
    const fixture = await createHealthCheckFixture("r4-p2-all");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);
    await seedExtraShot(fixture.projectRoot, "镜头-007", "主镜", 2);
    await seedExtraShot(fixture.projectRoot, "镜头-007a", "补插", 3);
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);

    // P2-1: shot-007a lookup & creator text sanitization
    expect(sanitizeCreatorText("请查看 shot-007a")).toBe("请查看 第 7a 镜");
    const peek7a = await peekReviewTarget(session, { target: "shot:镜头-007a" });
    expect(peek7a.ok).toBe(true);
    if (peek7a.ok) expect(peek7a.data.exists).toBe(true);
    const peek7aShort = await peekReviewTarget(session, { target: "shot:shot-7a" });
    expect(peek7aShort.ok).toBe(true);
    if (peek7aShort.ok) expect(peek7aShort.data.exists).toBe(true);

    const cat = await buildGenerationCatalog(session);
    expect(cat.ok).toBe(true);
    if (cat.ok) {
      const item7a = cat.data.items.find((item) => item.objectId === "shot-007a");
      expect(item7a?.objectLabel).not.toBe("shot-007a");
    }

    // P2-2: create-mode CRLF match aligns newText to disk
    const newRel = "01_概念策划/crlf-doc.md";
    const diskCrlf = "# 标题\r\n第一行\r\n";
    await writeFile(path.join(fixture.projectRoot, newRel), diskCrlf, "utf8");
    const prop = await session.proposalStore!.save({
      conversationId: "conv-r4",
      title: "测试 CRLF 对齐",
      origin: { userMessage: "测试 CRLF", agentRestatement: "对齐新建文稿换行" },
      requirements: {
        original: [],
        newGoal: "对齐新建文稿换行",
        candidateKeeps: [],
        conflicts: [],
      },
      targets: [
        {
          relPath: newRel,
          mode: "create",
          anchor: { oldText: "" },
          newText: "# 标题\n第一行\n",
          reason: "测试新建文稿 CRLF 对齐",
          baselineSha256: createHash("sha256").update("").digest("hex"),
        },
      ],
    });
    const rebased = await rebaseProposal(session, prop.id);
    expect(rebased.ok).toBe(true);
    const updatedProp = await session.proposalStore!.get(prop.id);
    expect(updatedProp?.targets[0]?.newText).toBe(diskCrlf);

    // P2-3: setting-rename apply tolerates win32 drive-letter casing difference
    const ent = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "阿明",
      overview: "路人",
      basePrompt: "路人",
    });
    const prev = await previewSettingRename(fixture.projectRoot, { entityId: ent.entityId, newName: "阿亮" });
    const toggledRoot = process.platform === "win32" && /^[a-zA-Z]:/u.test(fixture.projectRoot)
      ? `${fixture.projectRoot[0] === fixture.projectRoot[0]!.toUpperCase() ? fixture.projectRoot[0]!.toLowerCase() : fixture.projectRoot[0]!.toUpperCase()}${fixture.projectRoot.slice(1)}`
      : fixture.projectRoot;
    const expectedFingerprints: Record<string, string> = {};
    for (const file of prev.files) expectedFingerprints[file.relPath] = file.beforeSha256;
    const appliedRename = await applySettingRename(toggledRoot, {
      previewId: prev.previewId,
      expectedFingerprints,
    });
    expect(appliedRename.newName).toBe("阿亮");

    // P2-6: cli-data-source mediaStatus normalizes 镜头-001 / shot-1
    const ds = await createCliProjectDataSource(fixture.projectRoot);
    expect(ds.getMediaStatus({ shotId: "镜头-001" }).shotId).toBe("镜头-001");
    expect(ds.getMediaStatus({ shotId: "shot-1" }).shotId).toBe("shot-1");

    // P2-7: assertSafeProjectMediaReferenceSync checks realExt and wraps fs errors
    const badTxt = path.join(fixture.projectRoot, "note.txt");
    await writeFile(badTxt, "not a png", "utf8");
    const linkPng = path.join(fixture.projectRoot, "fake.png");
    const made = await tryCreateSymlink(badTxt, linkPng, "file");
    if (made) {
      expect(() => assertSafeProjectMediaReferenceSync(fixture.projectRoot, "fake.png")).toThrow(SafeMediaRefError);
    }
    expect(() => assertSafeProjectMediaReferenceSync(path.join(fixture.projectRoot, "no-such-root"), "a.png")).toThrow(SafeMediaRefError);
  });
});
