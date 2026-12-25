// Batch 4 Line 4C 回归测试：Step 6 多画幅/导出对齐/EDL 解析、Step 7 封面裁切/上传/编解码安全/防泄漏、avw-media:// 双点文件名与缓存刷新。
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { afterAll, describe, expect, it, vi } from "vitest";

import { startShellBridge } from "../electron/bridge.js";
import { createAvwMediaHandler } from "../electron/media-protocol.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { runFfmpegMp4Pipeline } from "../src/service/export/ffmpeg-runner.js";
import { buildExportSubtitleCues, renderAss, renderSrt, resolveAspectRatioDimensions } from "../src/service/export/subtitles.js";
import { createProjectSession } from "../src/service/project/session.js";
import { buildSequenceTableView, resolveTimelineSubtitles, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { CoverCropError, decodePngPixels, generateDedicatedMasterCover, parseImageDimensions, renderCleanCoverPng } from "../src/service/publish/cover-crop.js";
import { decodeJpegPixels, decodeWebpPixels } from "../src/service/publish/image-codecs.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { PUBLISH_DIR_NAME, PUBLISH_MARKDOWN_FILES, readPublishWorkspace, writePublishWorkspace } from "../src/service/publish/store.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { runExport } from "../src/service/tasks/export.js";
import { createRealJianyingDraftGenerator } from "../src/service/tasks/jianying-draft-runner.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
const servers: Array<{ close(): Promise<void> }> = [];

afterAll(async () => {
  for (const srv of servers.reverse()) await srv.close();
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`v6-r4c-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

function pngChunk(type: string, data: Buffer): Buffer {
  let c = 0xffffffff;
  const typeBuf = Buffer.from(type, "ascii");
  const payload = Buffer.concat([typeBuf, data]);
  for (let i = 0; i < payload.length; i += 1) {
    c ^= payload[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

describe("F-P1-18：Step 6 多画幅分辨率表、缺失片段时间线口径对齐与 SRT 连续编号", () => {
  it("21:9 / 4:3 / 3:4 / 1:1 在 sequence-store、FCP7XML、ASS 与剪映草稿中不被强折 16:9", async () => {
    expect(resolveAspectRatioDimensions("21:9")).toMatchObject({ width: 2520, height: 1080, isPortrait: false });
    expect(resolveAspectRatioDimensions("4:3")).toMatchObject({ width: 1440, height: 1080, isPortrait: false });
    expect(resolveAspectRatioDimensions("3:4")).toMatchObject({ width: 1080, height: 1440, isPortrait: true });
    expect(resolveAspectRatioDimensions("1:1")).toMatchObject({ width: 1080, height: 1080, isPortrait: false });

    const root = await makeFixture("aspect-21x9");
    const cfgPath = path.join(root, "project.config.yaml");
    const rawCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, rawCfg.replace(/aspect_ratio:\s*["']?[^"'\r\n]+["']?/u, 'aspect_ratio: "21:9"'), "utf8");

    const view = await buildSequenceTableView(root);
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.view.aspectRatio).toBe("21:9");
    }

    const fcpXml = renderFcp7Xml({ name: "21x9-seq", fps: 24, aspectRatio: "21:9", clips: [] });
    expect(fcpXml).toContain("<width>2520</width>");
    expect(fcpXml).toContain("<height>1080</height>");

    const ass = renderAss([], "3:4");
    expect(ass).toContain("PlayResX: 1080");
    expect(ass).toContain("PlayResY: 1440");

    // 剪映草稿继承 21:9 画幅分辨率
    const draftsRoot = path.join(root, ".tmp-jy-drafts");
    mkdirSync(draftsRoot, { recursive: true });
    const indexPath = path.join(draftsRoot, "root_meta_info.json");
    writeFileSync(indexPath, JSON.stringify({ all_draft_store: [], draft_ids: 0 }), "utf8");
    const jyBin = path.join(root, ".tmp-jy-app");
    mkdirSync(jyBin, { recursive: true });
    const fakeExe = path.join(jyBin, "jycrypto.exe");
    writeFileSync(fakeExe, "stub");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 2, reviewStatus: "accepted" });

    const generator = createRealJianyingDraftGenerator({
      discoverJianyingDir: () => jyBin,
      resolveJianyingProfile: async () => ({
        profile: { jianying: "5.9", sha256: "a".repeat(64), appVersion: "5.9.0", newVersion: "110.0.0" },
        issues: [],
      }),
      resolveJycryptoPath: () => fakeExe,
      jianyingIsRunning: () => false,
      defaultJianyingIndexFilePath: () => indexPath,
      draftsRootFromIndex: async () => draftsRoot,
      runJycrypto: (_exe, _dir, args) => {
        if (args[0] === "self") return { ok: true, output: "match=1" };
        if (args[0] === "enc") {
          writeFileSync(args[2]!, readFileSync(args[1]!));
          return { ok: true, output: "roundtrip=1" };
        }
        return { ok: false, output: "err" };
      },
    });
    const out = await generator({
      projectRoot: root,
      draftName: "avw-21x9-test",
      aspectRatio: "21:9",
      skipped: [],
      segments: [{
        trimStartMicros: 0,
        sourceDurationMicros: 2_000_000,
        segment: {
          row: { cutOrder: 1, watchOrder: 1, shotKey: "镜头-001", storyboardNames: [], videoFile: "镜头-001_v001_c01.mp4", videoIdentity: null, availability: "accepted", durationSeconds: 2, startSeconds: 0, endSeconds: 2 },
          sourceAbsolutePath: path.join(root, "outputs", "video", "镜头-001", "镜头-001_v001_c01.mp4"),
          durationMicros: 2_000_000,
          targetStartMicros: 0,
          videoSize: { width: 2520, height: 1080 },
        },
      }],
    });
    expect(out.generated).toBe(true);
    if (out.generated) {
      const content = JSON.parse(readFileSync(path.join(out.draftDir, ".cranefilm", "draft_content.plain.json"), "utf8")) as {
        canvas_config: { width: number; height: number };
      };
      expect(content.canvas_config).toEqual({ width: 2520, height: 1080 });
    }
  });

  it("runFfmpegMp4Pipeline 按 21:9 / 4:3 / 3:4 / 1:1 真实分辨率输出 scale/pad 滤镜参数", async () => {
    const cases: Array<[string, number, number]> = [
      ["21:9", 2520, 1080],
      ["4:3", 1440, 1080],
      ["3:4", 1080, 1440],
      ["1:1", 1080, 1080],
    ];
    for (const [aspectRatio, expectedW, expectedH] of cases) {
      const root = await makeFixture(`ffmpeg-${aspectRatio.replace(":", "x")}`);
      const clipPath = path.join(root, "clip.png");
      writeFileSync(clipPath, Buffer.from("89504e470d0a1a0a", "hex"));
      const recordedVfArgs: string[] = [];
      const result = await runFfmpegMp4Pipeline({
        ffmpegPath: "ffmpeg",
        stagingDir: root,
        aspectRatio,
        fps: 24,
        assPath: null,
        clips: [
          {
            order: 1,
            usageId: "usage-1",
            shotId: "shot-001",
            shotKey: "镜头-001",
            storyboardNames: [],
            clipType: "placeholder_still",
            fitMode: "contain",
            segmentDirName: "01_镜头-001",
            timelineClipName: "01_镜头-001_usage-1",
            sourceDurationSeconds: null,
            trimStartSeconds: 0,
            trimEndSeconds: null,
            effectiveSeconds: 1,
            startSeconds: 0,
            endSeconds: 1,
            stagedMediaAbsolutePath: clipPath,
            packageMediaRelativePath: "./01_镜头-001/clip.png",
            fileName: "clip.png",
            audioEnabled: false,
            audioVolume: 1,
            hasAudioStream: false,
            missing: false,
          },
        ],
        executor: async (_exe, args) => {
          const vfIdx = args.indexOf("-vf");
          if (vfIdx >= 0 && typeof args[vfIdx + 1] === "string") {
            recordedVfArgs.push(args[vfIdx + 1]!);
          }
          const outArg = args[args.length - 1];
          if (outArg) {
            writeFileSync(outArg, Buffer.from("mp4"));
          }
          return { ok: true, stderr: "", exitCode: 0 };
        },
      });
      expect(result.ok).toBe(true);
      expect(recordedVfArgs[0]).toContain(`scale=${expectedW}:${expectedH}`);
      expect(recordedVfArgs[0]).toContain(`pad=${expectedW}:${expectedH}`);
    }
  });

  it("缺失片段时间线游标与说明总时长在 still-placeholder/skip-missing 下均保持严格一致，SRT 跳过空字幕不断号", async () => {
    const root = await makeFixture("missing-timeline");
    // shot-001 缺素材（占位 3s），shot-002 有 4s 视频
    await writeVideoCandidate(root, "镜头-002", { version: 1, seconds: 4, reviewStatus: "accepted" });
    const seqRes = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u-missing", shotId: "shot-001", storyboardIds: [] },
          { usageId: "u-valid", shotId: "shot-002", storyboardIds: [] },
        ],
        subtitles: [
          { id: "sub-on-missing", primaryText: "缺片字幕", secondaryText: "", speaker: "A", anchorUsageId: "u-missing", offsetStart: 0.2, offsetEnd: 1.2 },
          { id: "sub-on-valid", primaryText: "第二段台词", secondaryText: "", speaker: "A", anchorUsageId: "u-valid", offsetStart: 0.5, offsetEnd: 2.0 },
        ],
      }),
    );
    expect(seqRes.ok).toBe(true);
    if (!seqRes.ok) return;

    // 缺片段字幕进待处置；后续片段字幕游标已推进 3s（从 3.5s 开始）
    expect(seqRes.view.obsoleteSubtitles.some((s) => s.id === "sub-on-missing")).toBe(true);
    const validSub = seqRes.view.subtitles.find((s) => s.id === "sub-on-valid");
    expect(validSub?.resolvedAbsStart).toBeCloseTo(3.5, 4);
    expect(validSub?.resolvedAbsEnd).toBeCloseTo(5.0, 4);

    // 导出 still-placeholder：说明合计 7.0 秒（含占位 3.0s + 4.0s），与 totalDurationSeconds=7 一致
    const fp = seqRes.view.sequenceFingerprint!;
    const placeholderExport = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: fp, routes: ["cross-platform"], missingStrategy: "still-placeholder" },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: createFakeDraftGenerator().generator,
    });
    expect(placeholderExport.ok).toBe(true);
    if (placeholderExport.ok) {
      expect(placeholderExport.data.totalDurationSeconds).toBeCloseTo(7, 4);
      const instructions = readFileSync(placeholderExport.data.instructionsPath, "utf8");
      expect(instructions).toContain("00:00.0 – 00:03.0");
      expect(instructions).toContain("00:03.0 – 00:07.0");
      expect(instructions).toContain("7.0 秒");
    }

    // 导出 skip-missing：跳过缺片，总时长 4.0 秒且说明 00:00.0 – 00:04.0
    const skipExport = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: fp, routes: ["cross-platform"], missingStrategy: "skip-missing" },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: createFakeDraftGenerator().generator,
    });
    expect(skipExport.ok).toBe(true);
    if (skipExport.ok) {
      expect(skipExport.data.totalDurationSeconds).toBeCloseTo(4, 4);
      const instructions = readFileSync(skipExport.data.instructionsPath, "utf8");
      expect(instructions).toContain("00:00.0 – 00:04.0");
      expect(instructions).toContain("4.0 秒");
    }

    // SRT 跳过中间空字幕后序号严格连续（1, 2，无断号 3）
    const srt = renderSrt([
      { id: "c1", anchorUsageId: "u1", speaker: "", primaryText: "第一句", secondaryText: "", startSeconds: 0, endSeconds: 1 },
      { id: "c2", anchorUsageId: "u1", speaker: "", primaryText: "   ", secondaryText: "", startSeconds: 1, endSeconds: 2 },
      { id: "c3", anchorUsageId: "u1", speaker: "", primaryText: "第三句", secondaryText: "", startSeconds: 2, endSeconds: 3 },
    ]);
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:01,000\n第一句");
    expect(srt).toContain("2\n00:00:02,000 --> 00:00:03,000\n第三句");
    expect(srt).not.toContain("\n3\n");
    expect(resolveTimelineSubtitles([], []).active).toEqual([]);
    expect(buildExportSubtitleCues([], [])).toEqual([]);
  });
});

describe("F-P1-19 / F-P1-20 / F-P1-21 / F-P2-20：路由、上传、编解码防护、防泄漏与媒体协议", () => {
  it("EDL 路由保留手工编辑清单与 [x] 勾选态，且不把场-002 误当 shotId", async () => {
    const root = await makeFixture("edl-md");
    const edlDir = path.join(root, "06_执行计划");
    mkdirSync(edlDir, { recursive: true });
    writeFileSync(
      path.join(edlDir, "03_剪映后期剪辑清单.md"),
      [
        "# 剪映后期剪辑清单（EDL）",
        "",
        "## 后期剪辑明细表",
        "",
        "| 观看顺序 | 场 | 镜头 | 类别 | 后期处理说明 | 来源 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 0 | 场-002 | — | 黑场/渐亮/切黑 | 全片切黑转入夜戏 | [00_场总览.md](../内容/场-002/00_场总览.md) |",
        "| 1 | 场-001 | 镜头-001 | 转场/叠化 | 人工修订后叠化 1.2 秒 | [镜头.md](../内容/场-001/镜头组-001/镜头-001/镜头.md) |",
        "",
        "## 剪映核对清单",
        "",
        "- [x] 【黑场/渐亮/切黑】场-002：全片切黑转入夜戏",
        "- [x] 【转场/叠化】镜头-001：人工修订后叠化 1.2 秒",
        "",
      ].join("\n"),
      "utf8",
    );

    const session = createProjectSession({ env: {} });
    const config: AccessConfig = { token: "r4c-edl-token", allowedOrigins: [] };
    const server = createServer(createRequestHandler(config, session) as never);
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    servers.push({ close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) });
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: "Bearer r4c-edl-token", "content-type": "application/json" };

    await fetch(`${base}/api/project/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: root }) });
    const res = await (await fetch(`${base}/api/delivery/edl-checklist`, { headers: auth })).json() as {
      ok: boolean;
      data: { totalCount: number; checkedCount: number; items: Array<{ shotId: string; sceneId: string; description: string; checked: boolean }> };
    };
    expect(res.ok).toBe(true);
    const sceneItem = res.data.items.find((i) => i.description.includes("全片切黑转入夜戏"));
    expect(sceneItem).toBeDefined();
    expect(sceneItem?.shotId).toBe("—");
    expect(sceneItem?.sceneId).toBe("scene-002");
    expect(sceneItem?.checked).toBe(true);

    const editedShotItem = res.data.items.find((i) => i.description.includes("人工修订后叠化"));
    expect(editedShotItem).toBeDefined();
    expect(editedShotItem?.shotId).toBe("shot-001");
    expect(editedShotItem?.checked).toBe(true);
  });

  it("封面上传放行 >1MB 本地图片并拦住大小写 .AVW/隐藏文件；PNG 解压炸弹与畸形 JPEG/WebP/IHDR 安全拒绝；16:9 母版为 1920x1080", async () => {
    const root = await makeFixture("cover-sec");
    mkdirSync(path.join(root, ".cranefilm"), { recursive: true });
    const secretInAvw = path.join(root, ".cranefilm", "secret.png");
    writeFileSync(secretInAvw, renderCleanCoverPng(64, 64));

    const hMaster = await generateDedicatedMasterCover({ projectRoot: root, orientation: "16:9" });
    expect(hMaster.width).toBe(1920);
    expect(hMaster.height).toBe(1080);

    // 构造 >1.2MB raw PNG 经 base64（>1.6MB JSON 请求体）验证不被 1MB 上限 413 拦死
    const largePng = renderCleanCoverPng(800, 600);
    // 确保文件体超过 1.1MB（通过写入可安全跳过的 tEXt 辅助块）
    const padChunk = pngChunk("tEXt", Buffer.concat([Buffer.from("Comment\0"), Buffer.alloc(1_150_000, 0x41)]));
    const iendPos = largePng.length - 12;
    const gt1mbPng = Buffer.concat([largePng.subarray(0, iendPos), padChunk, largePng.subarray(iendPos)]);
    expect(gt1mbPng.length).toBeGreaterThan(1_100_000);

    const session = createProjectSession({ env: {} });
    const config: AccessConfig = { token: "r4c-upload-token", allowedOrigins: [] };
    const server = createServer(createRequestHandler(config, session) as never);
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    servers.push({ close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) });
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: "Bearer r4c-upload-token", "content-type": "application/json" };
    await fetch(`${base}/api/project/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: root }) });

    const uploadRes = await fetch(`${base}/api/publish/cover/upload`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ bytesBase64: gt1mbPng.toString("base64"), fileName: "big-cover.png" }),
    });
    expect(uploadRes.status).toBe(200);
    const uploadBody = await uploadRes.json() as { ok: boolean; data?: { width: number; height: number } };
    expect(uploadBody.ok).toBe(true);
    expect(uploadBody.data?.width).toBe(800);
    expect(uploadBody.data?.height).toBe(600);

    // 大小写 .AVW 绕过尝试必须被拒
    const uppercaseAvwPath = path.join(root, ".AVW", "secret.png");
    const avwRes = await fetch(`${base}/api/publish/cover/upload`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ sourceFilePath: uppercaseAvwPath }),
    });
    expect(avwRes.status).toBe(400);

    // PNG 解压炸弹（宣称 10x10 但 IDAT 解压出 500KB）
    const ihdr10 = Buffer.alloc(13);
    ihdr10.writeUInt32BE(10, 0);
    ihdr10.writeUInt32BE(10, 4);
    ihdr10[8] = 8;
    ihdr10[9] = 2;
    const bombPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr10),
      pngChunk("IDAT", deflateSync(Buffer.alloc(500_000, 0))),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngPixels(bombPng)).toThrow(CoverCropError);

    // 伪造 PNG 非 IHDR 块头
    const fakeIhdr = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("ABCD", ihdr10),
    ]);
    expect(parseImageDimensions(fakeIhdr).format).toBe("unknown");

    // 采样因子为 0 的畸形 JPEG 拒绝（防止除零）
    const zeroHvJpg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 8, 0, 8, 0, 8, 1, 1, 0x00, 0,
      0xff, 0xda, 0x00, 0x08, 1, 1, 0x00, 0, 63, 0,
      0x00, 0xff, 0xd9,
    ]);
    expect(() => decodeJpegPixels(zeroHvJpg)).toThrow();

    // 超限尺寸 VP8L WebP 拒绝
    const hugeW = 9000 - 1;
    const hugeH = 15;
    const hugeVp8l = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([20, 0, 0, 0]),
      Buffer.from("WEBP"),
      Buffer.from("VP8L"),
      Buffer.from([5, 0, 0, 0]),
      Buffer.from([
        0x2f,
        hugeW & 0xff,
        ((hugeH & 0x03) << 6) | ((hugeW >> 8) & 0x3f),
        (hugeH >> 2) & 0xff,
        0x10,
      ]),
    ]);
    expect(() => decodeWebpPixels(hugeVp8l)).toThrow();
  });

  it("Step 7 泄漏扫描捕获 shot-007a 与通用盘符路径、快手同抖音对齐、短语标签逗号分隔与核对清单勾选留存", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.enabled = true;
    bundle.platforms.douyin.title = "插镜 shot-007a 泄漏";
    bundle.platforms.douyin.body = "路径 D:\\fixture\\demo\\a.mp4 测试";
    bundle.platforms.kuaishou.enabled = true;
    bundle.platforms.kuaishou.sameAsDouyin = true;
    bundle.platforms.kuaishou.title = "隐藏旧标题 shot-009";
    bundle.platforms.kuaishou.body = "隐藏旧正文";

    const leaks = scanPublishBundleLeaks(bundle);
    expect(leaks.some((l) => l.platformId === "douyin" && l.token === "shot-007a")).toBe(true);
    expect(leaks.some((l) => l.platformId === "douyin" && l.token === "D:\\fixture\\demo\\a.mp4")).toBe(true);
    // 快手勾选同抖音后，抖音已纳入全平台扫描：不重复产出快手镜像告警，也不扫描快手隐藏旧字段 shot-009
    expect(leaks.some((l) => l.platformId === "kuaishou" && l.token === "shot-009")).toBe(false);
    expect(leaks.some((l) => l.platformId === "kuaishou" && l.token === "shot-007a")).toBe(false);

    const cleaned = cleanPublishBundleLeaks(bundle);
    expect(scanPublishBundleLeaks(cleaned)).toHaveLength(0);

    // 往返读写保留多词标签（如 "short film"）与核对清单 [x] 勾选态，并兼容 B 站 / 半角冒号 / 科学计数法
    const root = await makeFixture("pub-roundtrip");
    const pubDir = path.join(root, PUBLISH_DIR_NAME);
    mkdirSync(pubDir, { recursive: true });
    bundle.platforms.youtube.enabled = true;
    bundle.platforms.youtube.tags = ["short film", "AI animation"];
    await writePublishWorkspace(root, bundle);

    // 模拟人工在 00_发布总表.md 勾选第 2 项
    const summaryPath = path.join(pubDir, PUBLISH_MARKDOWN_FILES.summary);
    const summaryBefore = readFileSync(summaryPath, "utf8");
    writeFileSync(
      summaryPath,
      summaryBefore.replace("- [ ] 已完成全平台内部编号扫描，无泄漏残留。", "- [x] 已完成全平台内部编号扫描，无泄漏残留。"),
      "utf8",
    );
    await writePublishWorkspace(root, bundle);
    const summaryAfter = readFileSync(summaryPath, "utf8");
    expect(summaryAfter).toContain("- [x] 已完成全平台内部编号扫描，无泄漏残留。");

    // 验证多词标签无损往返
    const reloaded = await readPublishWorkspace(root);
    expect(reloaded.platforms.youtube.tags).toEqual(["short film", "AI animation"]);

    // 兼容外部 AI 编辑的「B 站」、半角冒号与科学计数法坐标
    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.titles),
      "# 标题文案\n\n## B 站\n\n- 主推标题: B站半角标题\n- 备选标题:\n  - （暂无）\n",
      "utf8",
    );
    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.coverCopy),
      [
        "# 封面文案与裁切清单",
        "",
        "- 主标: 半角主标",
        "- 副标: 半角副标",
        "- 主图路径: 07_发布物料/封面素材/master-16x9.png",
        "- 主图尺寸: 1920x1080",
        "- 当前裁切比例: 16:9",
        "- 16:9: 07_发布物料/封面素材/cover-16x9.png | 区域=1e-7,0,0.5,0.5 | 像素=960x540",
        "",
      ].join("\n"),
      "utf8",
    );
    const extParsed = await readPublishWorkspace(root);
    expect(extParsed.platforms.bilibili.title).toBe("B站半角标题");
    expect(extParsed.cover.coverTitles.main).toBe("半角主标");
    expect(extParsed.cover.crops["16:9"].x).toBeCloseTo(1e-7, 10);
    expect(extParsed.cover.crops["16:9"].exportedWidth).toBe(960);
  });

  it("media-protocol 与 bridge 放行含双点合法文件名 v1..2.png 与安全缓存参数 ?v=...，并保留防穿越边界", async () => {
    const root = await makeFixture("media-dots");
    const outputsDir = path.join(root, "outputs");
    const coverDir = path.join(root, PUBLISH_DIR_NAME, "封面素材");
    mkdirSync(outputsDir, { recursive: true });
    mkdirSync(coverDir, { recursive: true });
    writeFileSync(path.join(outputsDir, "v1..2.png"), renderCleanCoverPng(8, 8));
    writeFileSync(path.join(coverDir, "cover-16x9.png"), renderCleanCoverPng(8, 8));

    const handler = createAvwMediaHandler({
      getProjectRoot: () => root,
      fetchFile: async () => new Response("ok", { status: 200, headers: { "content-type": "image/png" } }),
    });

    const dotRes = await handler(new Request("avw-media://project/outputs/v1..2.png"));
    expect(dotRes.status).toBe(200);

    const cacheBustRes = await handler(new Request("avw-media://project/07_%E5%8F%91%E5%B8%83%E7%89%A9%E6%96%99/%E5%B0%81%E9%9D%A2%E7%B4%A0%E6%9D%90/cover-16x9.png?v=1700000"));
    expect(cacheBustRes.status).toBe(200);
    expect(cacheBustRes.headers.get("Cache-Control")).toBe("no-store");

    // 任意其他 query 参数或含 .. 的 query 参数必须继续拦截 403
    expect((await handler(new Request("avw-media://project/outputs/v1..2.png?evil=1"))).status).toBe(403);
    expect((await handler(new Request("avw-media://project/outputs/v1..2.png?v=.."))).status).toBe(403);
    expect((await handler({ url: "avw-media://project/../secret.png", method: "GET", headers: new Headers() } as unknown as Request)).status).toBe(403);

    // bridge 放行含双点合法文件名路径 / query，拦截路径段 ..
    const bridge = await startShellBridge({ announce: false });
    servers.push(bridge);
    const okBridge = await bridge.apiRequest("GET", "/api/health?file=scene..01.md");
    expect(okBridge.status).toBe(200);
    const badBridge = await bridge.apiRequest("GET", "/api/../secret");
    expect(badBridge.status).toBe(400);
    const badEncodedBridge = await bridge.apiRequest("GET", "/api/%2e%2e/secret");
    expect(badEncodedBridge.status).toBe(400);

    // 验证 symlink 逃逸仍被 media-protocol 拦截
    const outsideDir = path.join(path.dirname(root), "outside-r4c");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "x.png"), renderCleanCoverPng(4, 4));
    symlinkSync(outsideDir, path.join(outputsDir, "sym"), process.platform === "win32" ? "junction" : "dir");
    expect((await handler(new Request("avw-media://project/outputs/sym/x.png"))).status).toBe(403);
    expect(existsSync(path.join(outputsDir, "v1..2.png"))).toBe(true);
  });
});
