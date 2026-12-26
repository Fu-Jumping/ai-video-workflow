// B3-C 测试 2：Step 7 独立发布物料（07_发布物料/ 5 份文件、零读取 .cranefilm/sequence.json、B站/YouTube/软标尺、封面安全裁切与防泄漏扫描）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { CoverCropError, decodePngPixels, exportCroppedCover, generateDedicatedMasterCover, listCoverCandidateImages, parseImageDimensions, renderCleanCoverPng } from "../src/service/publish/cover-crop.js";
import { draftPublishBundleFromStep1To3, PUBLISH_DIR_NAME, PUBLISH_MARKDOWN_FILES, readPublishWorkspace, writePublishWorkspace } from "../src/service/publish/store.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { STEP_DIR_BY_NUMBER } from "cranefilm/lib/constants";
import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../src/service/publish/types.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import type { GenerationPlatform } from "../src/service/tasks/platform-types.js";
import { createE8Fixture, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const srv of running.reverse()) await srv.close();
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`b3c-pub-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

describe("Step 7 发布物料后端边界与规范", () => {
  it("彻底独立消费 Step 1–3，严禁读取或依赖 .cranefilm/sequence.json，写盘 5 份文件且不含搜索关键词", async () => {
    const storeCode = readFileSync(path.resolve(import.meta.dirname, "../src/service/publish/store.ts"), "utf8");
    expect(storeCode).not.toContain("sequence.json");
    expect(storeCode).not.toContain("sequence-store");

    const root = await makeFixture("step123");
    // 故意写入损坏的 .cranefilm/sequence.json，验证 Step 7 完全不受影响
    mkdirSync(path.join(root, ".cranefilm"), { recursive: true });
    writeFileSync(path.join(root, ".cranefilm", "sequence.json"), "{ 故意损坏", "utf8");

    mkdirSync(path.join(root, "01_概念策划"), { recursive: true });
    writeFileSync(path.join(root, "01_概念策划", "01_故事大纲.md"), "# 山海夜行\n类型：悬疑短片\n一位快递员在深夜暴雨中误入一座时间静止的站点。", "utf8");

    const drafted = await draftPublishBundleFromStep1To3(root);
    expect(drafted.platforms.douyin.title).toContain("山海夜行");
    expect(drafted.platforms.kuaishou.title).toContain("山海夜行");

    drafted.platforms.kuaishou.enabled = true;
    drafted.platforms.kuaishou.sameAsDouyin = true;
    const saved = await writePublishWorkspace(root, drafted);
    expect(saved.platforms.kuaishou.title).toBe(saved.platforms.douyin.title);

    const publishDir = path.join(root, PUBLISH_DIR_NAME);
    expect(Object.values(PUBLISH_MARKDOWN_FILES)).toEqual([
      "00_发布总表.md",
      "01_标题.md",
      "02_简介正文.md",
      "03_话题标签.md",
      "04_封面文案.md",
    ]);
    for (const fileName of Object.values(PUBLISH_MARKDOWN_FILES)) {
      const full = path.join(publishDir, fileName);
      expect(existsSync(full)).toBe(true);
      const raw = readFileSync(full, "utf8");
      expect(raw).not.toContain("搜索关键词：");
      if (fileName === "00_发布总表.md") {
        expect(raw).toContain("## 一、平台清单与规格");
        expect(raw).toContain("## 四、发布前核对清单");
      } else {
        expect(raw).toContain("## 来源亮点");
        expect(raw).toMatch(/^##\s*(抖音\/快手|B站|小红书|视频号|YouTube)\s*$/mu);
        expect(raw).toMatch(/^##\s*避免[：:]\s*$/mu);
      }
    }

    const roundTrip = await readPublishWorkspace(root);
    expect(roundTrip.platforms.douyin.title).toBe(saved.platforms.douyin.title);
    expect(roundTrip.platforms.kuaishou.sameAsDouyin).toBe(true);
  });

  it("平台计数校验：B站主话题<=1与标签<=10、YouTube 100/5000 UTF-8/60 #话题、抖音视频号小红书软标尺", () => {
    const bundle = createEmptyPublishBundle();

    // B 站规则：主话题 > 1 与标签 > 10 均报 error
    bundle.platforms.bilibili.mainTopic = "动画短片 原创企划";
    bundle.platforms.bilibili.tags = Array.from({ length: 11 }, (_, i) => `标签${i + 1}`);
    const biliMetrics = evaluatePlatformMetrics("bilibili", bundle.platforms.bilibili);
    expect(biliMetrics.mainTopicCount).toBe(2);
    expect(biliMetrics.tagCount).toBe(11);
    expect(biliMetrics.notices.some((n) => n.code === "bili-main-topic-limit" && n.level === "error")).toBe(true);
    expect(biliMetrics.notices.some((n) => n.code === "bili-tags-limit" && n.level === "error")).toBe(true);

    // YouTube 精确计数：100 标题 / 5000 UTF-8 字节（多字节中文 1700 字 < 5000 字符但 > 5000 字节即超限）/ 60 #话题
    bundle.platforms.youtube.title = "A".repeat(101);
    bundle.platforms.youtube.body = `${"中".repeat(1700)} #extraTag`;
    bundle.platforms.youtube.tags = Array.from({ length: 60 }, (_, i) => `tag${i + 1}`);
    const ytMetrics = evaluatePlatformMetrics("youtube", bundle.platforms.youtube);
    expect(ytMetrics.titleChars).toBe(101);
    expect(ytMetrics.bodyChars).toBe(1700 + " #extraTag".length);
    expect(ytMetrics.bodyUtf8Bytes).toBeGreaterThan(5000);
    expect(ytMetrics.youtubeTotalHashtags).toBe(61);
    expect(ytMetrics.notices.map((n) => n.code)).toEqual(["yt-title-limit", "yt-body-limit", "yt-hashtag-limit"]);

    // 抖音与小红书采用软标尺黄灯提醒
    bundle.platforms.douyin.title = "超".repeat(32);
    const dyMetrics = evaluatePlatformMetrics("douyin", bundle.platforms.douyin);
    expect(dyMetrics.notices[0]?.level).toBe("warning");
  });

  it("内部编号防泄漏扫描与净化（含 24 位 hex ID）+ 真实像素级封面安全裁切与损坏/逃逸防护", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "夜色追踪 shot-001 chr-65f1a2b3c4d5e6f708192a3b";
    bundle.platforms.douyin.body = "搜索关键词：科幻\n场景 scn-65f1a2b3c4d5e6f708192a3b 道具 prop-003";
    bundle.platforms.xiaohongshu.tags = ["group-01", "ang-65f1a2b3c4d5e6f708192a3b", "生活碎片"];
    const leaks = scanPublishBundleLeaks(bundle);
    expect(leaks.length).toBeGreaterThanOrEqual(6);
    expect(leaks.some((l) => l.token === "chr-65f1a2b3c4d5e6f708192a3b")).toBe(true);
    expect(leaks.some((l) => l.token === "scn-65f1a2b3c4d5e6f708192a3b")).toBe(true);
    expect(leaks.some((l) => l.token === "ang-65f1a2b3c4d5e6f708192a3b")).toBe(true);
    expect(leaks.some((l) => l.token === "group-01")).toBe(true);
    expect(leaks.some((l) => l.token.includes("搜索关键词"))).toBe(true);

    const cleaned = cleanPublishBundleLeaks(bundle);
    expect(scanPublishBundleLeaks(cleaned)).toHaveLength(0);
    expect(cleaned.platforms.xiaohongshu.tags).toEqual(["生活碎片"]);

    const root = await makeFixture("cover");
    // 生成横版 16:9 与竖版 3:4 主封面（完全离线）
    const hMaster = await generateDedicatedMasterCover({ projectRoot: root, orientation: "16:9" });
    expect(hMaster.width).toBe(1920);
    expect(hMaster.height).toBe(1080);
    const hToVerticalCrop = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: hMaster.masterCoverRelPath,
      ratio: "3:4",
      crop: { x: 0.25, y: 0, width: 0.422, height: 1 },
    });
    expect(hToVerticalCrop.lowResolutionWarning).toBe(false);
    expect(hToVerticalCrop.exportedHeight).toBeGreaterThanOrEqual(720);
    expect(hToVerticalCrop.exportedWidth).toBeGreaterThanOrEqual(720);
    const vMaster = await generateDedicatedMasterCover({ projectRoot: root, orientation: "3:4" });
    expect(vMaster.width).toBe(1080);
    expect(vMaster.height).toBe(1440);

    // 写入一张四象限纯色图（760x760：左上角纯红 220,40,40；右下角纯绿 40,200,60），验证真实像素级裁切绝不写死假渐变
    const { deflateSync } = await import("node:zlib");
    const w = 760;
    const h = 760;
    const raw = Buffer.alloc((1 + w * 3) * h);
    for (let y = 0; y < h; y += 1) {
      const rs = y * (1 + w * 3);
      raw[rs] = 0;
      for (let x = 0; x < w; x += 1) {
        const px = rs + 1 + x * 3;
        const isTopLeft = x < w / 2 && y < h / 2;
        const isBottomRight = x >= w / 2 && y >= h / 2;
        raw[px] = isTopLeft ? 220 : isBottomRight ? 40 : 120;
        raw[px + 1] = isTopLeft ? 40 : isBottomRight ? 200 : 120;
        raw[px + 2] = isTopLeft ? 40 : isBottomRight ? 60 : 120;
      }
    }
    const crc = (buf: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        c ^= buf[i]!;
        for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (t: string, d: Buffer) => {
      const tb = Buffer.from(t, "ascii");
      const lb = Buffer.alloc(4);
      lb.writeUInt32BE(d.length, 0);
      const cb = Buffer.alloc(4);
      cb.writeUInt32BE(crc(Buffer.concat([tb, d])), 0);
      return Buffer.concat([lb, tb, d, cb]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const quadPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    const quadRel = `${PUBLISH_DIR_NAME}/封面素材/quadrant.png`;
    writeFileSync(path.join(root, quadRel), quadPng);

    const cropTopLeft = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: quadRel,
      ratio: "4:3",
      crop: { x: 0, y: 0, width: 0.45, height: 0.45 },
    });
    expect(cropTopLeft.lowResolutionWarning).toBe(true);
    expect(cropTopLeft.safeZoneGuidesOverlayOnly.length).toBeGreaterThan(0);
    const leftPixels = decodePngPixels(readFileSync(path.join(root, cropTopLeft.exportedRelPath)));
    expect(leftPixels.pixels[0]).toBe(220);
    expect(leftPixels.pixels[1]).toBe(40);

    const cropBottomRight = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: quadRel,
      ratio: "4:3",
      crop: { x: 0.55, y: 0.55, width: 0.45, height: 0.45 },
    });
    const rightPixels = decodePngPixels(readFileSync(path.join(root, cropBottomRight.exportedRelPath)));
    expect(rightPixels.pixels[0]).toBe(40);
    expect(rightPixels.pixels[1]).toBe(200);
    expect(parseImageDimensions(readFileSync(path.join(root, cropBottomRight.exportedRelPath))).width).toBe(cropBottomRight.exportedWidth);

    // 损坏图片 / 缺源图 / 路径越界必须抛结构化错误，绝不写假底图
    const brokenRel = `${PUBLISH_DIR_NAME}/封面素材/broken.png`;
    writeFileSync(path.join(root, brokenRel), Buffer.from("not-a-valid-png"));
    await expect(
      exportCroppedCover({ projectRoot: root, sourceRelPath: brokenRel, ratio: "16:9", crop: { x: 0, y: 0, width: 1, height: 1 } }),
    ).rejects.toMatchObject({ code: "cover-crop-invalid-image" } satisfies Partial<CoverCropError>);

    await expect(
      exportCroppedCover({ projectRoot: root, sourceRelPath: "../escape.png", ratio: "16:9", crop: { x: 0, y: 0, width: 1, height: 1 } }),
    ).rejects.toMatchObject({ code: "cover-crop-path-escaped" } satisfies Partial<CoverCropError>);

    // 放入一张 480x360 小图裁切 → 触发 < 720px 低分辨率预警
    const smallPath = path.join(root, PUBLISH_DIR_NAME, "封面素材", "small.png");
    writeFileSync(smallPath, renderCleanCoverPng(480, 360));
    const lowResCrop = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: `${PUBLISH_DIR_NAME}/封面素材/small.png`,
      ratio: "16:9",
      crop: { x: 0, y: 0, width: 1, height: 1 },
    });
    expect(lowResCrop.lowResolutionWarning).toBe(true);
    expect(lowResCrop.lowResolutionMessage).toContain("720px");
  });

  it("HTTP 端点全链（仅本机回环 + 全局 fetch 零外呼验证）", async () => {
    const root = await makeFixture("http");
    const session = createProjectSession({ env: {} });
    const config: AccessConfig = { token: "b3c-pub-token", allowedOrigins: [] };
    const server = createServer(createRequestHandler(config, session) as never);
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    running.push({ server, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) });
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: "Bearer b3c-pub-token", "content-type": "application/json" };

    // 全程不允许向非本机回环发起请求
    const nativeFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(urlStr);
      if (!/^http:\/\/127\.0\.0\.1:/u.test(urlStr)) throw new Error(`禁止非本机外呼：${urlStr}`);
      return nativeFetch(input, init);
    });

    try {
      await fetch(`${base}/api/project/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: root }) });
      const drafted = (await (await fetch(`${base}/api/publish/draft`, { method: "POST", headers: auth, body: "{}" })).json()) as {
        ok: boolean;
        data: { bundle: ReturnType<typeof createEmptyPublishBundle> };
      };
      expect(drafted.ok).toBe(true);
      const saved = (await (await fetch(`${base}/api/publish`, { method: "PUT", headers: auth, body: JSON.stringify(drafted.data.bundle) })).json()) as { ok: boolean };
      expect(saved.ok).toBe(true);
      const preflight = (await (await fetch(`${base}/api/export/preflight`, { method: "POST", headers: auth, body: JSON.stringify({ routes: ["cross-platform"] }) })).json()) as {
        ok: boolean;
        data: { canProceed: boolean };
      };
      expect(preflight.ok).toBe(true);
      expect(preflight.data.canProceed).toBe(false); // 空顺序表阻断
      expect(calledUrls.every((u) => u.startsWith(base))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("支持 JPEG 与 WebP 无损(VP8L) 源图真实像素裁切导出、项目候选图扫描与 LibTV 生图授权防偷跑", async () => {
    const root = await makeFixture("multi-format-cover");
    const coverDir = path.join(root, PUBLISH_DIR_NAME, "封面素材");
    mkdirSync(coverDir, { recursive: true });
    mkdirSync(path.join(root, STEP_DIR_BY_NUMBER[2]), { recursive: true });
    writeFileSync(path.join(root, STEP_DIR_BY_NUMBER[2], "char-hero.png"), renderCleanCoverPng(800, 800, [40, 80, 120]));

    // 1. 构造最小合法 8x8 灰度基线 JPEG（DC 直流编码 0 -> Y=128，AC 全 0）
    const dqtPayload = Buffer.alloc(65, 1);
    dqtPayload[0] = 0; // Pq=0, Tq=0
    // SOF0: 8x8, 1 comp (id=1, HV=0x11, Q=0)
    const sof0 = Buffer.from([8, 0, 8, 0, 8, 1, 1, 0x11, 0]);
    // DHT DC table 0: len1=1, symbol=0 (code 0)
    const dhtDc = Buffer.from([0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    // DHT AC table 0: len1=1, symbol=0x00 (EOB, code 0)
    const dhtAc = Buffer.from([0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]);
    const sos = Buffer.from([1, 1, 0x00, 0, 63, 0]);
    const seg = (m: number, data: Buffer) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(data.length + 2, 0);
      return Buffer.concat([Buffer.from([0xff, m]), len, data]);
    };
    const jpgBytes = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      seg(0xdb, dqtPayload),
      seg(0xc0, sof0),
      seg(0xc4, dhtDc),
      seg(0xc4, dhtAc),
      seg(0xda, sos),
      Buffer.from([0x00, 0xff, 0xd9]), // bit '0' (DC=0) + bit '0' (AC EOB) -> 0x00
    ]);
    const jpgRel = `${PUBLISH_DIR_NAME}/封面素材/sample-base.jpg`;
    writeFileSync(path.join(root, jpgRel), jpgBytes);
    expect(parseImageDimensions(jpgBytes)).toEqual({ width: 8, height: 8, format: "jpeg" });

    const jpgCropped = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: jpgRel,
      ratio: "4:3",
      crop: { x: 0, y: 0, width: 1, height: 1 },
    });
    expect(jpgCropped.exportedRelPath).toContain("cover-4x3.png");
    expect(jpgCropped.lowResolutionWarning).toBe(true);
    const jpgOut = decodePngPixels(readFileSync(path.join(root, jpgCropped.exportedRelPath)));
    expect(jpgOut.pixels[0]).toBe(128);

    // 2. 构造最小合法 16x16 无损 WebP（VP8L simple 1-symbol RGBA=(20,160,90,255)）
    const bits: number[] = [];
    const pushBits = (val: number, count: number) => {
      for (let i = 0; i < count; i += 1) bits.push((val >> i) & 1);
    };
    pushBits(0, 1); // no transforms
    pushBits(0, 1); // no color cache
    pushBits(0, 1); // no meta huffman
    // 5 simple 1-symbol Huffman trees: green=160, red=20, blue=90, alpha=255, dist=0
    for (const sym of [160, 20, 90, 255, 0]) {
      pushBits(1, 1); // isSimple = 1
      pushBits(0, 1); // numSymbols - 1 = 0 -> 1 symbol
      pushBits(1, 1); // isFirst8Bits = 1
      pushBits(sym, 8);
    }
    const bitBytes = Buffer.alloc(Math.ceil(bits.length / 8));
    for (let i = 0; i < bits.length; i += 1) {
      if (bits[i] === 1) bitBytes[i >> 3]! |= 1 << (i & 7);
    }
    const vp8lHeader = Buffer.from([
      0x2f,
      15, // width-1 low 8 bits -> 16
      (15 << 6) & 0xff, // height-1 low 2 bits | width-1 high 6 bits (0)
      (15 >> 2) & 0xff, // height-1 mid 8 bits
      0x10, // hasAlpha=1, version=0
    ]);
    const vp8lPayload = Buffer.concat([vp8lHeader, bitBytes]);
    const vp8lChunkHeader = Buffer.alloc(8);
    vp8lChunkHeader.write("VP8L", 0, "ascii");
    vp8lChunkHeader.writeUInt32LE(vp8lPayload.length, 4);
    const pad = vp8lPayload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    const riffSize = 4 + 8 + vp8lPayload.length + pad.length;
    const riffHeader = Buffer.alloc(12);
    riffHeader.write("RIFF", 0, "ascii");
    riffHeader.writeUInt32LE(riffSize, 4);
    riffHeader.write("WEBP", 8, "ascii");
    const webpBytes = Buffer.concat([riffHeader, vp8lChunkHeader, vp8lPayload, pad]);
    const webpRel = `${PUBLISH_DIR_NAME}/封面素材/sample-lossless.webp`;
    writeFileSync(path.join(root, webpRel), webpBytes);
    expect(parseImageDimensions(webpBytes)).toEqual({ width: 16, height: 16, format: "webp" });

    const webpCropped = await exportCroppedCover({
      projectRoot: root,
      sourceRelPath: webpRel,
      ratio: "3:4",
      crop: { x: 0, y: 0, width: 1, height: 1 },
    });
    const webpOut = decodePngPixels(readFileSync(path.join(root, webpCropped.exportedRelPath)));
    expect(webpOut.pixels[0]).toBe(20);
    expect(webpOut.pixels[1]).toBe(160);
    expect(webpOut.pixels[2]).toBe(90);

    // 3. 项目候选题图列表包含 Step 2 与 封面素材 中的图，排除衍生 cover-*.png
    const sources = await listCoverCandidateImages(root);
    expect(sources.some((s) => s.relPath.endsWith("char-hero.png") && s.group === "设定原图")).toBe(true);
    expect(sources.some((s) => s.relPath === jpgRel && s.format === "jpeg")).toBe(true);
    expect(sources.some((s) => s.relPath === webpRel && s.format === "webp")).toBe(true);
    expect(sources.some((s) => s.label === "cover-3x4.png")).toBe(false);

    // 4. LibTV 生图启用且未授权时绝不扣费，返回 requiresAuthorization=true；确认授权后才下发
    const baseMock = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const libtvSpy = vi.fn(baseMock.submit.bind(baseMock));
    const fakeLibtvPlatform: GenerationPlatform = {
      ...baseMock,
      platformId: "libtv",
      submit: libtvSpy,
    };
    const session = createProjectSession({ generationPlatform: fakeLibtvPlatform, env: {} });
    const srv = createServer(createRequestHandler({ token: "b3c-auth-tok", allowedOrigins: [] }, session) as never);
    const port = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
    running.push({ server: srv, close: () => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); }) });
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: "Bearer b3c-auth-tok", "content-type": "application/json" };
    await fetch(`${base}/api/project/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: root }) });
    const previewRes = (await (await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ orientation: "16:9" }),
    })).json()) as {
      ok: boolean;
      data: {
        requiresAuthorization?: boolean;
        quoteId?: string;
        platform?: string;
        estimatedCredits?: number;
        masterCoverRelPath: string | null;
      };
    };
    expect(previewRes.ok).toBe(true);
    expect(previewRes.data.requiresAuthorization).toBe(true);
    expect(previewRes.data.quoteId).toBeTruthy();
    expect(previewRes.data.platform).toBe("libtv");
    expect((previewRes.data.estimatedCredits ?? 0) > 0).toBe(true);
    expect(previewRes.data.masterCoverRelPath).toBeNull();
    expect(libtvSpy).not.toHaveBeenCalled();

    const approvedRes = (await (await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        orientation: "16:9",
        authorized: true,
        authorizedBy: "tester",
        quoteId: previewRes.data.quoteId,
        approvedCreditCeiling: previewRes.data.estimatedCredits,
      }),
    })).json()) as { ok: boolean; data: { requiresAuthorization?: boolean; platform?: string; masterCoverRelPath: string | null; width: number; height: number } };
    expect(approvedRes.ok).toBe(true);
    expect(approvedRes.data.requiresAuthorization).toBe(false);
    expect(approvedRes.data.platform).toBe("libtv");
    expect(approvedRes.data.masterCoverRelPath).toBeTruthy();
    expect(approvedRes.data.width).toBeGreaterThan(0);
    expect(libtvSpy).toHaveBeenCalledTimes(1);
  });
});
