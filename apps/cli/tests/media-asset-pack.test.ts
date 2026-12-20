import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { TRANSITION_FRAMES_DIR } from "../src/lib/constants.js";
import { discoverAnchorAssets, buildVideoRefs } from "../src/lib/libtv/assets.js";
import { referenceMediaIdentity } from "../src/lib/libtv/media-bridge.js";
import {
  activeMediaCandidates,
  activeMediaVariants,
  primaryMediaCandidate
} from "../src/lib/media-human-state.js";
import { importBatchMediaFiles, ingestMediaFiles, resolveMediaIngestTarget } from "../src/lib/media-ingest.js";
import { inspectProjectReferences } from "../src/lib/media-backup.js";
import { pruneMediaFiles } from "../src/lib/media-prune.js";
import {
  canonicalMediaObjectId,
  deriveProcessMediaDirectory,
  existingMediaVersions,
  markShotVideoProgress,
  matchMediaFileName,
  mediaCategoryLabels,
  mediaOutputDirectory,
  parseMediaRecord,
  readMediaRecord,
  renderMediaOverview,
  renderMediaRecord,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { renderMediaReviewFiles } from "../src/lib/obsidian/media-viewer.js";
import { transitionFramesDir } from "../src/lib/paths.js";
import {
  declaredReferenceAssetTokens,
  extractBoundReferenceAssets,
  extractReferenceAssets
} from "../src/lib/reference-assets.js";
import type { VerificationIssue } from "../src/lib/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.remove(dir);
  }
});

