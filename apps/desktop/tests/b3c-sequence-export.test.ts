// B3-C 测试 1：Step 6 顺序表 v2（.avw/sequence.json）+ 双向时长重算 + 字幕防飘防叠 + 三条零转场导出与原子提交。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { buildSequenceTableView, readSequenceTable, sequenceFilePath, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { buildStaticPreview } from "../src/service/project/static-preview.js";
import { buildExportSubtitleCues, renderAss, renderSrt, wrapSubtitleLine } from "../src/service/export/subtitles.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { probeMediaHasAudioStream, resolveFfmpegExecutable, runFfmpegMp4Pipeline } from "../src/service/export/ffmpeg-runner.js";
import { runExportPreflight } from "../src/service/export/preflight.js";
import { translateExportFsError } from "../src/service/export/types.js";
import { runExport } from "../src/service/tasks/export.js";
import { buildJycryptoEnv, createRealJianyingDraftGenerator } from "../src/service/tasks/jianying-draft-runner.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`b3c-seq-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

function box(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "latin1");
  body.copy(out, 8);
  return out;
}

function buildMp4WithSounTrack(seconds: number): Buffer {
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(1000, 12);
  mvhdBody.writeUInt32BE(Math.round(seconds * 1000), 16);
  const hdlrBody = Buffer.alloc(24);
  hdlrBody.write("soun", 8, 4, "latin1");
  const mdia = box("mdia", box("hdlr", hdlrBody));
  const trak = box("trak", mdia);
  const moov = box("moov", Buffer.concat([box("mvhd", mvhdBody), trak]));
  const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1"));
  return Buffer.concat([ftyp, moov]);
}

