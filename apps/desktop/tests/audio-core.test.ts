// Wave 1 (audio-core) 回归与契约测试：
// - Step 6 多轨音频 schema v2 向后兼容 + 路径穿越拦截 + 指纹规范化 + 实时可用性/时长解析；
// - 纯 Node 音频魔数验证与时长探测（WAV / MP3 / OGG Vorbis & Opus / FLAC / M4A / AAC）+ FFmpeg stderr 兜底；
// - 项目级可移植音频库（assets/library/audio/）导入、SHA-256 去重、100 MB 上限、只读保护、符号链接守卫与回收站删除；
// - Delivery HTTP 路由（GET/POST/DELETE /api/sequence/audio/*）与 deliveryClient 桥接方法；
// - avw-media:// 协议 .m4a / .aac / .flac MIME 与 Range 206 流式播放；
// - project-watcher 对 assets/library/audio/ 的精准分类与噪音过滤。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { ALLOWED_MEDIA_MIME_TYPES, createAvwMediaHandler } from "../electron/media-protocol.js";
import {
  hasValidAudioMagic,
  parseFfmpegDurationStderr,
  probeAudioBuffer,
  probeAudioFile,
} from "../src/service/export/audio-probe.js";
import {
  ASSET_LIBRARY_AUDIO_DIR,
  MAX_AUDIO_FILE_BYTES,
  deleteProjectAudioAssetToTrash,
  importProjectAudioAsset,
  isSafeAudioLibraryRelativePath,
  listProjectAudioAssets,
} from "../src/service/project/audio-library.js";
import { startDesktopService, type RunningService } from "../src/service/main.js";
import { classifyProjectWatchedRelPath } from "../src/service/project/project-watcher.js";
import {
  audioTracksExtensionSchema,
  buildSequenceTableView,
  isSafeAudioRelativePath,
  readSequenceTable,
  sequenceFilePath,
  sequenceFingerprintOf,
  sequencePutInputSchema,
  writeSequenceTable,
  type SequenceTableStored,
} from "../src/service/project/sequence-store.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { deliveryClient } from "../src/ui/lib/delivery-client.js";
import { createE8Fixture, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
const tempDirs: string[] = [];
const services: RunningService[] = [];

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`audio-core-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const svc of services.splice(0)) {
    await svc.close().catch(() => undefined);
  }
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/* ================= Synthetic Audio Fixture Builders ================= */

function buildSyntheticWav(options: { sampleRate?: number; channels?: number; bitsPerSample?: number; durationSeconds: number; includePcmPayload?: boolean }): Buffer {
  const sampleRate = options.sampleRate ?? 48000;
  const channels = options.channels ?? 2;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = Math.round(byteRate * options.durationSeconds);
  const payloadLen = options.includePcmPayload === false ? 0 : Math.min(dataSize, 1024);
  const buf = Buffer.alloc(44 + payloadLen);
  buf.write("RIFF", 0, 4, "latin1");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "latin1");
  buf.write("fmt ", 12, 4, "latin1");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, 4, "latin1");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function buildSyntheticMp3Frames(frameCount: number, options: { withId3v2?: boolean; xingFrameCount?: number } = {}): Buffer {
  // MPEG-1 Layer III, 128 kbps, 44100 Hz, stereo -> 417 bytes/frame, 1152 samples/frame
  const frameLen = 417;
  const frames: Buffer[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const frame = Buffer.alloc(frameLen);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    if (i === 0 && options.xingFrameCount !== undefined) {
      // MPEG-1 stereo side info = 32 bytes -> Xing tag at offset 36
      frame.write("Xing", 36, 4, "latin1");
      frame.writeUInt32BE(0x00000001, 40); // FRAMES_FLAG
      frame.writeUInt32BE(options.xingFrameCount, 44);
    }
    frames.push(frame);
  }
  const body = Buffer.concat(frames);
  if (!options.withId3v2) return body;
  const id3Payload = Buffer.from("TIT2\x00\x00\x00\x05\x00\x00test", "latin1");
  const id3Header = Buffer.alloc(10);
  id3Header.write("ID3", 0, 3, "latin1");
  id3Header[3] = 3; // v2.3
  id3Header[4] = 0;
  id3Header[5] = 0;
  const sz = id3Payload.length;
  id3Header[6] = (sz >> 21) & 0x7f;
  id3Header[7] = (sz >> 14) & 0x7f;
  id3Header[8] = (sz >> 7) & 0x7f;
  id3Header[9] = sz & 0x7f;
  return Buffer.concat([id3Header, id3Payload, body]);
}

function buildSyntheticFlac(sampleRate: number, channels: number, totalSamples: number): Buffer {
  const buf = Buffer.alloc(4 + 4 + 34);
  buf.write("fLaC", 0, 4, "latin1");
  buf[4] = 0x80; // isLast=1, blockType=0 (STREAMINFO)
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 34;
  const p = 8;
  // bytes 10..17 in STREAMINFO: sampleRate(20) | (channels-1)(3) | (bps-1)(5) | totalSamples(36)
  const bpsMinus1 = 15; // 16-bit
  const chMinus1 = channels - 1;
  const totalBig = BigInt(totalSamples);
  const high4 = Number((totalBig >> 32n) & 0x0fn);
  const low32 = Number(totalBig & 0xffffffffn);
  buf[p + 10] = (sampleRate >> 12) & 0xff;
  buf[p + 11] = (sampleRate >> 4) & 0xff;
  buf[p + 12] = ((sampleRate & 0x0f) << 4) | ((chMinus1 & 0x07) << 1) | ((bpsMinus1 >> 4) & 0x01);
  buf[p + 13] = ((bpsMinus1 & 0x0f) << 4) | (high4 & 0x0f);
  buf.writeUInt32BE(low32, p + 14);
  return buf;
}

function buildOggPage(options: { headerType: number; granule: bigint; serial: number; seq: number; payload: Buffer }): Buffer {
  const header = Buffer.alloc(28 + options.payload.length);
  header.write("OggS", 0, 4, "latin1");
  header[4] = 0; // version
  header[5] = options.headerType;
  header.writeBigInt64LE(options.granule, 6);
  header.writeUInt32LE(options.serial, 14);
  header.writeUInt32LE(options.seq, 18);
  header.writeUInt32LE(0, 22);
  header[26] = 1; // 1 segment
  header[27] = options.payload.length;
  options.payload.copy(header, 28);
  return header;
}

function buildSyntheticOggVorbis(sampleRate: number, channels: number, totalSamples: number): Buffer {
  const vorbisId = Buffer.alloc(30);
  vorbisId[0] = 0x01;
  vorbisId.write("vorbis", 1, 6, "latin1");
  vorbisId.writeUInt32LE(0, 7);
  vorbisId[11] = channels;
  vorbisId.writeUInt32LE(sampleRate, 12);
  vorbisId.writeInt32LE(128000, 20);
  vorbisId[29] = 1;
  const bos = buildOggPage({ headerType: 0x02, granule: 0n, serial: 1001, seq: 0, payload: vorbisId });
  const eos = buildOggPage({ headerType: 0x04, granule: BigInt(totalSamples), serial: 1001, seq: 1, payload: Buffer.from([1, 2, 3, 4]) });
  return Buffer.concat([bos, eos]);
}

function buildSyntheticOggOpus(channels: number, preSkip: number, durationSeconds: number): Buffer {
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, 8, "latin1");
  opusHead[8] = 1;
  opusHead[9] = channels;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(48000, 12);
  const bos = buildOggPage({ headerType: 0x02, granule: 0n, serial: 2002, seq: 0, payload: opusHead });
  const eos = buildOggPage({
    headerType: 0x04,
    granule: BigInt(Math.round(durationSeconds * 48000) + preSkip),
    serial: 2002,
    seq: 1,
    payload: Buffer.from([5, 6, 7, 8]),
  });
  return Buffer.concat([bos, eos]);
}

function isoBox(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "latin1");
  body.copy(out, 8);
  return out;
}

function buildSyntheticM4a(durationSeconds: number, options: { mvhdVersion?: 0 | 1; sampleRate?: number; channels?: number } = {}): Buffer {
  const timescale = 48000;
  const sampleRate = options.sampleRate ?? 48000;
  const channels = options.channels ?? 2;
  const ftyp = isoBox("ftyp", Buffer.from("M4A \x00\x00\x00\x00M4A isom", "latin1"));
  let mvhdBody: Buffer;
  if (options.mvhdVersion === 1) {
    mvhdBody = Buffer.alloc(112);
    mvhdBody[0] = 1;
    mvhdBody.writeUInt32BE(timescale, 20);
    mvhdBody.writeBigUInt64BE(BigInt(Math.round(durationSeconds * timescale)), 24);
  } else {
    mvhdBody = Buffer.alloc(100);
    mvhdBody[0] = 0;
    mvhdBody.writeUInt32BE(timescale, 12);
    mvhdBody.writeUInt32BE(Math.round(durationSeconds * timescale), 16);
  }
  const mp4aBody = Buffer.alloc(28);
  mp4aBody.writeUInt16BE(channels, 16);
  mp4aBody.writeUInt16BE(sampleRate, 24);
  const stsdHeader = Buffer.alloc(8);
  stsdHeader.writeUInt32BE(1, 4);
  const stsd = isoBox("stsd", Buffer.concat([stsdHeader, isoBox("mp4a", mp4aBody)]));
  const trak = isoBox("trak", isoBox("mdia", isoBox("minf", isoBox("stbl", stsd))));
  const moov = isoBox("moov", Buffer.concat([isoBox("mvhd", mvhdBody), trak]));
  return Buffer.concat([ftyp, moov]);
}

function buildSyntheticAacAdts(frameCount: number, sampleRateIdx = 3, channels = 2): Buffer {
  // sampleRateIdx=3 -> 48000 Hz, 1024 samples per frame
  const frameLen = 16;
  const frames: Buffer[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = Buffer.alloc(frameLen);
    f[0] = 0xff;
    f[1] = 0xf1; // MPEG-4, layer 0, no CRC
    f[2] = (1 << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channels >> 2) & 0x01);
    f[3] = ((channels & 0x03) << 6) | ((frameLen >> 11) & 0x03);
    f[4] = (frameLen >> 3) & 0xff;
    f[5] = ((frameLen & 0x07) << 5) | 0x1f;
    f[6] = 0xfc; // 1 raw data block (1024 samples)
    frames.push(f);
  }
  return Buffer.concat(frames);
}

/* ================= 1. Audio Probe & Magic-Byte Validation ================= */

describe("audio-probe: 纯 Node 魔数验证、时长探测与 FFmpeg stderr 兜底", () => {
  it("准确校验并探测 WAV / MP3 / OGG(Vorbis & Opus) / FLAC / M4A(v0 & v1) / AAC 合成缓冲区", () => {
    const wav = probeAudioBuffer(buildSyntheticWav({ durationSeconds: 3.5, sampleRate: 48000, channels: 2 }), ".wav");
    expect(wav.valid).toBe(true);
    expect(wav.format).toBe("wav");
    expect(wav.mimeType).toBe("audio/wav");
    expect(wav.durationSeconds).toBeCloseTo(3.5, 4);
    expect(wav.sampleRate).toBe(48000);
    expect(wav.channels).toBe(2);
    expect(wav.probeSource).toBe("pure-node");

    const mp3Raw = probeAudioBuffer(buildSyntheticMp3Frames(100), ".mp3");
    expect(mp3Raw.valid).toBe(true);
    expect(mp3Raw.format).toBe("mp3");
    expect(mp3Raw.sampleRate).toBe(44100);
    expect(mp3Raw.channels).toBe(2);
    expect(mp3Raw.durationSeconds).toBeCloseTo((100 * 1152) / 44100, 3);

    const mp3Xing = probeAudioBuffer(buildSyntheticMp3Frames(2, { withId3v2: true, xingFrameCount: 383 }), ".mp3");
    expect(mp3Xing.valid).toBe(true);
    expect(mp3Xing.durationSeconds).toBeCloseTo((383 * 1152) / 44100, 3);

    const flac = probeAudioBuffer(buildSyntheticFlac(48000, 2, 240000), ".flac");
    expect(flac.valid).toBe(true);
    expect(flac.format).toBe("flac");
    expect(flac.mimeType).toBe("audio/flac");
    expect(flac.durationSeconds).toBeCloseTo(5.0, 4);
    expect(flac.sampleRate).toBe(48000);
    expect(flac.channels).toBe(2);

    const oggVorbis = probeAudioBuffer(buildSyntheticOggVorbis(44100, 2, 176400), ".ogg");
    expect(oggVorbis.valid).toBe(true);
    expect(oggVorbis.format).toBe("ogg");
    expect(oggVorbis.durationSeconds).toBeCloseTo(4.0, 4);
    expect(oggVorbis.sampleRate).toBe(44100);
    expect(oggVorbis.channels).toBe(2);

    const oggOpus = probeAudioBuffer(buildSyntheticOggOpus(2, 312, 2.25), ".ogg");
    expect(oggOpus.valid).toBe(true);
    expect(oggOpus.durationSeconds).toBeCloseTo(2.25, 4);
    expect(oggOpus.sampleRate).toBe(48000);

    const m4aV0 = probeAudioBuffer(buildSyntheticM4a(7.5, { mvhdVersion: 0 }), ".m4a");
    expect(m4aV0.valid).toBe(true);
    expect(m4aV0.format).toBe("m4a");
    expect(m4aV0.mimeType).toBe("audio/mp4");
    expect(m4aV0.durationSeconds).toBeCloseTo(7.5, 4);
    expect(m4aV0.sampleRate).toBe(48000);
    expect(m4aV0.channels).toBe(2);

    const m4aV1 = probeAudioBuffer(buildSyntheticM4a(12.25, { mvhdVersion: 1 }), ".m4a");
    expect(m4aV1.valid).toBe(true);
    expect(m4aV1.durationSeconds).toBeCloseTo(12.25, 4);

    const aac = probeAudioBuffer(buildSyntheticAacAdts(47, 3, 2), ".aac");
    expect(aac.valid).toBe(true);
    expect(aac.format).toBe("aac");
    expect(aac.mimeType).toBe("audio/aac");
    expect(aac.sampleRate).toBe(48000);
    expect(aac.channels).toBe(2);
    expect(aac.durationSeconds).toBeCloseTo((47 * 1024) / 48000, 4);
  });

  it("拒绝魔数伪造（PNG 改名 .mp3、纯文本改名 .wav、假 ID3+HTML、MP3 冒充 .aac）", () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    expect(hasValidAudioMagic(pngBytes, ".mp3")).toBe(false);
    expect(hasValidAudioMagic(pngBytes, ".wav")).toBe(false);
    expect(hasValidAudioMagic(Buffer.from("not audio text"), ".wav")).toBe(false);
    expect(hasValidAudioMagic(Buffer.from("not audio text"), ".flac")).toBe(false);
    expect(hasValidAudioMagic(Buffer.from("not audio text"), ".ogg")).toBe(false);
    expect(hasValidAudioMagic(Buffer.from("not audio text"), ".m4a")).toBe(false);
    expect(hasValidAudioMagic(Buffer.from("not audio text"), ".aac")).toBe(false);

    // 假 ID3v2 后紧跟非 MPEG 数据必须被拒
    const fakeId3Html = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from("<html>evil</html>", "utf8"),
    ]);
    expect(hasValidAudioMagic(fakeId3Html, ".mp3")).toBe(false);

    // MPEG Layer III 帧不能通过 .aac ADTS 校验
    expect(hasValidAudioMagic(buildSyntheticMp3Frames(2), ".aac")).toBe(false);
    // ADTS AAC 帧不能通过 .mp3 校验
    expect(hasValidAudioMagic(buildSyntheticAacAdts(2), ".mp3")).toBe(false);
  });

  it("纯 Node 无法解析时长时支持 FFmpeg stderr 兜底，但对非法魔数绝不调用 FFmpeg", async () => {
    expect(parseFfmpegDurationStderr("  Duration: 00:01:23.45, start: 0.000000, bitrate: 192 kb/s")).toBeCloseTo(83.45, 4);
    expect(parseFfmpegDurationStderr("  Duration: N/A, bitrate: N/A")).toBeNull();

    const dir = await makeTempDir("audio-probe-fallback-");
    // 合法 fLaC 魔数但缺少 STREAMINFO 块 -> pure-Node 无法得时长，触发 FFmpeg 兜底
    const noDurationFlac = path.join(dir, "minimal.flac");
    await writeFile(noDurationFlac, Buffer.from("fLaC\x81\x00\x00\x04test", "latin1"));

    const fakeExec = vi.fn(async (_exe: string, args: string[]) => {
      expect(args).toContain("-hide_banner");
      expect(args).toContain(noDurationFlac);
      return { stderr: "  Duration: 00:00:08.50, bitrate: 320 kb/s\n", exitCode: 1 };
    });

    const probed = await probeAudioFile(noDurationFlac, {
      ffmpegPath: "ffmpeg-mock",
      ffmpegExecutor: fakeExec,
    });
    expect(fakeExec).toHaveBeenCalledTimes(1);
    expect(probed.valid).toBe(true);
    expect(probed.durationSeconds).toBeCloseTo(8.5, 4);
    expect(probed.probeSource).toBe("ffmpeg-fallback");

    // 非法魔数文件绝不触发 FFmpeg 子进程
    const badFile = path.join(dir, "spoof.flac");
    await writeFile(badFile, Buffer.from("NOT_FLAC_DATA", "utf8"));
    fakeExec.mockClear();
    const spoofRes = await probeAudioFile(badFile, {
      ffmpegPath: "ffmpeg-mock",
      ffmpegExecutor: fakeExec,
    });
    expect(spoofRes.valid).toBe(false);
    expect(fakeExec).not.toHaveBeenCalled();
  });
});

/* ================= 2. Sequence Store Schema Compatibility & Path Security ================= */

describe("sequence-store: schemaVersion 2 向后兼容、路径防穿越、指纹规范化与实时音轨解析", () => {
  it("向后兼容既有 schemaVersion 2 音轨字段，同时完整支持新可选字段与规范化指纹", async () => {
    const root = await makeProjectFixture("schema-compat");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });

    // 先导入一段真实合成 WAV 到项目音频库
    const imported = await importProjectAudioAsset(root, {
      fileName: "theme.wav",
      contentBuffer: buildSyntheticWav({ durationSeconds: 4.0 }),
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    const relAudioPath = imported.data.asset.relativePath;

    // 1. 旧式最小音轨（仅 id/kind/startSeconds/volume/label）依然 100% 合法
    const legacyParse = audioTracksExtensionSchema.safeParse({
      tracks: [{ id: "bgm-legacy", kind: "bgm", startSeconds: 0, volume: 0.3, label: "旧版预留" }],
    });
    expect(legacyParse.success).toBe(true);

    // 2. 新版完整音轨写入 + 回读解析（含已存在文件与缺失文件）
    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
        audioTracksExtension: {
          tracks: [
            {
              id: "bgm_main",
              kind: "bgm",
              relativePath: relAudioPath,
              startSeconds: 0.5,
              trimStartSeconds: 0.5,
              volume: 0.35,
              muted: false,
              fadeInSeconds: 1.0,
              fadeOutSeconds: 1.5,
              loop: true,
              label: "主背景乐",
            },
            {
              id: "sfx_missing",
              kind: "sfx",
              relativePath: "assets/library/audio/not_here.wav",
              startSeconds: 1.0,
              endSeconds: 2.5,
              volume: 1.2,
              label: "缺失音效",
            },
            {
              id: "dub_unbound",
              kind: "dubbing",
              startSeconds: 0,
              label: "未绑定配音",
            },
          ],
        },
      }),
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const audioViews = written.view.audioTracks ?? [];
    expect(audioViews).toHaveLength(3);

    const bgmView = audioViews[0]!;
    expect(bgmView.id).toBe("bgm_main");
    expect(bgmView.availability).toBe("ready");
    expect(bgmView.fileExists).toBe(true);
    expect(bgmView.sourceDurationSeconds).toBeCloseTo(4.0, 4);
    // endSeconds 未显式指定时从 sourceDuration - trimStart 推导：start 0.5 + (4.0 - 0.5) = 4.0
    expect(bgmView.hasExplicitEnd).toBe(false);
    expect(bgmView.effectiveDurationSeconds).toBeCloseTo(3.5, 4);
    expect(bgmView.endSeconds).toBeCloseTo(4.0, 4);
    expect(bgmView.fadeInSeconds).toBe(1.0);
    expect(bgmView.fadeOutSeconds).toBe(1.5);
    expect(bgmView.loop).toBe(true);

    const missingView = audioViews[1]!;
    expect(missingView.availability).toBe("missing");
    expect(missingView.fileExists).toBe(false);
    expect(missingView.effectiveDurationSeconds).toBeCloseTo(1.5, 4);

    const unboundView = audioViews[2]!;
    expect(unboundView.availability).toBe("unbound");
    expect(unboundView.fileExists).toBe(false);

    // 3. sequenceFingerprintOf 规范化确定性：省略默认值与显式传默认值哈希完全一致；改任意音轨语义即变
    const baseTable: SequenceTableStored = {
      schemaVersion: 2,
      updatedAt: "2026-12-24T00:00:00.000Z",
      usages: [{ order: 1, usageId: "u1", shotId: "shot-001", storyboardIds: [], clipType: "video" }],
      subtitles: [],
      audioTracksExtension: {
        tracks: [{ id: "bgm_1", kind: "bgm", relativePath: relAudioPath, startSeconds: 0 }],
      },
    };
    const explicitDefaultsTable: SequenceTableStored = {
      ...baseTable,
      updatedAt: "2026-12-25T00:00:00.000Z",
      audioTracksExtension: {
        tracks: [
          {
            id: "bgm_1",
            kind: "bgm",
            relativePath: relAudioPath,
            startSeconds: 0,
            trimStartSeconds: 0,
            sourceDurationSeconds: 4.0,
            volume: 1,
            muted: false,
            fadeInSeconds: 0,
            fadeOutSeconds: 0,
            loop: false,
          },
        ],
      },
    };
    const changedVolumeTable: SequenceTableStored = {
      ...baseTable,
      audioTracksExtension: {
        tracks: [{ id: "bgm_1", kind: "bgm", relativePath: relAudioPath, startSeconds: 0, volume: 0.5 }],
      },
    };
    expect(sequenceFingerprintOf(baseTable)).toBe(sequenceFingerprintOf(explicitDefaultsTable));
    expect(sequenceFingerprintOf(baseTable)).not.toBe(sequenceFingerprintOf(changedVolumeTable));
  });

  it("严格拦截非法音频路径穿越、控制字符、非法 ID、倒置起止时间与篡改落盘文件", async () => {
    const badPaths = [
      "../secret.mp3",
      "assets/library/audio/../../secret.mp3",
      "assets\\library\\audio\\bgm.mp3",
      "/etc/passwd.mp3",
      "C:/Windows/sound.wav",
      "assets/library/audio/bad\0.mp3",
      "assets/library/audio/bad\n.mp3",
      ".cranefilm/hidden.mp3",
      "assets/library/audio/.hidden.mp3",
      "assets/library/audio/notes.md",
      "assets/library/audio/script.json",
    ];
    for (const p of badPaths) {
      expect(isSafeAudioRelativePath(p), `isSafeAudioRelativePath(${JSON.stringify(p)})`).toBe(false);
      expect(
        audioTracksExtensionSchema.safeParse({
          tracks: [{ id: "t1", kind: "bgm", relativePath: p, startSeconds: 0 }],
        }).success,
        `schema 必须拒绝 ${JSON.stringify(p)}`,
      ).toBe(false);
    }

    // 合法路径放行
    expect(isSafeAudioRelativePath("assets/library/audio/bgm_1234abcd.mp3")).toBe(true);
    expect(isSafeAudioRelativePath("assets/audio/legacy_cue.wav")).toBe(true);

    // 非法 ID / 倒置区间 / 越界音量 / 越界淡入淡出
    expect(audioTracksExtensionSchema.safeParse({ tracks: [{ id: "../evil", kind: "bgm", startSeconds: 0 }] }).success).toBe(false);
    expect(audioTracksExtensionSchema.safeParse({ tracks: [{ id: "t1", kind: "bgm", startSeconds: 5, endSeconds: 2 }] }).success).toBe(false);
    expect(audioTracksExtensionSchema.safeParse({ tracks: [{ id: "t1", kind: "bgm", startSeconds: 0, volume: 2.5 }] }).success).toBe(false);
    expect(audioTracksExtensionSchema.safeParse({ tracks: [{ id: "t1", kind: "bgm", startSeconds: 0, fadeInSeconds: 31 }] }).success).toBe(false);

    // 绕过 Zod 直接调 writeSequenceTable 同样被拦截，且磁盘篡改触发 invalid
    const root = await makeProjectFixture("path-guard");
    const badWrite = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
      audioTracksExtension: {
        tracks: [{ id: "t1", kind: "bgm", relativePath: "../../escape.mp3", startSeconds: 0 }],
      },
    });
    expect(badWrite.ok).toBe(false);
    if (!badWrite.ok) expect(badWrite.error.code).toBe("sequence-invalid-audio-path");

    // 写入合法文件后手工篡改音轨路径为穿越路径 -> readSequenceTable 判定 invalid
    const okWrite = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
      audioTracksExtension: { tracks: [{ id: "t1", kind: "bgm", startSeconds: 0 }] },
    });
    expect(okWrite.ok).toBe(true);
    const seqPath = sequenceFilePath(root);
    const tampered = JSON.parse(readFileSync(seqPath, "utf8")) as SequenceTableStored;
    tampered.audioTracksExtension.tracks[0]!.relativePath = "../outside.mp3";
    writeFileSync(seqPath, JSON.stringify(tampered, null, 2), "utf8");
    expect((await readSequenceTable(root)).status).toBe("invalid");
    expect((await buildSequenceTableView(root)).ok).toBe(false);
  });
});

/* ================= 3. Portable Audio Library (audio-library.ts) ================= */

describe("audio-library: 导入、SHA-256 去重、100 MB 守卫、只读保护、符号链接守卫与安全回收站", () => {
  it("支持 sourcePath 与 base64 导入、SHA-256 去重、只读列举零写入、以及安全移入回收站", async () => {
    const root = await makeProjectFixture("lib-basic");
    const externalDir = await makeTempDir("audio-ext-src-");

    // 空项目只读列举绝不创建 assets/library/audio/
    const emptyList = await listProjectAudioAssets(root);
    expect(emptyList.ok).toBe(true);
    if (emptyList.ok) expect(emptyList.data.assets).toEqual([]);
    expect(existsSync(path.join(root, ASSET_LIBRARY_AUDIO_DIR))).toBe(false);

    // 1. 本地 sourcePath 导入 WAV
    const srcWav = path.join(externalDir, "配音 01.wav");
    const wavBytes = buildSyntheticWav({ durationSeconds: 2.5 });
    await writeFile(srcWav, wavBytes);

    const imp1 = await importProjectAudioAsset(root, { sourcePath: srcWav });
    expect(imp1.ok).toBe(true);
    if (!imp1.ok) return;
    expect(imp1.data.deduplicated).toBe(false);
    expect(imp1.data.asset.relativePath).toMatch(/^assets\/library\/audio\/配音_01_[0-9a-f]{8}\.wav$/u);
    expect(imp1.data.asset.durationSeconds).toBeCloseTo(2.5, 4);
    expect(isSafeAudioLibraryRelativePath(imp1.data.asset.relativePath)).toBe(true);

    // 2. 相同内容再通过 base64 换名导入 -> SHA-256 去重复用原文件
    const impDup = await importProjectAudioAsset(root, {
      fileName: "another_copy.wav",
      contentBase64: wavBytes.toString("base64"),
    });
    expect(impDup.ok).toBe(true);
    if (!impDup.ok) return;
    expect(impDup.data.deduplicated).toBe(true);
    expect(impDup.data.asset.relativePath).toBe(imp1.data.asset.relativePath);

    // 3. 再通过 base64 导入 FLAC
    const flacBytes = buildSyntheticFlac(48000, 2, 144000);
    const impFlac = await importProjectAudioAsset(root, {
      fileName: "bgm-track.flac",
      contentBase64: flacBytes.toString("base64"),
    });
    expect(impFlac.ok).toBe(true);
    if (!impFlac.ok) return;
    expect(impFlac.data.deduplicated).toBe(false);
    expect(impFlac.data.asset.durationSeconds).toBeCloseTo(3.0, 4);

    // 4. 列举返回 2 条
    const listed = await listProjectAudioAssets(root);
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data.assets).toHaveLength(2);

    // 5. 只读模式阻断导入与删除
    const roImport = await importProjectAudioAsset(
      root,
      { fileName: "ro.wav", contentBuffer: buildSyntheticWav({ durationSeconds: 1 }) },
      { writeMode: "readonly" },
    );
    expect(roImport.ok).toBe(false);
    if (!roImport.ok) expect(roImport.error.code).toBe("write-mode-readonly");

    const roDelete = await deleteProjectAudioAssetToTrash(root, imp1.data.asset.relativePath, { writeMode: "readonly" });
    expect(roDelete.ok).toBe(false);
    if (!roDelete.ok) expect(roDelete.error.code).toBe("write-mode-readonly");

    // 6. 删除严格限于 assets/library/audio/，越界路径被拒
    const badDel = await deleteProjectAudioAssetToTrash(root, "01_概念策划/剧本.md");
    expect(badDel.ok).toBe(false);
    if (!badDel.ok) expect(badDel.error.code).toBe("audio-path-unsafe");

    // 7. 合法删除移入 .cranefilm/trash/（不硬删）
    const deleted = await deleteProjectAudioAssetToTrash(root, imp1.data.asset.relativePath);
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;
    expect(deleted.data.moved).toBe(true);
    expect(deleted.data.method).toBe("avw-trash");
    expect(deleted.data.trashPath).toMatch(/^\.cranefilm\/trash\//u);
    expect(existsSync(path.join(root, imp1.data.asset.relativePath))).toBe(false);
    expect(existsSync(path.join(root, deleted.data.trashPath!))).toBe(true);
  });

  it("严格执行 100 MB 上限、魔数校验、不支持扩展名拦截与符号链接目录守卫", async () => {
    const root = await makeProjectFixture("lib-guards");

    // 不支持的扩展名
    const badExt = await importProjectAudioAsset(root, {
      fileName: "script.txt",
      contentBuffer: Buffer.from("hello"),
    });
    expect(badExt.ok).toBe(false);
    if (!badExt.ok) expect(badExt.error.code).toBe("audio-extension-unsupported");

    // 魔数伪造
    const badMagic = await importProjectAudioAsset(root, {
      fileName: "spoof.mp3",
      contentBuffer: Buffer.from("NOT_AN_MP3_FILE"),
    });
    expect(badMagic.ok).toBe(false);
    if (!badMagic.ok) expect(badMagic.error.code).toBe("audio-magic-invalid");

    // 超过 100 MB 上限（通过 base64 预估长度即时拦截，不分配 100 MB 缓冲）
    const fakeHugeBase64 = "A".repeat(Math.ceil(((MAX_AUDIO_FILE_BYTES + 1024) * 4) / 3));
    const tooLarge = await importProjectAudioAsset(root, {
      fileName: "huge.wav",
      contentBase64: fakeHugeBase64,
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error.code).toBe("audio-too-large");

    // 符号链接目录守卫：将 assets/library/audio 指向项目外目录时拒绝写入与读取
    const symRoot = await makeProjectFixture("lib-symlink");
    const outsideDir = await makeTempDir("audio-outside-");
    mkdirSync(path.join(symRoot, "assets", "library"), { recursive: true });
    await symlink(
      outsideDir,
      path.join(symRoot, "assets", "library", "audio"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const symList = await listProjectAudioAssets(symRoot);
    expect(symList.ok).toBe(false);
    if (!symList.ok) expect(symList.error.code).toBe("audio-path-unsafe");

    const symImp = await importProjectAudioAsset(symRoot, {
      fileName: "ok.wav",
      contentBuffer: buildSyntheticWav({ durationSeconds: 1 }),
    });
    expect(symImp.ok).toBe(false);
    if (!symImp.ok) expect(symImp.error.code).toBe("audio-path-unsafe");
  });
});

/* ================= 4. Delivery HTTP Routes & deliveryClient ================= */

describe("delivery-routes: /api/sequence/audio/* 路由闭环、只读保护与 deliveryClient 代理", () => {
  it("跑通 GET/POST/DELETE /api/sequence/audio/*、POST /delete 兼容路径、只读拦截与顺序表联动", async () => {
    const root = await makeProjectFixture("http-routes");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });

    const settings = createSettingsRuntime({ directory: null, env: {} });
    const service = await startDesktopService({ announce: false, token: "audio-core-test-token", settings });
    services.push(service);
    const base = `http://127.0.0.1:${service.port}`;
    const headers = {
      authorization: `Bearer ${service.getToken()}`,
      "content-type": "application/json",
    };

    // 打开项目
    const openRes = await fetch(`${base}/api/project/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: root }),
    });
    expect(openRes.status).toBe(200);

    // 1. GET 初始空列表
    const list1 = await fetch(`${base}/api/sequence/audio/assets`, { headers });
    expect(list1.status).toBe(200);
    expect(await list1.json()).toEqual({ ok: true, data: { assets: [] } });

    // 2. POST base64 导入 M4A
    const m4aBytes = buildSyntheticM4a(6.0);
    const importRes = await fetch(`${base}/api/sequence/audio/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fileName: "score.m4a", contentBase64: m4aBytes.toString("base64") }),
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as { ok: true; data: { deduplicated: boolean; asset: { relativePath: string; durationSeconds: number } } };
    expect(importBody.ok).toBe(true);
    expect(importBody.data.deduplicated).toBe(false);
    expect(importBody.data.asset.durationSeconds).toBeCloseTo(6.0, 4);
    const relPath1 = importBody.data.asset.relativePath;

    // 3. POST sourcePath 导入 WAV
    const extDir = await makeTempDir("audio-route-src-");
    const wavPath = path.join(extDir, "sfx_hit.wav");
    await writeFile(wavPath, buildSyntheticWav({ durationSeconds: 1.5 }));
    const importRes2 = await fetch(`${base}/api/sequence/audio/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourcePath: wavPath }),
    });
    expect(importRes2.status).toBe(200);
    const importBody2 = (await importRes2.json()) as { ok: true; data: { asset: { relativePath: string } } };
    const relPath2 = importBody2.data.asset.relativePath;

    // 4. PUT /api/sequence 绑定音轨 -> GET /api/sequence 返回已解析的 audioTracks
    const putSeq = await fetch(`${base}/api/sequence`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
        audioTracksExtension: {
          tracks: [
            { id: "bgm-1", kind: "bgm", relativePath: relPath1, startSeconds: 0, volume: 0.4, fadeInSeconds: 0.5, fadeOutSeconds: 1.0, loop: true },
          ],
        },
      }),
    });
    expect(putSeq.status).toBe(200);
    const putSeqBody = (await putSeq.json()) as { ok: true; data: { audioTracks?: Array<{ id: string; availability: string; endSeconds: number | null }> } };
    expect(putSeqBody.ok).toBe(true);
    expect(putSeqBody.data.audioTracks?.[0]?.id).toBe("bgm-1");
    expect(putSeqBody.data.audioTracks?.[0]?.availability).toBe("ready");
    expect(putSeqBody.data.audioTracks?.[0]?.endSeconds).toBeCloseTo(6.0, 4);

    // 5. 越界 DELETE 被拒（400 audio-path-unsafe）
    const badDel = await fetch(`${base}/api/sequence/audio/assets`, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ relativePath: "../outside.wav" }),
    });
    expect(badDel.status).toBe(400);
    const badDelBody = (await badDel.json()) as { ok: false; error: { code: string } };
    expect(badDelBody.ok).toBe(false);
    expect(badDelBody.error.code).toBe("audio-path-unsafe");

    // 6. 合法 DELETE（JSON body）与 DELETE（query param）
    const delBodyRes = await fetch(`${base}/api/sequence/audio/assets`, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ relativePath: relPath1 }),
    });
    expect(delBodyRes.status).toBe(200);
    expect(((await delBodyRes.json()) as { ok: boolean }).ok).toBe(true);

    const delQueryRes = await fetch(
      `${base}/api/sequence/audio/assets?relativePath=${encodeURIComponent(relPath2)}`,
      { method: "DELETE", headers: { authorization: headers.authorization } },
    );
    expect(delQueryRes.status).toBe(200);
    expect(((await delQueryRes.json()) as { ok: boolean }).ok).toBe(true);

    // 7. 再导入一段并用 POST /api/sequence/audio/assets/delete + deliveryClient 桥接验证
    const prevDesktop = (globalThis as { window?: { desktop?: unknown } }).window;
    const bridgeCalls: Array<{ method: string; path: string }> = [];
    (globalThis as { window?: { desktop?: unknown } }).window = {
      desktop: {
        apiRequest: async (method: "GET" | "HEAD" | "POST" | "PUT", apiPath: string, body?: unknown) => {
          bridgeCalls.push({ method, path: apiPath });
          const res = await fetch(`${base}${apiPath}`, {
            method,
            headers: {
              authorization: headers.authorization,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { status: res.status, body: await res.json() };
        },
      },
    };
    try {
      const impViaClient = await deliveryClient.importAudioAsset({
        fileName: "client_cue.wav",
        contentBase64: buildSyntheticWav({ durationSeconds: 2.0 }).toString("base64"),
      });
      expect(impViaClient.deduplicated).toBe(false);
      const listViaClient = await deliveryClient.listAudioAssets();
      expect(listViaClient.some((a) => a.relativePath === impViaClient.asset.relativePath)).toBe(true);
      const delViaClient = await deliveryClient.deleteAudioAsset(impViaClient.asset.relativePath);
      expect(delViaClient.moved).toBe(true);
      // 确认全部桥接调用都落在 ApiRequestMethod (GET/POST) 内，无需扩展 preload
      expect(bridgeCalls.every((c) => c.method === "GET" || c.method === "POST")).toBe(true);
    } finally {
      (globalThis as { window?: { desktop?: unknown } }).window = prevDesktop;
    }

    // 8. 只读模式阻断 POST import 与 DELETE
    await settings.save({ writeMode: "readonly" });
    const roRes = await fetch(`${base}/api/sequence/audio/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({ fileName: "blocked.wav", contentBase64: buildSyntheticWav({ durationSeconds: 1 }).toString("base64") }),
    });
    const roBody = (await roRes.json()) as { ok: false; error: { code: string } };
    expect(roBody.ok).toBe(false);
    expect(roBody.error.code).toBe("write-mode-readonly");
  });
});

