// Wave C2a 回归测试：U-069（FFmpeg Stage 1 音画同步 / GIF tpad / MP4+WebM 音轨探测上限与 SeekHead）、
// U-070（FFmpeg 分步与总超时、取消树杀、audio-probe ffmpegPath=null 与参数注入防护）、
// U-071（多轨音频 afade/adelay/volume 边界与原始 .aac aloop 循环）+ D5 四处 LGPL 滤镜清单同步。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { probeAudioFile } from "../src/service/export/audio-probe.js";
import {
  assertSafeFfmpegPathArg,
  buildAudioMixFilterComplex,
  buildConcatFfmpegArgs,
  buildSegmentFfmpegArgs,
  probeMediaHasAudioStream,
  runFfmpegMp4Pipeline,
  terminateChildProcessTree,
} from "../src/service/export/ffmpeg-runner.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "../src/service/export/types.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(desktopRoot, "../..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeClip(overrides: Partial<ExportPlanClip> = {}): ExportPlanClip {
  return {
    order: 1,
    usageId: "u-001",
    shotId: "shot-001",
    shotKey: "镜头-001",
    storyboardNames: ["分镜-01"],
    clipType: "video",
    fitMode: "contain",
    segmentDirName: "01_镜头-001",
    timelineClipName: "01_镜头-001",
    sourceDurationSeconds: 5,
    trimStartSeconds: 0,
    trimEndSeconds: null,
    effectiveSeconds: 3.5,
    startSeconds: 0,
    endSeconds: 3.5,
    stagedMediaAbsolutePath: "/tmp/a.mp4",
    packageMediaRelativePath: "./01_镜头-001/a.mp4",
    fileName: "a.mp4",
    audioEnabled: true,
    audioVolume: 1,
    hasAudioStream: true,
    missing: false,
    ...overrides,
  };
}

function makeAudioClip(overrides: Partial<ExportPlanAudioClip> = {}): ExportPlanAudioClip {
  return {
    id: "bgm_01",
    kind: "bgm",
    label: "配乐",
    relativePath: "assets/library/audio/bgm_01.wav",
    absolutePath: "/tmp/bgm_01.wav",
    extension: ".wav",
    fileName: "bgm_01.wav",
    startSeconds: 0,
    endSeconds: 5,
    effectiveSeconds: 5,
    trimStartSeconds: 0,
    sourceDurationSeconds: 10,
    volume: 0.8,
    muted: false,
    fadeInSeconds: 0,
    fadeOutSeconds: 0,
    loop: false,
    ...overrides,
  };
}

/** 构造最小合法 EBML VINT 长度编码（仅用于 < 127 字节小测试元素）。 */
function ebmlSmallSize(len: number): Buffer {
  return Buffer.from([0x80 | len]);
}

function ebmlElem(idBytes: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), ebmlSmallSize(payload.length), payload]);
}

/** 构造带 SeekHead -> 未知长度 Cluster -> 尾部 Tracks 的流式 WebM 样例。 */
function buildStreamingWebmWithTrailingTracks(trackType: 1 | 2): Buffer {
  const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], ebmlElem([0x42, 0x86], Buffer.from([1])));
  // Cluster 使用未知长度 (0x01ffffffffffffff)，后随 4 字节负载
  const unknownCluster = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ]);
  const trackEntry = ebmlElem([0xae], ebmlElem([0x83], Buffer.from([trackType])));
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);

  // 先用 1 字节占位求 SeekHead 长度，再回填真实相对 Segment dataStart 的 Tracks 偏移
  const makeSeekHead = (posByte: number): Buffer =>
    ebmlElem(
      [0x11, 0x4d, 0x9b, 0x74],
      ebmlElem(
        [0x4d, 0xbb],
        Buffer.concat([
          ebmlElem([0x53, 0xab], Buffer.from([0x16, 0x54, 0xae, 0x6b])),
          ebmlElem([0x53, 0xac], Buffer.from([posByte])),
        ]),
      ),
    );
  const probeSeekHead = makeSeekHead(0);
  const tracksRelOffset = probeSeekHead.length + unknownCluster.length;
  const seekHead = makeSeekHead(tracksRelOffset);
  const segmentBody = Buffer.concat([seekHead, unknownCluster, tracks]);
  const segment = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    segmentBody,
  ]);
  return Buffer.concat([ebmlHeader, segment]);
}