afterAll(() => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

describe("Step 6 顺序表 v2（schemaVersion 2 · 闪回 · 自由素材 · 双向重算 · 字幕防飘防叠）", () => {
  it("支持同镜闪回复用（usageId）、assets/library/drafts 自由视频引用与路径防穿越、24fps 量化及 >=0.2s 校验", async () => {
    const root = await makeFixture("v2-usages");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });

    // 自由台视频资源落到 assets/library/drafts/
    const draftDir = path.join(root, "assets", "library", "drafts");
    mkdirSync(draftDir, { recursive: true });
    // 复制镜头-001 的合法 mp4 字节作为自由视频夹具
    const srcMp4 = path.join(root, "outputs", "video", "镜头-001", "镜头-001_v001_c01.mp4");
    const freeMp4 = path.join(draftDir, "free-cutaway.mp4");
    writeFileSync(freeMp4, readFileSync(srcMp4));

    // 越界路径必须结构化拒绝
    const badPath = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        usages: [
          {
            usageId: "u-bad",
            shotId: "draft:escape",
            storyboardIds: [],
            clipType: "video",
            draftRelativePath: "assets/library/drafts/../../secret.mp4",
          },
        ],
      }),
    );
    expect(badPath.ok).toBe(false);
    if (!badPath.ok) expect(badPath.error.code).toBe("sequence-invalid-draft-path");

    // 低于 0.2s 的有效裁切必须结构化拒绝
    const tooShort = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        usages: [
          { usageId: "u-short", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 1.0, trimEndSeconds: 1.1 },
        ],
      }),
    );
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) expect(tooShort.error.code).toBe("sequence-invalid-trim");

    // 闪回两次引用 shot-001 + 自由视频 + audioTracksExtension 静默保留
    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "flashback-a", shotId: "shot-001", storyboardIds: ["storyboard-01"], trimStartSeconds: 0.5, trimEndSeconds: 2.5 },
          { usageId: "draft-mid", shotId: "draft:free-cutaway", storyboardIds: [], clipType: "video", draftRelativePath: "assets/library/drafts/free-cutaway.mp4", audioEnabled: false, audioVolume: 0 },
          { usageId: "flashback-b", shotId: "shot-001", storyboardIds: ["storyboard-01"], trimStartSeconds: 3.0, trimEndSeconds: 4.5, fitModeOverride: "cover", note: "闪回二次入画" },
        ],
        subtitles: [
          { id: "sub-1", primaryText: "你好 cinematic world", secondaryText: "Hello world", speaker: "主角", anchorUsageId: "flashback-a", offsetStart: 0.2, offsetEnd: 1.8 },
        ],
        audioTracksExtension: {
          tracks: [{ id: "bgm-1", kind: "bgm", startSeconds: 0, volume: 0.3, label: "预留音轨" }],
        },
      }),
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.view.usages).toHaveLength(3);
    expect(written.view.usages[0]?.usageId).toBe("flashback-a");
    expect(written.view.usages[1]?.draftRelativePath).toBe("assets/library/drafts/free-cutaway.mp4");
    expect(written.view.usages[2]?.usageId).toBe("flashback-b");
    expect(written.view.audioTracksExtension.tracks[0]?.id).toBe("bgm-1");

    const disk = JSON.parse(readFileSync(sequenceFilePath(root), "utf8")) as { schemaVersion: number; subtitles: Array<{ absStart: null; absEnd: null }> };
    expect(disk.schemaVersion).toBe(2);
    expect(disk.subtitles[0]?.absStart).toBeNull();
    expect(disk.subtitles[0]?.absEnd).toBeNull();
    // 绝不读写 CLI 06_执行计划
    expect(existsSync(path.join(root, "06_执行计划", "00_粗剪顺序表.md"))).toBe(false);
  });

  it("换片双向时长重算：变长保留手动出点、轻微变短夹紧并收紧字幕、严重变短红灯阻断且不静默归零", async () => {
    const root = await makeFixture("recalc");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });
    await writeVideoCandidate(root, "镜头-002", { version: 1, seconds: 5, reviewStatus: "accepted" });

    // 先写入两段（快照均为 5s）：u1 手动出点 3s；u2 裁切入点 2s..4.5s + 字幕 0..2.5s
    const saved = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u1", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0, trimEndSeconds: 3 },
          { usageId: "u2", shotId: "shot-002", storyboardIds: [], trimStartSeconds: 2, trimEndSeconds: 4.5 },
        ],
        subtitles: [
          { id: "sub-u2", primaryText: "第二段台词", secondaryText: "Line two", speaker: "A", anchorUsageId: "u2", offsetStart: 0, offsetEnd: 2.5 },
        ],
      }),
    );
    expect(saved.ok).toBe(true);

    // 换片：001 变长到 9s，002 轻微变短到 3.5s（有效剩 1.5s >= 0.2s）
    await writeVideoCandidate(root, "镜头-001", { version: 2, seconds: 9, reviewStatus: "accepted" });
    await writeVideoCandidate(root, "镜头-002", { version: 2, seconds: 3.5, reviewStatus: "accepted" });
    const afterSwap = await buildSequenceTableView(root);
    expect(afterSwap.ok).toBe(true);
    if (!afterSwap.ok) return;

    const u1 = afterSwap.view.usages[0]!;
    expect(u1.recalculation?.kind).toBe("lengthened");
    expect(u1.recalculation?.preservedManualOutPoint).toBe(true);
    expect(u1.trimEndSeconds).toBe(3);

    const u2 = afterSwap.view.usages[1]!;
    expect(u2.recalculation?.kind).toBe("slightly-shortened");
    expect(u2.recalculation?.severity).toBe("warning");
    expect(u2.trimEndSeconds).toBe(3.5);
    expect(u2.selection.effectiveSeconds).toBe(1.5);
    // 字幕从 2.5s 严密夹紧到 1.5s，不叠出尾部 0.2s
    const clampedSub = afterSwap.view.subtitles.find((s) => s.id === "sub-u2")!;
    expect(clampedSub.offsetEnd).toBe(1.5);
    expect(clampedSub.clampedByRecalc).toBe(true);

    // 再换片：002 严重变短到 1.5s（小于 u2 入点 2.0s！）→ 红灯阻断，绝不静默变成 0s！
    await writeVideoCandidate(root, "镜头-002", { version: 3, seconds: 1.5, reviewStatus: "accepted" });
    const severelyShort = await buildSequenceTableView(root);
    expect(severelyShort.ok).toBe(true);
    if (!severelyShort.ok) return;
    const u2Blocked = severelyShort.view.usages[1]!;
    expect(u2Blocked.recalculation?.kind).toBe("severely-shortened");
    expect(u2Blocked.recalculation?.severity).toBe("error");
    expect(u2Blocked.recalculationBlocked).toBe(true);
    expect(u2Blocked.selection.effectiveSeconds).toBeNull();
    // 预检直接标红阻断
    const preflight = await runExportPreflight(root, { routes: ["cross-platform"] });
    expect(preflight.canProceed).toBe(false);
    expect(preflight.blockers.some((b) => b.code === "export-recalculation-blocked")).toBe(true);

    // I-2：重新保存 u1（9s）与合法缩短后的 u2（删除 u2 后重存），写入时实时刷新 availableDurationSnapshot，换片提示即时消退
    const refreshed = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0, trimEndSeconds: 3, availableDurationSnapshot: 5 }],
      }),
    );
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(refreshed.view.usages[0]?.availableDurationSnapshot).toBe(9);
      expect(refreshed.view.usages[0]?.recalculation).toBeNull();
    }

    // I-1：并发写入顺序表通过项目写锁串行落地，不互相破坏 JSON
    const [wA, wB] = await Promise.all([
      writeSequenceTable(root, sequencePutInputSchema.parse({ usages: [{ usageId: "lock-a", shotId: "shot-001", storyboardIds: [] }] })),
      writeSequenceTable(root, sequencePutInputSchema.parse({ usages: [{ usageId: "lock-b", shotId: "shot-001", storyboardIds: [], trimEndSeconds: 2 }] })),
    ]);
    expect(wA.ok).toBe(true);
    expect(wB.ok).toBe(true);
    const finalDisk = await readSequenceTable(root);
    expect(finalDisk.status).toBe("ok");
  });

  it("字幕彻底根治 0 秒飘字与英文断词：删镜入待处置区，9:16 ASS 强制 MarginV=220/290", async () => {
    const root = await makeFixture("subs-ass");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "keep", shotId: "shot-001", storyboardIds: [] }],
        subtitles: [
          { id: "orphan-sub", primaryText: "已删镜字幕", secondaryText: "", speaker: "旁白", anchorUsageId: "deleted-id", offsetStart: 0.5, offsetEnd: 2.0 },
          { id: "valid-sub", primaryText: "你好", secondaryText: "This extraordinary cinematic sequence never breaks midword", speaker: "A", anchorUsageId: "keep", offsetStart: 0.2, offsetEnd: 5.5 },
        ],
      }),
    );

    const view = await buildSequenceTableView(root);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    // 被删镜字幕转入 obsoleteSubtitles，absStart/End 与 resolvedAbsStart/End 恒为 null（零飘字）
    const orphan = view.view.obsoleteSubtitles.find((s) => s.id === "orphan-sub")!;
    expect(orphan.absStart).toBeNull();
    expect(orphan.resolvedAbsStart).toBeNull();
    expect(orphan.obsoleteReason).toBe("deleted-clip");

    const active = view.view.subtitles.find((s) => s.id === "valid-sub")!;
    // 5.5s 严密夹紧到片段长度 4s
    expect(active.offsetEnd).toBe(4);
    expect(active.resolvedAbsEnd).toBe(4);

    // 防英文断词折行
    const wrapped = wrapSubtitleLine("This extraordinary cinematic sequence", 20);
    expect(wrapped.every((line) => !line.endsWith("cine") && !line.startsWith("matic"))).toBe(true);
    expect(wrapped.join(" ")).toBe("This extraordinary cinematic sequence");

    const cues = buildExportSubtitleCues(
      [{
        order: 1,
        usageId: "keep",
        shotId: "shot-001",
        shotKey: "场-001/镜头组-001/镜头-001",
        storyboardNames: [],
        clipType: "video",
        fitMode: "contain",
        segmentDirName: "01_镜头-001",
        timelineClipName: "#01_镜头-001_keep",
        sourceDurationSeconds: 4,
        trimStartSeconds: 0,
        trimEndSeconds: 4,
        effectiveSeconds: 4,
        startSeconds: 0,
        endSeconds: 4,
        stagedMediaAbsolutePath: null,
        packageMediaRelativePath: "./01_镜头-001/a.mp4",
        fileName: "a.mp4",
        audioEnabled: true,
        audioVolume: 1,
        missing: false,
      }],
      view.view.subtitles,
    );
    expect(cues).toHaveLength(1);
    expect(cues[0]?.endSeconds).toBe(4);

    const assVertical = renderAss(cues, "9:16");
    expect(assVertical).toContain("PlayResX: 1080");
    expect(assVertical).toContain("PlayResY: 1920");
    expect(assVertical).toMatch(/Style: PrimaryLang,[^\n]*,290,1\n/u);
    expect(assVertical).toMatch(/Style: SecondaryLang,[^\n]*,220,1\n/u);

    const srt = renderSrt(cues, "9:16");
    expect(srt).toContain("00:00:00,200 --> 00:00:04,000");
    expect(srt).not.toContain("已删镜字幕");
  });
});