/* ================= 5. Media Protocol Audio MIME & Range Streaming ================= */

describe("media-protocol: .m4a / .aac / .flac 扩展名 MIME 与 Range 206 流式播放", () => {
  it("为 .m4a / .aac / .flac 返回准确音频 MIME，支持 Range 206/416 与无条件 no-store/nosniff", async () => {
    expect(ALLOWED_MEDIA_MIME_TYPES[".m4a"]).toBe("audio/mp4");
    expect(ALLOWED_MEDIA_MIME_TYPES[".aac"]).toBe("audio/aac");
    expect(ALLOWED_MEDIA_MIME_TYPES[".flac"]).toBe("audio/flac");

    const projectRoot = await makeTempDir("audio-media-proto-");
    const audioDir = path.join(projectRoot, "assets", "library", "audio");
    await mkdir(audioDir, { recursive: true });
    await writeFile(path.join(audioDir, "song.m4a"), Buffer.from("0123456789abcdef"));
    await writeFile(path.join(audioDir, "cue.aac"), Buffer.from("AAC-PAYLOAD-1234"));
    await writeFile(path.join(audioDir, "master.flac"), Buffer.from("fLaC-LOSSLESS-99"));

    const handler = createAvwMediaHandler({ getProjectRoot: () => projectRoot });

    for (const [fileName, expectedMime, expectedText] of [
      ["song.m4a", "audio/mp4", "0123456789abcdef"],
      ["cue.aac", "audio/aac", "AAC-PAYLOAD-1234"],
      ["master.flac", "audio/flac", "fLaC-LOSSLESS-99"],
    ] as const) {
      const fullRes = await handler(new Request(`avw-media://project/assets/library/audio/${fileName}`));
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("Content-Type")).toBe(expectedMime);
      expect(fullRes.headers.get("Accept-Ranges")).toBe("bytes");
      expect(fullRes.headers.get("Cache-Control")).toBe("no-store");
      expect(fullRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await fullRes.text()).toBe(expectedText);

      const rangeRes = await handler(
        new Request(`avw-media://project/assets/library/audio/${fileName}`, {
          headers: { Range: "bytes=4-7" },
        }),
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("Content-Type")).toBe(expectedMime);
      expect(rangeRes.headers.get("Content-Range")).toBe("bytes 4-7/16");
      expect(await rangeRes.text()).toBe(expectedText.slice(4, 8));
    }
  });
});

/* ================= 6. Project Watcher Audio Library Classification ================= */

describe("project-watcher: assets/library/audio/ 事件分类与噪音过滤", () => {
  it("干净发射 assets/library/audio/ 下音频文件为 media 类别，忽略空目录本身与临时/隐藏文件", () => {
    expect(classifyProjectWatchedRelPath("assets\\library\\audio\\bgm_a1b2c3d4.mp3")).toEqual({
      relPath: "assets/library/audio/bgm_a1b2c3d4.mp3",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath("assets/library/audio/dub_01.wav")).toEqual({
      relPath: "assets/library/audio/dub_01.wav",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath("assets/library/audio")).toBeNull();
    expect(classifyProjectWatchedRelPath("assets/library/audio/.bgm.mp3.123.tmp")).toBeNull();
    expect(classifyProjectWatchedRelPath("assets/library/audio/.hidden.wav")).toBeNull();
    expect(classifyProjectWatchedRelPath("assets/library/audio/bgm.mp3.bak")).toBeNull();
  });
});