describe("U-069: Stage 1 音画同步、GIF tpad 定格与 MP4/WebM 音轨探测加固", () => {
  it("probeMediaHasAudioStream 对 50,000 个空盒 MP4 快速有界返回 false，并支持 SeekHead 跳转解析未知长度 Cluster 后的尾部 Tracks", async () => {
    const dir = await makeTempDir("avw-u069-probe-");

    // 1) 50,000 个 8 字节 free 盒的畸形 MP4（400KB）必须在有界步数内快速终止
    const boxCount = 50_000;
    const mp4Buf = Buffer.alloc(boxCount * 8);
    for (let i = 0; i < boxCount; i += 1) {
      const off = i * 8;
      mp4Buf.writeUInt32BE(8, off);
      mp4Buf.write("free", off + 4, "latin1");
    }
    const craftedMp4 = path.join(dir, "many-free-boxes.mp4");
    await writeFile(craftedMp4, mp4Buf);
    const t0 = performance.now();
    expect(probeMediaHasAudioStream(craftedMp4)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1000);

    // 2) WebM：SeekHead 指向未知长度 Cluster 之后的尾部音轨 Tracks（TrackType=2 -> true，TrackType=1 -> false）
    const webmAudio = path.join(dir, "streaming-audio.webm");
    const webmVideoOnly = path.join(dir, "streaming-video-only.webm");
    await writeFile(webmAudio, buildStreamingWebmWithTrailingTracks(2));
    await writeFile(webmVideoOnly, buildStreamingWebmWithTrailingTracks(1));
    expect(probeMediaHasAudioStream(webmAudio)).toBe(true);
    expect(probeMediaHasAudioStream(webmVideoOnly)).toBe(false);
  });

  it("buildSegmentFfmpegArgs 在 hasAudioStream=undefined 时保底 anullsrc，有声视频带 async=1/apad=whole_dur/atrim/tpad/avoid_negative_ts，GIF 带 tpad", () => {
    // 1) hasAudioStream === undefined 绝不盲目 -map 0:a:0?，保底生成 anullsrc
    const unknownAudioArgs = buildSegmentFfmpegArgs({
      clip: makeClip({ hasAudioStream: undefined, audioEnabled: true }),
      outputPath: "/tmp/out.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "libopenh264",
    });
    const unknownJoined = unknownAudioArgs.join(" ");
    expect(unknownJoined).toContain("anullsrc=channel_layout=stereo:sample_rate=48000");
    expect(unknownJoined).not.toContain("0:a:0?");
    expect(unknownJoined).toContain("tpad=stop_mode=clone:stop_duration=3.5");

    // 2) hasAudioStream === true 时带精准重采样、有界 apad+atrim、tpad 与 -avoid_negative_ts make_zero
    const voicedArgs = buildSegmentFfmpegArgs({
      clip: makeClip({ hasAudioStream: true, audioEnabled: true, effectiveSeconds: 3.5 }),
      outputPath: "/tmp/out.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "h264_mf",
    });
    const voicedJoined = voicedArgs.join(" ");
    expect(voicedJoined).toContain("aresample=48000:async=1:first_pts=0");
    expect(voicedJoined).toContain(",apad=whole_dur=3.5,atrim=0:3.5");
    expect(voicedJoined).toContain("tpad=stop_mode=clone:stop_duration=3.5");
    expect(voicedJoined).toContain("-avoid_negative_ts make_zero");
    expect(voicedArgs.slice(-3)).toEqual(["-t", "3.5", "/tmp/out.mp4"]);

    // 3) GIF 静帧保留 -f gif -ignore_loop 0 并附加 tpad 定格防尾段提前 EOF
    const gifArgs = buildSegmentFfmpegArgs({
      clip: makeClip({
        clipType: "intentional_still",
        stagedMediaAbsolutePath: "/tmp/loop.gif",
        effectiveSeconds: 2,
      }),
      outputPath: "/tmp/gif.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "libopenh264",
    });
    const gifJoined = gifArgs.join(" ");
    expect(gifJoined).toContain("-f gif -ignore_loop 0 -t 2 -i /tmp/loop.gif");
    expect(gifJoined).toContain("tpad=stop_mode=clone:stop_duration=2");
  });
});