describe("三条零转场导出、预检分级与剪映/FFmpeg 安全加固", () => {
  it("预检分级：纯未审不冗余要求选缺片策略；intentional_still 不触发缺失警告；真实缺片才出缺片策略", async () => {
    const root = await makeFixture("preflight");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "unreviewed" });

    // 给镜头-002 种入一张关键帧静态图，设为 intentional_still（刻意定格）
    const { describeMediaFile, mediaOutputDirectory, writeMediaRecord } = await import("ai-video-workflow/lib/media-records");
    const kfIdentity = { category: "keyframe" as const, objectId: "镜头-002", purpose: "关键帧-01" };
    const kfDir = path.join(root, mediaOutputDirectory(kfIdentity));
    mkdirSync(kfDir, { recursive: true });
    writeFileSync(path.join(kfDir, "镜头-002_关键帧-01_v001_c01.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const hash = (await describeMediaFile(path.join(kfDir, "镜头-002_关键帧-01_v001_c01.png")))!.sha256;
    const now = new Date().toISOString();
    await writeMediaRecord(root, {
      identity: kfIdentity,
      displayName: "静图",
      source: "imported",
      currentSelection: "镜头-002_关键帧-01_v001_c01.png",
      candidates: [{ version: 1, candidate: 1, fileName: "镜头-002_关键帧-01_v001_c01.png", selected: true, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", sha256: hash }],
      createdAt: now,
      updatedAt: now,
    });

    await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u1", shotId: "shot-001", storyboardIds: [], clipType: "video" },
          { usageId: "u2", shotId: "shot-002", storyboardIds: ["storyboard-01"], clipType: "intentional_still" },
        ],
      }),
    );

    const noMissingReport = await runExportPreflight(root, { routes: ["cross-platform"] });
    expect(noMissingReport.canProceed).toBe(true);
    expect(noMissingReport.missingCount).toBe(0);
    expect(noMissingReport.unreviewedCount).toBe(1);
    expect(noMissingReport.intentionalStillCount).toBe(1);
    expect(noMissingReport.needsMissingStrategyChoice).toBe(false);
    expect(noMissingReport.warnings.some((w) => w.code === "preflight-missing-videos")).toBe(false);

    // 新增一段缺视频镜头 → needsMissingStrategyChoice 变为 true
    await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u1", shotId: "shot-001", storyboardIds: [], clipType: "video" },
          { usageId: "u3", shotId: "shot-002", storyboardIds: [], clipType: "video" },
        ],
      }),
    );
    const withMissingReport = await runExportPreflight(root, { routes: ["cross-platform"] });
    expect(withMissingReport.missingCount).toBe(1);
    expect(withMissingReport.needsMissingStrategyChoice).toBe(true);
  });

  it("同卷暂存原子改名 + 取消清理 .tmp-export + 三路线流水线 + OTIO/FCP7 唯一 clip 名与零转场", async () => {
    const root = await makeFixture("routes");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u-first", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0, trimEndSeconds: 2 },
          { usageId: "u-reused", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 2, trimEndSeconds: 4 },
        ],
        subtitles: [
          { id: "s1", primaryText: "第一句", secondaryText: "First", speaker: "A", anchorUsageId: "u-first", offsetStart: 0.2, offsetEnd: 1.5 },
        ],
      }),
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const fp = written.view.sequenceFingerprint!;

    // 验证取消导出清理 .tmp-export-*，绝不落成片交付-* 目录
    const cancelCtrl = new AbortController();
    const fake1 = createFakeDraftGenerator();
    await expect(
      runExport({
        projectRoot: root,
        input: { sequenceFingerprint: fp, routes: ["cross-platform", "jianying-draft"] },
        signal: cancelCtrl.signal,
        onStageUpdate: vi.fn(),
        draftGenerator: fake1.generator,
        beforeAtomicCommit: async () => {
          cancelCtrl.abort();
        },
      }),
    ).rejects.toThrow();
    const afterCancel = readdirSync(path.join(root, "导出"));
    expect(afterCancel.some((n) => n.startsWith(".tmp-export-"))).toBe(false);
    expect(afterCancel.some((n) => n.startsWith("成片交付-"))).toBe(false);
    expect(fake1.requests).toHaveLength(0);

    // 验证三路线完整跑通（使用离线 FFmpeg 执行器桩，绝不消耗真实算力/外网，校验 h264_mf -> libopenh264 回退与 Windows 冒号转义）
    const capturedFfmpegArgs: string[][] = [];
    let callIdx = 0;
    const ffmpegStub = vi.fn(async (_exe: string, args: string[]) => {
      capturedFfmpegArgs.push(args);
      callIdx += 1;
      // 第 1 次模拟 h264_mf 不可用，触发自动回退 libopenh264
      if (callIdx === 1 && args.includes("h264_mf")) {
        return { ok: false, stderr: "h264_mf encoder unavailable", exitCode: 1 };
      }
      const outPath = args[args.length - 1]!;
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from("fake-mp4-output-bytes"));
      return { ok: true, stderr: "", exitCode: 0 };
    });

    const eventsOrder: string[] = [];
    const fake2 = createFakeDraftGenerator();
    const wrappedDraftGenerator: typeof fake2.generator = async (req) => {
      // 路线 3 运行时，路线 1/2 必须已完成原子改名落盘，且无 .tmp-export- 残留
      const dirs = readdirSync(path.join(root, "导出"));
      expect(dirs.some((d) => d.startsWith("成片交付-"))).toBe(true);
      expect(dirs.some((d) => d.startsWith(".tmp-export-"))).toBe(false);
      eventsOrder.push("route3-jianying");
      return fake2.generator(req);
    };

    const res = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: fp, routes: ["cross-platform", "ffmpeg-mp4", "jianying-draft"], burnSubtitles: true },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: wrappedDraftGenerator,
      ffmpegExecutor: ffmpegStub,
      skipFfmpegBinaryCheck: true,
      beforeAtomicCommit: async () => {
        eventsOrder.push("before-atomic-commit-route1-2");
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(eventsOrder).toEqual(["before-atomic-commit-route1-2", "route3-jianying"]);
    expect(existsSync(res.data.otioPath!)).toBe(true);
    expect(existsSync(res.data.fcp7XmlPath!)).toBe(true);
    expect(existsSync(res.data.srtPath!)).toBe(true);
    expect(existsSync(res.data.assPath!)).toBe(true);
    expect(existsSync(res.data.mp4Path!)).toBe(true);

    // 检查 OTIO & FCP7 唯一 clip 名且零转场
    const otio = JSON.parse(readFileSync(res.data.otioPath!, "utf8")) as {
      tracks: { children: Array<{ children: Array<{ OTIO_SCHEMA: string; name: string }> }> };
    };
    const clipNames = otio.tracks.children[0]!.children.map((c) => c.name);
    expect(new Set(clipNames).size).toBe(2);
    expect(clipNames[0]).toContain("u-first");
    expect(clipNames[1]).toContain("u-reused");
    expect(otio.tracks.children[0]!.children.every((c) => c.OTIO_SCHEMA !== "Transition.1")).toBe(true);

    const fcpXml = readFileSync(res.data.fcp7XmlPath!, "utf8");
    expect(fcpXml).not.toContain("<transitionitem>");
    expect(fcpXml).toContain("u-first");
    expect(fcpXml).toContain("u-reused");

    // 检查 FFmpeg 参数数组包含 setsar=1、fps=24、yuv420p、48000、libopenh264 回退、安全 ass= 烧录与 +faststart
    const flatArgs = capturedFfmpegArgs.map((a) => a.join(" "));
    expect(flatArgs.some((line) => line.includes("setsar=1") && line.includes("fps=24") && line.includes("yuv420p"))).toBe(true);
    expect(flatArgs.some((line) => line.includes("libopenh264"))).toBe(true);
    const concatCmd = capturedFfmpegArgs[capturedFfmpegArgs.length - 1]!.join(" ");
    expect(concatCmd).toContain("+faststart");
    expect(concatCmd).toContain("ass=subtitles.ass");
    expect(concatCmd).not.toContain("-safe 0");
  });

  it("Windows 错误映射大白话、FFmpeg 缺失友好提示、以及剪映 jycrypto 环境变量白名单", async () => {
    expect(translateExportFsError(Object.assign(new Error("no space"), { code: "ENOSPC" })).code).toBe("export-disk-full");
    expect(translateExportFsError(Object.assign(new Error("perm"), { code: "EACCES" })).code).toBe("export-permission-denied");
    expect(translateExportFsError(Object.assign(new Error("busy"), { code: "EBUSY" })).code).toBe("export-file-busy");

    const missingFfmpeg = resolveFfmpegExecutable({ configuredPath: "Z:/no-such/ffmpeg.exe", bundledSearchRoots: ["Z:/none"], env: {} });
    expect(missingFfmpeg.found).toBe(false);
    expect(missingFfmpeg.message).toContain("FFmpeg");

    const leakedEnv = buildJycryptoEnv("D:/JianyingPro/5.9", {
      SYSTEMROOT: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      TEMP: "D:\\Temp",
      TMP: "D:\\Temp",
      OPENAI_API_KEY: "sk-must-not-leak",
      SECRET_TOKEN: "top-secret",
    });
    expect(leakedEnv).toEqual({
      JY_DIR: "D:/JianyingPro/5.9",
      SYSTEMROOT: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      TEMP: "D:\\Temp",
      TMP: "D:\\Temp",
    });
    expect("OPENAI_API_KEY" in leakedEnv).toBe(false);
    expect("SECRET_TOKEN" in leakedEnv).toBe(false);

    // 验证剪映 runner 9:16 继承 + 去重复制 + 字幕轨 + 索引原子写入与失败恢复
    const root = await makeFixture("jy-stub");
    const draftsRoot = path.join(root, ".tmp-jy-drafts");
    mkdirSync(draftsRoot, { recursive: true });
    const indexPath = path.join(draftsRoot, "root_meta_info.json");
    writeFileSync(indexPath, JSON.stringify({ all_draft_store: [], draft_ids: 0 }), "utf8");
    const jyBinDir = path.join(root, ".tmp-jy-app");
    mkdirSync(jyBinDir, { recursive: true });
    const fakeExe = path.join(jyBinDir, "jycrypto.exe");
    writeFileSync(fakeExe, "stub");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });

    const { createHash } = await import("node:crypto");
    writeFileSync(path.join(jyBinDir, "videoeditor.dll"), "fake-dll");
    const fakeProfile = { jianying: "5.9", sha256: createHash("sha256").update("fake-dll").digest("hex"), appVersion: "5.9.0", newVersion: "110.0.0" };

    const generator = createRealJianyingDraftGenerator({
      discoverJianyingDir: () => jyBinDir,
      resolveJianyingProfile: async () => ({ profile: fakeProfile, issues: [] }),
      resolveJycryptoPath: () => fakeExe,
      jianyingIsRunning: () => false,
      defaultJianyingIndexFilePath: () => indexPath,
      draftsRootFromIndex: async () => draftsRoot,
      runJycrypto: (_exe, _jyDir, args) => {
        if (args[0] === "self") return { ok: true, output: "match=1" };
        if (args[0] === "enc") {
          writeFileSync(args[2]!, readFileSync(args[1]!));
          return { ok: true, output: "roundtrip=1" };
        }
        return { ok: false, output: "err" };
      },
    });

    const srcFile = path.join(root, "outputs", "video", "镜头-001", "镜头-001_v001_c01.mp4");
    const outcome = await generator({
      projectRoot: root,
      draftName: "avw-9x16-test",
      aspectRatio: "9:16",
      skipped: [],
      subtitles: [{ id: "c1", anchorUsageId: "u1", speaker: "A", primaryText: "竖屏台词", secondaryText: "Vertical", startSeconds: 0, endSeconds: 2 }],
      segments: [
        {
          trimStartMicros: 0,
          sourceDurationMicros: 4_000_000,
          segment: {
            row: { cutOrder: 1, watchOrder: 1, shotKey: "镜头-001", storyboardNames: [], videoFile: "镜头-001_v001_c01.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 2, startSeconds: 0, endSeconds: 2 },
            sourceAbsolutePath: srcFile,
            durationMicros: 2_000_000,
            targetStartMicros: 0,
            videoSize: { width: 1080, height: 1920 },
          },
        },
        {
          trimStartMicros: 2_000_000,
          sourceDurationMicros: 4_000_000,
          segment: {
            row: { cutOrder: 2, watchOrder: 2, shotKey: "镜头-001", storyboardNames: [], videoFile: "镜头-001_v001_c01.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 2, startSeconds: 2, endSeconds: 4 },
            sourceAbsolutePath: srcFile,
            durationMicros: 2_000_000,
            targetStartMicros: 2_000_000,
            videoSize: { width: 1080, height: 1920 },
          },
        },
      ],
    });
    expect(outcome.generated).toBe(true);
    if (!outcome.generated) return;
    const plainContent = JSON.parse(readFileSync(path.join(outcome.draftDir, ".avw", "draft_content.plain.json"), "utf8")) as {
      canvas_config: { width: number; height: number };
      tracks: Array<{ type: string }>;
      materials: { texts: unknown[] };
    };
    expect(plainContent.canvas_config).toEqual({ width: 1080, height: 1920 });
    expect(plainContent.tracks.some((t) => t.type === "text")).toBe(true);
    expect(plainContent.materials.texts).toHaveLength(1);
    expect(readdirSync(path.join(outcome.draftDir, "materials", "video"))).toEqual(["镜头-001_v001_c01.mp4"]);

    // B-5：真正调用 runExport 仅勾路线 3（不勾路线 1/2），验证直读项目源 + SHA-256 核验 + 生成剪映草稿且不生成 .otio/.mp4
    await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "jy-only-1", shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0, trimEndSeconds: 2 }],
      }),
    );
    const jyView = await buildSequenceTableView(root);
    if (!jyView.ok) throw new Error("unexpected");
    const route3Only = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: jyView.view.sequenceFingerprint!, routes: ["jianying-draft"], aspectRatio: "9:16" },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: generator,
    });
    expect(route3Only.ok).toBe(true);
    if (route3Only.ok) {
      expect(route3Only.data.jianying.generated).toBe(true);
      expect(route3Only.data.otioPath).toBeUndefined();
      expect(route3Only.data.mp4Path).toBeUndefined();
    }
  });

  it("B-3 + I-3 + I-4：placeholder_still 进入 OTIO/FCP7/字幕/FFmpeg -loop 1；无声与有声 MP4 探测补 anullsrc；落盘前净删 .ffmpeg-parts 与 .burn-subtitles.ass", async () => {
    const root = await makeFixture("still-and-audio");
    // 1. shot-001：无声 AI 视频（无 soun atom）
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    // 2. shot-002：带有声轨（soun atom）的 MP4
    await writeVideoCandidate(root, "镜头-002", { version: 1, seconds: 3, reviewStatus: "accepted" });
    const { describeMediaFile, mediaOutputDirectory, writeMediaRecord, readMediaRecord } = await import("ai-video-workflow/lib/media-records");
    const voicedFile = path.join(root, mediaOutputDirectory({ category: "video", objectId: "镜头-002", purpose: "视频" }), "镜头-002_v001_c01.mp4");
    writeFileSync(voicedFile, buildMp4WithSounTrack(3));
    const voicedDesc = await describeMediaFile(voicedFile);
    const voicedRec = await readMediaRecord(root, { category: "video", objectId: "镜头-002", purpose: "视频" });
    if (voicedRec && voicedDesc) {
      voicedRec.candidates[0]!.sha256 = voicedDesc.sha256;
      await writeMediaRecord(root, voicedRec);
    }

    // 3. shot-001 闪回设成 placeholder_still 配关键帧 PNG（不取视频）
    const kfId = { category: "keyframe" as const, objectId: "镜头-001", purpose: "关键帧-01" };
    const kfDir = path.join(root, mediaOutputDirectory(kfId));
    mkdirSync(kfDir, { recursive: true });
    const stillPng = path.join(kfDir, "镜头-001_关键帧-01_v001_c01.png");
    writeFileSync(stillPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const kfHash = (await describeMediaFile(stillPng))!.sha256;
    const kfNow = new Date().toISOString();
    await writeMediaRecord(root, {
      identity: kfId,
      displayName: "暂代静图",
      source: "imported",
      currentSelection: "镜头-001_关键帧-01_v001_c01.png",
      candidates: [{ version: 1, candidate: 1, fileName: "镜头-001_关键帧-01_v001_c01.png", selected: true, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", sha256: kfHash }],
      createdAt: kfNow,
      updatedAt: kfNow,
    });

    const seq = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u-silent", shotId: "shot-001", storyboardIds: [] },
          { usageId: "u-voiced", shotId: "shot-002", storyboardIds: [] },
          { usageId: "u-placeholder-still", shotId: "shot-001", storyboardIds: [], clipType: "placeholder_still", trimStartSeconds: 0, trimEndSeconds: 2.5 },
        ],
        subtitles: [
          { id: "sub-still", primaryText: "静图对白", secondaryText: "Still line", speaker: "A", anchorUsageId: "u-placeholder-still", offsetStart: 0.2, offsetEnd: 2.2 },
        ],
      }),
    );
    expect(seq.ok).toBe(true);
    if (!seq.ok) return;

    const capturedArgs: string[][] = [];
    const ffmpegStub = vi.fn(async (_exe: string, args: string[]) => {
      capturedArgs.push(args);
      const out = args[args.length - 1]!;
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, Buffer.from("mp4-data"));
      return { ok: true, stderr: "", exitCode: 0 };
    });

    // 3a. 跨平台 + FFmpeg（验证 placeholder_still 进 OTIO/FCP7/字幕/FFmpeg -loop 1 + 无声/有声流分流 + 清理 .ffmpeg-parts）
    const res1 = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: seq.view.sequenceFingerprint!, routes: ["cross-platform", "ffmpeg-mp4"], missingStrategy: "still-placeholder", burnSubtitles: true },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: createFakeDraftGenerator().generator,
      ffmpegExecutor: ffmpegStub,
      skipFfmpegBinaryCheck: true,
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;

    const otioTxt = readFileSync(res1.data.otioPath!, "utf8");
    const fcpTxt = readFileSync(res1.data.fcp7XmlPath!, "utf8");
    const srtTxt = readFileSync(res1.data.srtPath!, "utf8");
    expect(otioTxt).toContain("u-placeholder-still");
    expect(fcpTxt).toContain("u-placeholder-still");
    expect(srtTxt).toContain("静图对白");
    expect(res1.data.totalDurationSeconds).toBeCloseTo(9.5, 4);

    // 验证无声 AI 视频补 anullsrc、有声视频使用 aresample、placeholder_still 使用 -loop 1 + copied png
    expect(capturedArgs[0]!.join(" ")).toContain("anullsrc=channel_layout=stereo:sample_rate=48000");
    expect(capturedArgs[1]!.join(" ")).toContain("aresample=48000");
    expect(capturedArgs[1]!.join(" ")).not.toContain("anullsrc");
    expect(capturedArgs[2]!.join(" ")).toContain("-loop 1");
    expect(capturedArgs[2]!.join(" ")).toContain("镜头-001_关键帧-01_v001_c01.png");
    expect(existsSync(path.join(res1.data.exportDir, ".ffmpeg-parts"))).toBe(false);

    // 3b. 仅选 FFmpeg + 烧录字幕（不选路线 1），核验临时 .burn-subtitles.ass 与 .ffmpeg-parts 在提交前净删
    expect(probeMediaHasAudioStream(voicedFile)).toBe(true);
    const res2 = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: seq.view.sequenceFingerprint!, routes: ["ffmpeg-mp4"], burnSubtitles: true },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: createFakeDraftGenerator().generator,
      ffmpegExecutor: ffmpegStub,
      skipFfmpegBinaryCheck: true,
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(existsSync(res2.data.mp4Path!)).toBe(true);
    expect(existsSync(path.join(res2.data.exportDir, ".ffmpeg-parts"))).toBe(false);
    expect(existsSync(path.join(res2.data.exportDir, ".burn-subtitles.ass"))).toBe(false);
  });
});