describe("Module 3: Multi-variant asset packs, batch ingest, transition slots & video progress", () => {
  it("keeps backward compatibility and supports dual-mode active_variants[], subtag, known_defects[], and credits", async () => {
    const projectRoot = await makeTempDir("avw-dual-mode-");

    // 1. Legacy record without new fields
    const legacyRecord: MediaRecord = {
      identity: {
        category: "character",
        objectId: "角色-001",
        purpose: "三视图",
        mediaDir: "02_世界设定/_媒体/角色"
      },
      displayName: "阿岚三视图",
      source: "generated",
      currentSelection: "角色-001_三视图_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "角色-001_三视图_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: 4,
          sha256: "abcd"
        }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const legacyMd = renderMediaRecord(legacyRecord);
    expect(legacyMd).not.toContain("启用清单:");
    expect(legacyMd).not.toContain("总积分:");
    const parsedLegacy = parseMediaRecord(legacyMd);
    expect(parsedLegacy?.active_variants).toBeUndefined();
    expect(parsedLegacy?.totalCredits).toBeUndefined();
    expect(parsedLegacy?.currentSelection).toBe("角色-001_三视图_v001_c01.png");

    // 2. Multi-variant asset pack record
    const mediaDir = path.join(projectRoot, "02_世界设定", "_媒体", "角色");
    await fs.ensureDir(mediaDir);
    await fs.writeFile(path.join(mediaDir, "老陈_三视图_v001_c01.png"), Buffer.from("img-1"));
    await fs.writeFile(path.join(mediaDir, "老陈_三视图_v002_c01.png"), Buffer.from("img-2"));
    await fs.writeFile(path.join(mediaDir, "老陈_三视图_v003_c01.png"), Buffer.from("img-3"));

    const packRecord: MediaRecord = {
      identity: {
        category: "character",
        objectId: "老陈",
        purpose: "三视图",
        mediaDir: "02_世界设定/_媒体/角色"
      },
      displayName: "老陈多装束资产包",
      source: "imported",
      active_variants: [
        {
          fileName: "老陈_三视图_v001_c01.png",
          subtag: "@老陈_出行鸭舌帽夹克三视图",
          enabled: true,
          status: "accepted",
          known_defects: ["左肩帽檐反光偏强"]
        },
        {
          fileName: "老陈_三视图_v002_c01.png",
          subtag: "@老陈_居家毛衣三视图",
          enabled: true,
          status: "unreviewed"
        }
      ],
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "老陈_三视图_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          subtag: "@老陈_出行鸭舌帽夹克三视图",
          known_defects: ["左肩帽檐反光偏强"],
          bytes: 5
        },
        {
          version: 2,
          candidate: 1,
          fileName: "老陈_三视图_v002_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: false,
          subtag: "@老陈_居家毛衣三视图",
          bytes: 5
        },
        {
          version: 3,
          candidate: 1,
          fileName: "老陈_三视图_v003_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: false,
          bytes: 5
        }
      ],
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z"
    };

    await writeMediaRecord(projectRoot, packRecord);
    const reread = await readMediaRecord(projectRoot, packRecord.identity);
    expect(reread?.active_variants).toHaveLength(2);
    expect(reread?.active_variants?.[0]?.known_defects).toEqual(["左肩帽檐反光偏强"]);
    expect(reread?.candidates[0]?.subtag).toBe("@老陈_出行鸭舌帽夹克三视图");

    // verifyMediaRecords passes for valid multi-variant record
    const validIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, validIssues);
    expect(validIssues).toEqual([]);

    // primaryMediaCandidate & active helpers & overview
    expect(primaryMediaCandidate(reread!)?.fileName).toBe("老陈_三视图_v001_c01.png");
    expect(activeMediaVariants(reread!)).toHaveLength(2);
    expect(activeMediaCandidates(reread!)).toHaveLength(2);
    const overview = renderMediaOverview([reread!]);
    expect(overview).toContain("已启用 2 张视角图");
    expect(overview).toContain("@老陈_出行鸭舌帽夹克三视图");
    expect(overview).toContain("左肩帽檐反光偏强");

    // pruneMediaFiles NEVER deletes enabled active_variants[] even if candidate is rejected + selected:false
    const pruneResult = await pruneMediaFiles({ projectRoot, dryRun: false });
    expect(pruneResult.items.map((item) => item.candidate.fileName)).toEqual(["老陈_三视图_v003_c01.png"]);
    expect(await fs.pathExists(path.join(mediaDir, "老陈_三视图_v002_c01.png"))).toBe(true);
    expect(await fs.pathExists(path.join(mediaDir, "老陈_三视图_v003_c01.png"))).toBe(false);

    // verifyMediaRecords catches missing active_variants fileName & invalid known_defects
    const brokenRecord: MediaRecord = {
      ...packRecord,
      active_variants: [
        {
          fileName: "不存在的视角图.png",
          enabled: true,
          status: "accepted"
        }
      ]
    };
    await writeMediaRecord(projectRoot, brokenRecord);
    const brokenIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, brokenIssues);
    expect(brokenIssues.some((issue) => issue.code === "media-record-selection-missing")).toBe(true);

    const recordFile = path.join(projectRoot, "素材记录", "老陈_三视图.md");
    const rawContent = await fs.readFile(recordFile, "utf8");
    await fs.writeFile(
      recordFile,
      rawContent.replace("文件: 老陈_三视图_v001_c01.png", "已知瑕疵: 不是数组\n    文件: 老陈_三视图_v001_c01.png"),
      "utf8"
    );
    const invalidDefectsIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, invalidDefectsIssues);
    expect(invalidDefectsIssues.some((issue) => issue.code === "invalid-media-record")).toBe(true);
  });

  it("allocates per-asset independent vNNN versions without cross-asset pollution and supports shot-007a", async () => {
    const projectRoot = await makeTempDir("avw-version-isolation-");
    const propDir = path.join(projectRoot, "02_世界设定", "_媒体", "道具");
    const charDir = path.join(projectRoot, "02_世界设定", "_媒体", "角色");
    await fs.ensureDir(propDir);
    await fs.ensureDir(charDir);

    // Existing v014 prop file and v005 subtag character file on disk
    await fs.writeFile(path.join(propDir, "灯笼_道具图_v014_c01.png"), Buffer.from("lantern"));
    await fs.writeFile(path.join(charDir, "老陈_出行鸭舌帽夹克_三视图_v005_c01.png"), Buffer.from("chen-outfit"));

    const teacupIdentity: MediaIdentity = {
      category: "prop",
      objectId: "茶杯",
      purpose: "道具图",
      mediaDir: "02_世界设定/_媒体/道具"
    };
    const lanternIdentity: MediaIdentity = {
      category: "prop",
      objectId: "灯笼",
      purpose: "道具图",
      mediaDir: "02_世界设定/_媒体/道具"
    };
    const chenBaseIdentity: MediaIdentity = {
      category: "character",
      objectId: "老陈",
      purpose: "三视图",
      mediaDir: "02_世界设定/_媒体/角色"
    };
    const chenOutfitIdentity: MediaIdentity = {
      category: "character",
      objectId: "老陈_出行鸭舌帽夹克",
      purpose: "三视图",
      mediaDir: "02_世界设定/_媒体/角色"
    };

    expect(await existingMediaVersions(projectRoot, teacupIdentity)).toEqual([]);
    expect(await existingMediaVersions(projectRoot, lanternIdentity)).toEqual([14]);
    expect(await existingMediaVersions(projectRoot, chenBaseIdentity)).toEqual([]);
    expect(await existingMediaVersions(projectRoot, chenOutfitIdentity)).toEqual([5]);

    // Shot 007a suffix canonicalization and matching
    expect(canonicalMediaObjectId("镜头-007a")).toBe("shot-007a");
    expect(canonicalMediaObjectId("shot-7A")).toBe("shot-007a");
    expect(canonicalMediaObjectId("场-1b")).toBe("scene-001b");
    expect(
      matchMediaFileName("镜头-007a_插镜_关键帧-01_v001_c01.png", {
        category: "keyframe",
        objectId: "shot-007a",
        purpose: "keyframe-01"
      })
    ).toBe(true);

    const kfTarget = await resolveMediaIngestTarget(projectRoot, "镜头-007a/关键帧-01");
    expect(kfTarget.category).toBe("keyframe");
    expect(kfTarget.objectId).toBe("镜头-007a");
    expect(kfTarget.purpose).toBe("关键帧-01");

    const vidTarget = await resolveMediaIngestTarget(projectRoot, "shot-007a");
    expect(vidTarget.category).toBe("video");
    expect(vidTarget.objectId).toBe("镜头-007a");
  });

  it("handles @道具图, @衔接帧 slots, clause-level negation filtering, and transition-frame routing", async () => {
    const projectRoot = await makeTempDir("avw-transition-slot-");

    // Clause-level negation filtering
    const samplePrompt = [
      "排除白天窗光与 @旧油灯道具图，绑定 @老陈_居家毛衣三视图、@老陈家院落场景图、@茶壶道具图，使用 @镜头006尾帧衔接帧",
      "本镜不绑定 @烧纸灰堆道具图；严禁将 @手机道具图 带入；绝不将 @汽车道具图 带入画面；仅保留 @镜头006尾帧_同帧参考图"
    ].join("\n");

    const bound = extractBoundReferenceAssets(samplePrompt, { step: 5 });
    expect(bound.map((t) => t.token)).toEqual([
      "@老陈_居家毛衣三视图",
      "@老陈家院落场景图",
      "@茶壶道具图",
      "@镜头006尾帧衔接帧",
      "@镜头006尾帧_同帧参考图"
    ]);
    expect(bound.find((t) => t.token === "@镜头006尾帧衔接帧")?.kind).toBe("transition-frame");
    expect(bound.find((t) => t.token === "@镜头006尾帧_同帧参考图")?.kind).toBe("scene-image");
    expect(extractReferenceAssets("使用 @镜头006尾帧参考图", { step: 5 })[0]?.kind).toBe("transition-frame");

    // Parenthetical negation stripping & excludeSections: true
    const docWithSectionsAndParens = [
      "## 可复制提示词",
      "绑定 @老陈三视图（不绑定 @烧纸灰堆道具图），同时绑定 @茶壶道具图 (严禁带入 @手机道具图)，参考 @老陈家院落场景图（排除 @汽车道具图）与 @镜头007尾帧衔接帧",
      "",
      "## 负面约束",
      "- 排除：@未绑定的道具图、@多余场景图",
      "",
      "## 六、共同要求",
      "- 本镜不出现 @烧纸灰堆道具图，也不参考 @杂项参考图",
      "",
      "## 自检",
      "- 示例占位 @xx三视图",
      "",
      "## 中文自检",
      "- 示例占位 @yy场景图"
    ].join("\n");

    const boundWithExclusions = extractBoundReferenceAssets(docWithSectionsAndParens, { excludeSections: true });
    expect(boundWithExclusions).toEqual([
      { token: "@老陈三视图", name: "老陈", kind: "character-triview" },
      { token: "@茶壶道具图", name: "茶壶", kind: "prop-image" },
      { token: "@老陈家院落场景图", name: "老陈家院落", kind: "scene-image" },
      { token: "@镜头007尾帧衔接帧", name: "镜头007尾帧", kind: "transition-frame" }
    ]);

    const declared = declaredReferenceAssetTokens(
      "## 衔接帧槽位\n- @镜头006尾帧衔接帧：用于镜头-007开场叠化\n"
    );
    expect(declared.map((t) => t.token)).toContain("@镜头006尾帧衔接帧");

    // Transition directory routing (never pollutes 02_世界设定/)
    expect(mediaCategoryLabels.transition).toBe("衔接帧");
    expect(deriveProcessMediaDirectory({ category: "transition" })).toBe(TRANSITION_FRAMES_DIR);
    expect(
      mediaOutputDirectory({ category: "transition", objectId: "镜头006尾帧", purpose: "衔接帧" })
    ).toBe(TRANSITION_FRAMES_DIR);
    expect(transitionFramesDir(projectRoot)).toBe(path.join(projectRoot, "05_视频生成", "_衔接帧"));

    const bridgeIdentity = referenceMediaIdentity("@镜头006尾帧衔接帧", "transition-frame");
    expect(bridgeIdentity.category).toBe("transition");
    expect(bridgeIdentity.mediaDir).toBe(TRANSITION_FRAMES_DIR);

    // Ingest @镜头006尾帧衔接帧 into 05_视频生成/_衔接帧/
    const srcImg = path.join(projectRoot, "tmp-tail.png");
    await fs.writeFile(
      srcImg,
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-tail-frame")])
    );
    const ingestRes = await ingestMediaFiles({
      projectRoot,
      targets: ["@镜头006尾帧衔接帧"],
      files: [srcImg]
    });
    expect(ingestRes.items[0]?.relativePath).toBe("05_视频生成/_衔接帧/镜头006尾帧_衔接帧_v001_c01.png");
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "_媒体", "衔接帧"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "衔接帧"))).toBe(false);

    // discoverAnchorAssets discovers 05_视频生成/_衔接帧/
    const anchors = await discoverAnchorAssets(projectRoot);
    const transitionAnchor = anchors.find((a) => a.token === "@镜头006尾帧衔接帧");
    expect(transitionAnchor?.kind).toBe("transition-frame");
    expect(transitionAnchor?.localPath).toBe(
      path.join(projectRoot, "05_视频生成", "_衔接帧", "镜头006尾帧_衔接帧_v001_c01.png")
    );

    // obsidian media-viewer renders transition only when present
    const noTransitionRoot = await makeTempDir("avw-viewer-legacy-");
    await writeMediaRecord(noTransitionRoot, {
      identity: { category: "prop", objectId: "茶壶", purpose: "道具图", mediaDir: "02_世界设定/_媒体/道具" },
      displayName: "茶壶",
      source: "imported",
      candidates: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    const legacyPages = await renderMediaReviewFiles(noTransitionRoot);
    const legacyIndex = legacyPages.find((p) => p.vaultPath === "05_素材审阅/00_素材总览.md");
    expect(legacyIndex?.content).not.toContain("衔接帧");

    const withTransitionPages = await renderMediaReviewFiles(projectRoot);
    const withTransitionIndex = withTransitionPages.find((p) => p.vaultPath === "05_素材审阅/00_素材总览.md");
    expect(withTransitionIndex?.content).toContain("## 5. 衔接帧");

    // Step 3 shot-007a discovery in libtv/assets.ts
    const step3ShotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007a");
    await fs.ensureDir(step3ShotDir);
    await fs.writeFile(
      path.join(step3ShotDir, "00_镜头-007a.md"),
      "# 镜头 007a：插镜\n\n- 观看顺序：7\n- 目标时长：5 秒\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(step3ShotDir, "分镜-01.md"),
      "# 分镜-01：插镜\n\n## 三、视频提示词片段\n\n```text\n@镜头006尾帧衔接帧 缓缓推近\n```\n",
      "utf8"
    );
    const videos = await buildVideoRefs(projectRoot);
    expect(videos.some((v) => v.shotId === "shot-007a")).toBe(true);
  });

  it("imports batch media files with per-asset v001, SHA-256 dedup hints, optional approve/enable, and valid records", async () => {
    const projectRoot = await makeTempDir("avw-batch-root-");
    const inboxDir = await makeTempDir("avw-batch-inbox-");

    await fs.ensureDir(path.join(inboxDir, "角色"));
    await fs.ensureDir(path.join(inboxDir, "杂项"));
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpgMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    await fs.writeFile(path.join(inboxDir, "角色", "老陈_出行鸭舌帽夹克三视图.png"), Buffer.concat([pngMagic, Buffer.from("char-img-bytes")]));
    await fs.writeFile(path.join(inboxDir, "老陈家院落场景图.jpg"), Buffer.concat([jpgMagic, Buffer.from("scene-img-bytes")]));
    await fs.writeFile(path.join(inboxDir, "茶壶道具图.png"), Buffer.concat([pngMagic, Buffer.from("prop-img-bytes")]));
    await fs.writeFile(path.join(inboxDir, "镜头006尾帧衔接帧.png"), Buffer.concat([pngMagic, Buffer.from("transition-img-bytes")]));
    await fs.writeFile(path.join(inboxDir, "杂项", "未知物品.png"), Buffer.concat([pngMagic, Buffer.from("prop-img-bytes")])); // duplicate SHA-256 of 茶壶
    await fs.writeFile(path.join(inboxDir, "说明.txt"), "not an image", "utf8");

    // Dry-run first
    const preview = await importBatchMediaFiles({
      projectRoot,
      sourceDir: inboxDir,
      dryRun: true
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.items).toHaveLength(5);
    expect(preview.skipped).toEqual(["说明.txt"]);
    expect(preview.duplicates).toHaveLength(1);
    expect(await fs.pathExists(path.join(projectRoot, "素材记录"))).toBe(false);

    // Real import with --approve and --enable
    const result = await importBatchMediaFiles({
      projectRoot,
      sourceDir: inboxDir,
      approve: true,
      enable: true
    });
    expect(result.dryRun).toBe(false);
    expect(result.items).toHaveLength(5);
    expect(result.items.every((item) => item.version === 1)).toBe(true);
    expect(result.items.find((item) => item.target === "杂项/未知物品.png")?.needsReview).toBe(true);
    expect(result.items.find((item) => item.target === "杂项/未知物品.png")?.category).toBe("prop");
    expect(result.reportPath).toBe("工作记录/批量入库对账清单.md");
    expect(await fs.pathExists(path.join(projectRoot, result.reportPath!))).toBe(true);
    expect(result.reportMarkdown).toContain("SHA-256 去重命中提示");
    expect(result.reportMarkdown).toContain("命中重复");

    const chenRecord = await readMediaRecord(projectRoot, {
      category: "character",
      objectId: "老陈_出行鸭舌帽夹克",
      purpose: "三视图"
    });
    expect(chenRecord?.candidates[0]?.reviewStatus).toBe("accepted");
    expect(chenRecord?.candidates[0]?.selected).toBe(true);
    expect(chenRecord?.active_variants?.[0]).toMatchObject({
      fileName: "老陈_出行鸭舌帽夹克_三视图_v001_c01.png",
      subtag: "@老陈_出行鸭舌帽夹克三视图",
      enabled: true,
      status: "accepted"
    });

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  it("marks shot video progress & credits cleanly without missing-file or selection-missing false positives", async () => {
    const projectRoot = await makeTempDir("avw-video-progress-");

    // Step 1: generated (unreviewed, not-downloaded, 12 credits)
    const genRes = await markShotVideoProgress({
      projectRoot,
      shot: "shot-001",
      status: "generated",
      credits: 12,
      note: "首轮平台已生成"
    });
    expect(genRes.candidate.fileName).toBe("镜头-001_v001_c01.mp4");
    expect(genRes.candidate.platformStatus).toBe("completed");
    expect(genRes.candidate.downloadStatus).toBe("not-downloaded");
    expect(genRes.candidate.reviewStatus).toBe("unreviewed");
    expect(genRes.candidate.selected).toBe(false);
    expect(genRes.totalCredits).toBe(12);

    // Step 2: passed on reused v001 with updated credits
    const passRes = await markShotVideoProgress({
      projectRoot,
      shot: "镜头-001",
      status: "passed",
      credits: 12
    });
    expect(passRes.candidate.version).toBe(1);
    expect(passRes.candidate.selected).toBe(true);
    expect(passRes.candidate.reviewStatus).toBe("accepted");
    expect(passRes.record.currentSelection).toBe(passRes.candidate.fileName);
    expect(passRes.summary).toContain("content assemble");

    // Step 3: add v002 failed with 8 credits -> totalCredits = 20
    const failRes = await markShotVideoProgress({
      projectRoot,
      shot: "001",
      status: "failed",
      version: 2,
      credits: 8,
      note: "平台超限重试失败"
    });
    expect(failRes.candidate.platformStatus).toBe("failed");
    expect(failRes.candidate.failureClass).toBe("remote-failed");
    expect(failRes.totalCredits).toBe(20);

    // Step 4: shot-007a support
    const insertRes = await markShotVideoProgress({
      projectRoot,
      shot: "shot-007a",
      status: "passed",
      credits: 15
    });
    expect(insertRes.recordPath).toBe("素材记录/镜头-007a_视频.md");
    expect(insertRes.record.currentSelection).toBe("镜头-007a_v001_c01.mp4");

    const overview = renderMediaOverview([failRes.record, insertRes.record]);
    expect(overview).toContain("总积分：20");
    expect(overview).toContain("积分 15");

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  it("strips category prefixes, groups multi-variant subjects into one record, and renders readable multi-variant selection (M3 + L1)", async () => {
    const projectRoot = await makeTempDir("avw-batch-group-");
    const sourceDir = await makeTempDir("avw-batch-group-src-");
    const pngHdr = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.writeFile(path.join(sourceDir, "角色_老周_江边深蓝外套三视图.png"), Buffer.concat([pngHdr, Buffer.from("zhou-1")]));
    await fs.writeFile(path.join(sourceDir, "角色_老周_室内灰开衫三视图.png"), Buffer.concat([pngHdr, Buffer.from("zhou-2")]));
    await fs.writeFile(path.join(sourceDir, "场景_老渡口码头_晨雾木船场景图.png"), Buffer.concat([pngHdr, Buffer.from("pier-1")]));
    await fs.writeFile(path.join(sourceDir, "场景_老渡口码头_黄昏石阶场景图.png"), Buffer.concat([pngHdr, Buffer.from("pier-2")]));
    await fs.writeFile(path.join(sourceDir, "道具_铁链挂锁_道具图.png"), Buffer.concat([pngHdr, Buffer.from("lock-1")]));

    const res = await importBatchMediaFiles({
      projectRoot,
      sourceDir,
      approve: true,
      enable: true
    });

    expect(res.items).toHaveLength(5);
    const subtags = res.items.map((item) => item.subtag).sort();
    expect(subtags).toEqual([
      "@老周_室内灰开衫三视图",
      "@老周_江边深蓝外套三视图",
      "@老渡口码头_晨雾木船场景图",
      "@老渡口码头_黄昏石阶场景图",
      "@铁链挂锁_道具图"
    ]);
    // 绝不保留 角色_/场景_/道具_ 分类前缀
    expect(subtags.every((t) => !/^@(?:角色|场景|道具)_/u.test(t))).toBe(true);

    // 同主体多视角合并为一份素材记录
    const zhouRecordPath = path.join(projectRoot, "素材记录", "老周_三视图.md");
    const pierRecordPath = path.join(projectRoot, "素材记录", "老渡口码头_场景图.md");
    const lockRecordPath = path.join(projectRoot, "素材记录", "铁链挂锁_道具图.md");
    expect(await fs.pathExists(zhouRecordPath)).toBe(true);
    expect(await fs.pathExists(pierRecordPath)).toBe(true);
    expect(await fs.pathExists(lockRecordPath)).toBe(true);

    const zhouRaw = await fs.readFile(zhouRecordPath, "utf8");
    // L1: 多视角启用时展示清晰摘要而非 `当前选用: 未选`，且 round-trip 保持 currentSelection undefined
    expect(zhouRaw).toContain("当前选用: 已启用 2 张视角图（多视角包）");
    expect(zhouRaw).not.toContain("当前选用: 未选");

    const parsedZhou = parseMediaRecord(zhouRaw);
    expect(parsedZhou).toBeDefined();
    expect(parsedZhou?.currentSelection).toBeUndefined();
    expect(parsedZhou?.active_variants).toHaveLength(2);
    expect(parsedZhou?.active_variants?.map((v) => v.subtag).sort()).toEqual([
      "@老周_室内灰开衫三视图",
      "@老周_江边深蓝外套三视图"
    ]);

    const verifyIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, verifyIssues);
    expect(verifyIssues).toEqual([]);

    const refCheck = await inspectProjectReferences(projectRoot);
    expect(refCheck.valid).toBe(true);
    expect(refCheck.referencesChecked).toBe(5);
    expect(refCheck.issues).toEqual([]);
  });

  it("writes group-scoped mediaDir in markShotVideoProgress and skips not-downloaded entries in check-media-references (M7)", async () => {
    const projectRoot = await makeTempDir("avw-mark-gen-group-");
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001_渡口", "镜头组-001_码头", "镜头-002_晨雾过江");
    await fs.ensureDir(shotDir);
    await fs.writeFile(path.join(shotDir, "00_镜头-002.md"), "# 镜头 002\n", "utf8");

    const res = await markShotVideoProgress({
      projectRoot,
      shot: "镜头-002",
      status: "passed",
      credits: 800
    });
    expect(res.record.identity.mediaDir).toBe("05_视频生成/场-001_渡口/镜头组-001_码头/镜头-002_晨雾过江");

    const refCheck = await inspectProjectReferences(projectRoot);
    expect(refCheck.valid).toBe(true);
    expect(refCheck.issues).toEqual([]);
    expect(refCheck.lines.some((line) => line.includes("[远端/轻量]") && line.includes("镜头-002_v001_c01.mp4"))).toBe(true);
  });
});