describe("U-070: FFmpeg 分步/总超时、取消不回退、进程树终止、audio-probe ffmpegPath=null 与参数注入防护", () => {
  it("assertSafeFfmpegPathArg 与 buildSegmentFfmpegArgs 阻断前置 '-'、协议前缀与控制字符，放行正常相对/POSIX/Windows 路径", () => {
    for (const bad of ["-evil.mp4", " -i", "http://evil.invalid/a.mp4", "concat:a|b", "file:///etc/passwd", "pipe:0", "a\nb.mp4", "a\0b.mp4"]) {
      expect(() => assertSafeFfmpegPathArg(bad, "素材路径"), `expected rejection for ${JSON.stringify(bad)}`).toThrow();
      expect(() =>
        buildSegmentFfmpegArgs({
          clip: makeClip({ stagedMediaAbsolutePath: bad }),
          outputPath: "/tmp/out.mp4",
          width: 1280,
          height: 720,
          fps: 24,
          videoCodec: "libopenh264",
        }),
      ).toThrow();
    }

    const winDrivePath = ["D:", "studio", "clip.mp4"].join("\\");
    for (const okPath of ["clip.mp4", "/tmp/a.mp4", "/tmp/frame%02d.png", winDrivePath]) {
      expect(assertSafeFfmpegPathArg(okPath, "素材路径")).toBe(okPath);
    }
  });

  it("runFfmpegMp4Pipeline 单步超时触发 h264_mf -> libopenh264 回退；总超时立即中止并清理 .ffmpeg-parts 与半成品", async () => {
    const dir = await makeTempDir("avw-u070-timeout-");
    const clipSrc = path.join(dir, "src.mp4");
    writeFileSync(clipSrc, "mp4-stub");

    // 1) h264_mf 单步卡死 -> stepTimeoutMs 触发回退 libopenh264 并最终成功
    const codecsAttempted: string[] = [];
    const fallbackRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir: dir,
      clips: [makeClip({ stagedMediaAbsolutePath: clipSrc, effectiveSeconds: 2 })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      stepTimeoutMs: 50,
      totalTimeoutMs: 5_000,
      executor: async (_exe, args, opts) => {
        const out = args.at(-1)!;
        const codecIdx = args.indexOf("-c:v");
        const codec = codecIdx >= 0 ? args[codecIdx + 1]! : "copy";
        codecsAttempted.push(codec);
        if (codec === "h264_mf") {
          return await new Promise((resolve) => {
            opts.signal?.addEventListener("abort", () => {
              resolve({ ok: false, stderr: "step timed out", exitCode: null });
            }, { once: true });
          });
        }
        mkdirSync(path.dirname(out), { recursive: true });
        writeFileSync(out, Buffer.from("valid-mp4-bytes"));
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.codecUsed).toBe("libopenh264");
    expect(codecsAttempted.slice(0, 2)).toEqual(["h264_mf", "libopenh264"]);
    expect(existsSync(path.join(dir, ".ffmpeg-parts"))).toBe(false);

    // 2) 总超时 totalTimeoutMs 命中后不继续回退，并清理临时目录与半成品
    const dir2 = await makeTempDir("avw-u070-total-timeout-");
    const clipSrc2 = path.join(dir2, "src2.mp4");
    writeFileSync(clipSrc2, "mp4-stub");
    let attempts = 0;
    const totalRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir: dir2,
      clips: [makeClip({ stagedMediaAbsolutePath: clipSrc2, effectiveSeconds: 2 })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      stepTimeoutMs: 5_000,
      totalTimeoutMs: 50,
      executor: async (_exe, _args, opts) => {
        attempts += 1;
        return await new Promise((resolve) => {
          opts.signal?.addEventListener("abort", () => {
            resolve({ ok: false, stderr: "total timeout", exitCode: null });
          }, { once: true });
        });
      },
    });
    expect(totalRes.ok).toBe(false);
    expect(attempts).toBe(1);
    expect(existsSync(path.join(dir2, ".ffmpeg-parts"))).toBe(false);
    expect(existsSync(path.join(dir2, "成片粗剪.mp4"))).toBe(false);
  });

  it("probeAudioFile 在 ffmpegPath=null 且 allowFfmpegFallback=true 时仍允许解析随包/环境变量兜底，且传入绝对路径", async () => {
    const dir = await makeTempDir("avw-u070-audio-probe-");
    // 构造仅有 fLaC 魔数 + STREAMINFO(totalSamples=0) 的 FLAC 文件，纯 Node 判合法但时长为 null
    const flacBuf = Buffer.alloc(42);
    flacBuf.write("fLaC", 0, "ascii");
    flacBuf[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
    flacBuf[5] = 0x00;
    flacBuf[6] = 0x00;
    flacBuf[7] = 34;
    // sampleRate=48000 (20 bits), channels=2 (3 bits -> 1), bps=16 (5 bits -> 15), totalSamples=0 (36 bits)
    flacBuf[18] = (48000 >> 12) & 0xff;
    flacBuf[19] = (48000 >> 4) & 0xff;
    flacBuf[20] = ((48000 & 0x0f) << 4) | (1 << 1) | 0;
    flacBuf[21] = 15 << 4;
    const flacPath = path.join(dir, "nodur.flac");
    await writeFile(flacPath, flacBuf);

    let capturedArgs: string[] = [];
    const probed = await probeAudioFile(flacPath, {
      ffmpegPath: null,
      allowFfmpegFallback: true,
      ffmpegExecutor: async (_exe, args) => {
        capturedArgs = args;
        return { stderr: "  Duration: 00:00:04.25, start: 0.000000, bitrate: 256 kb/s\n", exitCode: 1 };
      },
    });
    expect(probed.valid).toBe(true);
    expect(probed.probeSource).toBe("ffmpeg-fallback");
    expect(probed.durationSeconds).toBeCloseTo(4.25, 3);
    expect(capturedArgs).toContain(path.resolve(flacPath));

    // 真实进程树终止辅助函数可干净结束挂起子进程
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    await terminateChildProcessTree(child);
    expect(child.stdout?.destroyed).toBe(true);
    expect(child.stderr?.destroyed).toBe(true);
  });
});

describe("U-071 & D5: 多轨音频滤镜边界、音量夹紧、.aac aloop 循环与 4 处 LGPL 清单一致性", () => {
  it("亚毫秒 afade 不输出 d=0，超界/越过视频总时长的音频片段被裁剪或跳过，音量夹紧到 [0, 2]", () => {
    // 1) 亚毫秒 fadeIn / fadeOut 不生成 afade=...:d=0
    const tinyFadeFilter = buildAudioMixFilterComplex([
      makeAudioClip({
        id: "tiny_fade",
        fadeInSeconds: 1e-7,
        fadeOutSeconds: 1e-7,
        effectiveSeconds: 3,
      }),
    ]);
    expect(tinyFadeFilter).not.toContain("afade=");

    // 2) startSeconds 超出 86,400s 上限 -> 直接过滤掉，绝不输出巨额 adelay
    expect(
      buildAudioMixFilterComplex([
        makeAudioClip({ id: "huge_delay", startSeconds: 100_000, effectiveSeconds: 2 }),
      ]),
    ).toBe("");

    // 3) 传入 videoTotalDurationSeconds=10：start>=10 的剪辑被裁剪跳过，8..13 被截断到 duration=2
    const boundedFilter = buildAudioMixFilterComplex(
      [
        makeAudioClip({ id: "tail_clip", startSeconds: 8, effectiveSeconds: 5, fadeInSeconds: 2, fadeOutSeconds: 2 }),
        makeAudioClip({ id: "after_end", startSeconds: 12, effectiveSeconds: 3 }),
      ],
      { videoTotalDurationSeconds: 10 },
    );
    expect(boundedFilter).toContain("atrim=start=0:duration=2");
    expect(boundedFilter).toContain("afade=t=in:st=0:d=1");
    expect(boundedFilter).toContain("afade=t=out:st=1:d=1");
    expect(boundedFilter).toContain("amix=inputs=2:");
    expect(boundedFilter).not.toContain("adelay=12000|12000");

    // 4) buildSegmentFfmpegArgs 夹紧非法音量（NaN -> 1, -5 -> 0, 99 -> 2）并拒绝非法时长
    const nanVol = buildSegmentFfmpegArgs({
      clip: makeClip({ audioVolume: Number.NaN }),
      outputPath: "/tmp/out.mp4",
      width: 1280,
      height: 720,
      fps: 24,
      videoCodec: "libopenh264",
    });
    expect(nanVol.join(" ")).not.toContain("volume=");

    const negVol = buildSegmentFfmpegArgs({
      clip: makeClip({ audioVolume: -5 }),
      outputPath: "/tmp/out.mp4",
      width: 1280,
      height: 720,
      fps: 24,
      videoCodec: "libopenh264",
    });
    expect(negVol.join(" ")).toContain(",volume=0,");

    const hugeVol = buildSegmentFfmpegArgs({
      clip: makeClip({ audioVolume: 99 }),
      outputPath: "/tmp/out.mp4",
      width: 1280,
      height: 720,
      fps: 24,
      videoCodec: "libopenh264",
    });
    expect(hugeVol.join(" ")).toContain(",volume=2,");

    expect(() =>
      buildSegmentFfmpegArgs({
        clip: makeClip({ effectiveSeconds: 0 }),
        outputPath: "/tmp/out.mp4",
        width: 1280,
        height: 720,
        fps: 24,
        videoCodec: "libopenh264",
      }),
    ).toThrow();
  });

  it("原始 ADTS .aac 循环改用 aloop 而非 -stream_loop -1，.wav 循环保持 -stream_loop -1；4 处 LGPL 滤镜清单同步包含 tpad 与 aloop", async () => {
    const aacLoop = makeAudioClip({
      id: "bgm_aac",
      extension: ".aac",
      fileName: "bgm.aac",
      relativePath: "assets/library/audio/bgm.aac",
      absolutePath: "/tmp/bgm.aac",
      loop: true,
      effectiveSeconds: 8,
      sourceDurationSeconds: 3,
    });
    const wavLoop = makeAudioClip({
      id: "bgm_wav",
      extension: ".wav",
      fileName: "bgm.wav",
      loop: true,
      effectiveSeconds: 8,
      sourceDurationSeconds: 3,
    });

    const args = buildConcatFfmpegArgs({
      concatListPath: "concat.txt",
      outputMp4Path: "/tmp/out.mp4",
      assPath: null,
      fontsDir: null,
      videoCodec: "libopenh264",
      stagedAudioInputs: [
        { stagedFileName: "audio-001.aac", clip: aacLoop },
        { stagedFileName: "audio-002.wav", clip: wavLoop },
      ],
    });
    const joined = args.join(" ");
    expect(joined).not.toContain("-stream_loop -1 -i audio-001.aac");
    expect(joined).toContain("-i audio-001.aac");
    expect(joined).toContain("-stream_loop -1 -i audio-002.wav");
    expect(joined).toContain("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,aloop=loop=-1:size=2147483647,atrim=start=0:duration=8");
    expect(joined).not.toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,aloop=");

    // D5 Option 1：四处 LGPL 清单保持完全一致且均含 tpad / aloop
    const wf = await readFile(path.join(repoRoot, ".github", "workflows", "build-ffmpeg-lgpl.yml"), "utf8");
    const doc = await readFile(path.join(desktopRoot, "resources", "LICENSES", "FFMPEG-SOURCES-AND-BUILD.md"), "utf8");
    const cfg = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");
    const extract = (txt: string) => [...txt.matchAll(/--enable-filter=([a-z0-9_,]+)/gu)].map((m) => m[1]!.split(",").sort());
    const wfLists = extract(wf);
    expect(wfLists).toHaveLength(2);
    expect(wfLists[0]).toEqual(wfLists[1]);
    expect(extract(doc)[0]).toEqual(wfLists[0]);
    expect(extract(cfg)[0]).toEqual(wfLists[0]);
    expect(wfLists[0]).toContain("tpad");
    expect(wfLists[0]).toContain("aloop");
    expect(wf).toContain("alimiter tpad aloop");
  });
});
