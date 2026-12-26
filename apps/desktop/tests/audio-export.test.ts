// Wave 2A (audio-export) 回归与契约测试：
// - FFmpeg Stage 2 多轨混音（buildAudioMixFilterComplex、纯 ASCII 暂存音频、afade 限幅、有界循环 BGM、-c:v copy 保持、h264_mf 回退与 D3-06 取消不回退、.ffmpeg-parts 清理）；
// - OTIO 多轨音频（Track.1 / Gap.1 / Clip.2、同轨重叠拆子轨防负 Gap、ExternalReference.1 指向 ./音频素材/...、零转场）；
// - FCP7 XML 多轨音频（<audio><track><clipitem>、重叠拆子轨、XML 转义、零转场）；
// - 导出预检多轨音频非阻断警告（缺失 / 损坏不可读 / 未绑定 / 0 时长 / 静音统计，永不阻断视频导出）；
// - runExport 三路线编排（路线 1 音频素材/ 暂存与清单说明文档、路线 2 混音直出、路线 3 剪映草稿传递、ExportSummary.audioTracks 统计）；
// - 剪映草稿多轨音频（materials.audios / audio_fades / tracks[type=audio] / 循环平铺 / 越界与缺失告警 / jycrypto 自检保留）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  buildAudioMixFilterComplex,
  buildConcatFfmpegArgs,
  runFfmpegMp4Pipeline,
} from "../src/service/export/ffmpeg-runner.js";
import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import { runExportPreflight } from "../src/service/export/preflight.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "../src/service/export/types.js";
import { importProjectAudioAsset } from "../src/service/project/audio-library.js";
import { sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { runExport } from "../src/service/tasks/export.js";
import { createRealJianyingDraftGenerator } from "../src/service/tasks/jianying-draft-runner.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];
const tempDirs: string[] = [];

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`audio-export-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildSyntheticWav(durationSeconds: number, options: { sampleRate?: number; channels?: number } = {}): Buffer {
  const sampleRate = options.sampleRate ?? 48000;
  const channels = options.channels ?? 2;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = Math.max(0, Math.round(byteRate * durationSeconds));
  const payloadLen = Math.min(dataSize, 512);
  const buf = Buffer.alloc(44 + payloadLen);
  buf.write("RIFF", 0, 4, "latin1");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "latin1");
  buf.write("fmt ", 12, 4, "latin1");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, 4, "latin1");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makePlanClip(overrides: Partial<ExportPlanClip> & { order: number; usageId: string }): ExportPlanClip {
  return {
    order: overrides.order,
    usageId: overrides.usageId,
    shotId: overrides.shotId ?? "shot-001",
    shotKey: overrides.shotKey ?? "场-001/镜头组-001/镜头-001",
    storyboardNames: overrides.storyboardNames ?? ["分镜-01"],
    clipType: overrides.clipType ?? "video",
    fitMode: overrides.fitMode ?? "contain",
    segmentDirName: overrides.segmentDirName ?? "01_镜头-001",
    timelineClipName: overrides.timelineClipName ?? `#01_镜头-001_${overrides.usageId}`,
    sourceDurationSeconds: overrides.sourceDurationSeconds ?? 4,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    trimEndSeconds: overrides.trimEndSeconds ?? 4,
    effectiveSeconds: overrides.effectiveSeconds ?? 4,
    startSeconds: overrides.startSeconds ?? 0,
    endSeconds: overrides.endSeconds ?? 4,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? "./01_镜头-001/v.mp4",
    fileName: overrides.fileName ?? "v.mp4",
    audioEnabled: overrides.audioEnabled ?? true,
    audioVolume: overrides.audioVolume ?? 1,
    hasAudioStream: overrides.hasAudioStream ?? false,
    missing: overrides.missing ?? false,
  };
}

function makePlanAudioClip(overrides: Partial<ExportPlanAudioClip> & { id: string }): ExportPlanAudioClip {
  const startSeconds = overrides.startSeconds ?? 0;
  const effectiveSeconds = overrides.effectiveSeconds ?? 3;
  return {
    id: overrides.id,
    kind: overrides.kind ?? "bgm",
    label: overrides.label ?? "测试音轨",
    relativePath: overrides.relativePath ?? "assets/library/audio/bgm_12345678.wav",
    absolutePath: overrides.absolutePath ?? "C:/fake/bgm_12345678.wav",
    extension: overrides.extension ?? ".wav",
    fileName: overrides.fileName ?? "bgm_12345678.wav",
    startSeconds,
    endSeconds: overrides.endSeconds ?? startSeconds + effectiveSeconds,
    effectiveSeconds,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    sourceDurationSeconds: overrides.sourceDurationSeconds === undefined ? 6 : overrides.sourceDurationSeconds,
    volume: overrides.volume ?? 1,
    muted: overrides.muted ?? false,
    fadeInSeconds: overrides.fadeInSeconds ?? 0,
    fadeOutSeconds: overrides.fadeOutSeconds ?? 0,
    loop: overrides.loop ?? false,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? null,
  };
}

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/* ================= 1. FFmpeg Multi-Track Audio Mixing & Security ================= */

describe("ffmpeg-runner: 多轨混音 filter_complex、纯 ASCII 暂存、afade 限幅、循环有界与 D3-06 取消", () => {
  it("buildAudioMixFilterComplex 准确生成重采样/afade 限幅/音量/延时/amix/alimiter，且绝不含原始文件名", () => {
    expect(buildAudioMixFilterComplex([])).toBe("");
    expect(buildAudioMixFilterComplex([makePlanAudioClip({ id: "muted_1", muted: true })])).toBe("");

    const filter = buildAudioMixFilterComplex([
      makePlanAudioClip({
        id: "bgm_1",
        kind: "bgm",
        label: "带中文和引号'分号;的配乐",
        fileName: "恶魔'文件名;test.mp3",
        startSeconds: 0,
        effectiveSeconds: 3,
        trimStartSeconds: 0.5,
        volume: 0.35,
        // 故意超限：fadeIn=10、fadeOut=10 对 3s 片段必须各自夹紧到 <= 1.5s，且 st=1.5 >= 0
        fadeInSeconds: 10,
        fadeOutSeconds: 10,
        loop: true,
        sourceDurationSeconds: 2,
      }),
      makePlanAudioClip({
        id: "sfx_1",
        kind: "sfx",
        label: "金属碰撞",
        startSeconds: 1.25,
        effectiveSeconds: 1.5,
        trimStartSeconds: 0,
        volume: 1.8,
        fadeInSeconds: 0.2,
        fadeOutSeconds: 0,
      }),
    ]);

    expect(filter).toContain("[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a0]");
    expect(filter).toContain(
      "[1:a]atrim=start=0.5:duration=3,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=0:d=1.5,afade=t=out:st=1.5:d=1.5,volume=0.35,adelay=0|0[a1]",
    );
    expect(filter).toContain(
      "[2:a]atrim=start=0:duration=1.5,asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=0:d=0.2,volume=1.8,adelay=1250|1250[a2]",
    );
    expect(filter).toContain(
      "[a0][a1][a2]amix=inputs=3:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50[aout]",
    );
    // 安全红线：滤镜图绝不掺杂原始文件名或标签
    expect(filter).not.toContain("恶魔");
    expect(filter).not.toContain("'");
    expect(filter).not.toContain("带中文");
  });

  it("Stage 2 暂存纯 ASCII 音频（audio-001.wav / audio-002.mp3）、无字幕时保持 -c:v copy、循环 BGM 带 -stream_loop -1 且清理 .ffmpeg-parts", async () => {
    const stagingDir = await makeTempDir("avw-audio-mix-stage2-");
    const videoSrc = path.join(stagingDir, "clip.mp4");
    const trickyAudioA = path.join(stagingDir, "Mike's BGM;第1版.wav");
    const trickyAudioB = path.join(stagingDir, "中文 音效'爆裂.mp3");
    writeFileSync(videoSrc, "mp4-stub");
    writeFileSync(trickyAudioA, buildSyntheticWav(2));
    writeFileSync(trickyAudioB, Buffer.from([0xff, 0xfb, 0x90, 0x00]));

    let observedStage2Args: string[] = [];
    let observedStagedFilesInParts: string[] = [];

    const result = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir,
      clips: [makePlanClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: videoSrc, effectiveSeconds: 6 })],
      audioClips: [
        makePlanAudioClip({
          id: "bgm_loop",
          kind: "bgm",
          fileName: path.basename(trickyAudioA),
          absolutePath: trickyAudioA,
          extension: ".wav",
          startSeconds: 0,
          effectiveSeconds: 6,
          sourceDurationSeconds: 2,
          volume: 0.3,
          fadeInSeconds: 1,
          fadeOutSeconds: 1,
          loop: true,
        }),
        makePlanAudioClip({
          id: "sfx_hit",
          kind: "sfx",
          fileName: path.basename(trickyAudioB),
          absolutePath: trickyAudioB,
          extension: ".mp3",
          startSeconds: 2.5,
          effectiveSeconds: 1,
          volume: 1.4,
          loop: false,
        }),
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      executor: async (_exe, args) => {
        const outPath = args[args.length - 1]!;
        if (args.includes("concat")) {
          observedStage2Args = [...args];
          const partsDir = path.join(stagingDir, ".ffmpeg-parts");
          observedStagedFilesInParts = readdirSync(partsDir).sort();
        }
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, Buffer.from("fake-mixed-mp4"));
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });

    expect(result.ok).toBe(true);
    expect(observedStagedFilesInParts).toContain("audio-001.wav");
    expect(observedStagedFilesInParts).toContain("audio-002.mp3");

    const joined = observedStage2Args.join(" ");
    // BGM loop 使用 -stream_loop -1 + 纯 ASCII audio-001.wav；非循环 SFX 不带 -stream_loop -1
    expect(joined).toContain("-stream_loop -1 -i audio-001.wav");
    expect(joined).toContain("-i audio-002.mp3");
    expect(joined).not.toContain("-stream_loop -1 -i audio-002.mp3");
    // 原始用户文件名绝不出现在 FFmpeg 参数中
    expect(joined).not.toContain("Mike's");
    expect(joined).not.toContain("中文");
    // 无字幕且无混编时保持视频流直拷 -c:v copy，同时混音重编 AAC 192k 48kHz 2ch
    expect(joined).toContain("-map 0:v:0 -c:v copy");
    expect(joined).toContain("-map [aout] -c:a aac -b:a 192k -ar 48000 -ac 2");
    expect(joined).toContain("atrim=start=0:duration=6");
    expect(joined).toContain("amix=inputs=3:duration=first:dropout_transition=0:normalize=0");
    expect(joined).toContain("alimiter=limit=0.98:attack=5:release=50");
    // 完成后彻底清理 .ffmpeg-parts（含 audio-* 暂存）
    expect(existsSync(path.join(stagingDir, ".ffmpeg-parts"))).toBe(false);
  });

  it("有字幕 + 多轨混音时保留 h264_mf -> libopenh264 回退与 D3-06 取消不回退；无音频时 Stage 2 保持原样；非法 id/文件名立拒", async () => {
    const stagingDir = await makeTempDir("avw-audio-mix-fallback-");
    const videoSrc = path.join(stagingDir, "clip.mp4");
    const assFile = path.join(stagingDir, "sub.ass");
    const wavFile = path.join(stagingDir, "voice.wav");
    writeFileSync(videoSrc, "mp4-stub");
    writeFileSync(assFile, "[Script Info]\n", "utf8");
    writeFileSync(wavFile, buildSyntheticWav(2));

    // 1. 无音频时保持 -c copy，不注入 -filter_complex
    const noAudioArgs = buildConcatFfmpegArgs({
      concatListPath: "concat.txt",
      outputMp4Path: path.join(stagingDir, "out.mp4"),
      assPath: null,
      fontsDir: null,
      videoCodec: "h264_mf",
    });
    expect(noAudioArgs).toContain("-c");
    expect(noAudioArgs).toContain("copy");
    expect(noAudioArgs).not.toContain("-filter_complex");

    // 2. 非法暂存音频文件名立拒
    expect(() =>
      buildConcatFfmpegArgs({
        concatListPath: "concat.txt",
        outputMp4Path: path.join(stagingDir, "out.mp4"),
        assPath: null,
        fontsDir: null,
        videoCodec: "h264_mf",
        stagedAudioInputs: [
          { stagedFileName: "../evil.wav", clip: makePlanAudioClip({ id: "a1", absolutePath: wavFile }) },
        ],
      }),
    ).toThrow();

    // 3. 绕过 schema 传入恶意音频 id 立即拒绝且不调 FFmpeg
    const spyExec = vi.fn(async () => ({ ok: true, stderr: "", exitCode: 0 }));
    const badIdRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir,
      clips: [makePlanClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: videoSrc })],
      audioClips: [makePlanAudioClip({ id: "../../evil", absolutePath: wavFile })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      executor: spyExec,
    });
    expect(badIdRes.ok).toBe(false);
    expect(spyExec).not.toHaveBeenCalled();

    // 4. Stage 2 ASS + 混音：h264_mf 失败后回退到 libopenh264
    const stage2Codecs: string[] = [];
    const fallbackRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir,
      clips: [makePlanClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: videoSrc })],
      audioClips: [makePlanAudioClip({ id: "dub_1", kind: "dubbing", absolutePath: wavFile })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: assFile,
      executor: async (_exe, args) => {
        const outPath = args[args.length - 1]!;
        if (args.includes("concat")) {
          const codec = args[args.indexOf("-c:v") + 1]!;
          stage2Codecs.push(codec);
          if (codec === "h264_mf") {
            return { ok: false, stderr: "h264_mf init failed", exitCode: 1 };
          }
        }
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, Buffer.from("mp4-fallback"));
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.codecUsed).toBe("libopenh264");
    expect(stage2Codecs).toEqual(["h264_mf", "libopenh264"]);

    // 5. D3-06：Stage 2 运行期间被用户取消，绝不二次回退 libopenh264
    const abortCtrl = new AbortController();
    const cancelStage2Calls: string[] = [];
    const cancelRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir,
      clips: [makePlanClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: videoSrc })],
      audioClips: [makePlanAudioClip({ id: "dub_1", kind: "dubbing", absolutePath: wavFile })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: assFile,
      signal: abortCtrl.signal,
      executor: async (_exe, args) => {
        const outPath = args[args.length - 1]!;
        if (args.includes("concat")) {
          cancelStage2Calls.push(args[args.indexOf("-c:v") + 1]!);
          abortCtrl.abort();
          return { ok: false, stderr: "cancelled", exitCode: null };
        }
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, Buffer.from("seg-mp4"));
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(cancelRes.ok).toBe(false);
    expect(cancelStage2Calls).toEqual(["h264_mf"]);
    expect(existsSync(path.join(stagingDir, ".ffmpeg-parts"))).toBe(false);
  });
});

/* ================= 2. OTIO & FCP7 XML Multi-Track Audio ================= */

describe("otio & fcp7xml: 多轨音频轨道、同轨重叠拆子轨防负 Gap、元数据与零转场", () => {
  it("renderOtioTimeline 输出 Audio Track.1 / Gap.1 / Clip.2，同轨重叠自动拆分子轨且零转场", () => {
    const raw = renderOtioTimeline({
      name: "demo-seq",
      fps: 24,
      aspectRatio: "16:9",
      clips: [makePlanClip({ order: 1, usageId: "u1", effectiveSeconds: 10 })],
      subtitles: [],
      audioClips: [
        // 同为 dubbing 且有重叠（0..4s 与 2..5s）+ 第三段在 6..8s（与第一段之间有 2s Gap）
        makePlanAudioClip({
          id: "dub_1",
          kind: "dubbing",
          label: "对白一",
          fileName: "dub1.wav",
          packageMediaRelativePath: "./音频素材/dub1.wav",
          startSeconds: 0,
          effectiveSeconds: 4,
          trimStartSeconds: 0.5,
          sourceDurationSeconds: 5,
          volume: 1.1,
          fadeInSeconds: 0.1,
          fadeOutSeconds: 0.2,
          loop: false,
        }),
        makePlanAudioClip({
          id: "dub_overlap",
          kind: "dubbing",
          label: "重叠对白",
          fileName: "dub2.wav",
          packageMediaRelativePath: "./音频素材/dub2.wav",
          startSeconds: 2,
          effectiveSeconds: 3,
          trimStartSeconds: 0,
          sourceDurationSeconds: 3,
        }),
        makePlanAudioClip({
          id: "dub_later",
          kind: "dubbing",
          label: "对白二",
          fileName: "dub3.wav",
          packageMediaRelativePath: "./音频素材/dub3.wav",
          startSeconds: 6,
          effectiveSeconds: 2,
        }),
        makePlanAudioClip({
          id: "bgm_main",
          kind: "bgm",
          label: "配乐",
          fileName: "bgm.mp3",
          packageMediaRelativePath: "./音频素材/bgm.mp3",
          startSeconds: 1,
          effectiveSeconds: 8,
          volume: 0.3,
          fadeInSeconds: 1,
          fadeOutSeconds: 1.5,
          loop: true,
        }),
        makePlanAudioClip({
          id: "sfx_muted",
          kind: "sfx",
          label: "静音音效",
          muted: true,
          startSeconds: 0,
          effectiveSeconds: 1,
        }),
      ],
    });

    const parsed = JSON.parse(raw) as {
      tracks: {
        children: Array<{
          OTIO_SCHEMA: string;
          name: string;
          kind: string;
          children: Array<{
            OTIO_SCHEMA: string;
            name: string;
            source_range: { start_time: { value: number }; duration: { value: number } };
            media_reference?: { OTIO_SCHEMA: string; target_url: string; available_range: { duration: { value: number } } };
            metadata?: Record<string, unknown>;
          }>;
        }>;
      };
    };

    // V1 + 2 dubbing sub-tracks + 1 bgm track（静音 sfx 不产出轨道）
    const audioTracks = parsed.tracks.children.filter((t) => t.kind === "Audio");
    expect(audioTracks).toHaveLength(3);
    expect(audioTracks[0]!.name).toBe("A1_dubbing");
    expect(audioTracks[1]!.name).toBe("A2_dubbing_2");
    expect(audioTracks[2]!.name).toBe("A3_bgm");

    // 校验所有 Gap.1 时长严格 > 0 且零 Transition
    for (const track of parsed.tracks.children) {
      for (const item of track.children) {
        expect(item.OTIO_SCHEMA).not.toBe("Transition.1");
        if (item.OTIO_SCHEMA === "Gap.1") {
          expect(item.source_range.duration.value).toBeGreaterThan(0);
        }
      }
    }

    // A1_dubbing: dub_1 (0..4s) -> Gap (4..6s = 48 frames) -> dub_later (6..8s)
    expect(audioTracks[0]!.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.2", "Gap.1", "Clip.2"]);
    expect(audioTracks[0]!.children[1]!.source_range.duration.value).toBe(48);
    const firstDub = audioTracks[0]!.children[0]!;
    expect(firstDub.source_range.start_time.value).toBe(12); // 0.5s * 24fps
    expect(firstDub.source_range.duration.value).toBe(96); // 4s * 24fps
    expect(firstDub.media_reference?.OTIO_SCHEMA).toBe("ExternalReference.1");
    expect(firstDub.media_reference?.target_url).toBe("./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/dub1.wav");
    expect(firstDub.metadata).toMatchObject({
      kind: "dubbing",
      label: "对白一",
      volume: 1.1,
      fadeInSeconds: 0.1,
      fadeOutSeconds: 0.2,
      loop: false,
    });

    // A2_dubbing_2: Leading Gap (0..2s = 48 frames) -> dub_overlap (2..5s)
    expect(audioTracks[1]!.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Gap.1", "Clip.2"]);
    expect(audioTracks[1]!.children[0]!.source_range.duration.value).toBe(48);

    // A3_bgm: Leading Gap (0..1s = 24 frames) -> bgm_main 按物理时长 6s 平铺为 2 段（6s + 2s），淡入挂首段、淡出挂尾段
    expect(audioTracks[2]!.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Gap.1", "Clip.2", "Clip.2"]);
    expect(audioTracks[2]!.children[1]!.source_range.duration.value).toBe(144);
    expect(audioTracks[2]!.children[1]!.media_reference?.available_range.duration.value).toBe(144);
    expect(audioTracks[2]!.children[1]!.metadata).toMatchObject({
      kind: "bgm",
      loop: true,
      volume: 0.3,
      fadeInSeconds: 1,
      fadeOutSeconds: 0,
    });
    expect(audioTracks[2]!.children[2]!.source_range.duration.value).toBe(48);
    expect(audioTracks[2]!.children[2]!.media_reference?.available_range.duration.value).toBe(144);
    expect(audioTracks[2]!.children[2]!.metadata).toMatchObject({
      kind: "bgm",
      loop: true,
      volume: 0.3,
      fadeInSeconds: 0,
      fadeOutSeconds: 1.5,
    });
  });

  it("renderFcp7Xml 输出 <audio><track><clipitem>、重叠拆分子轨、指向音频素材且零转场", () => {
    const xmlNoAudio = renderFcp7Xml({
      name: "no-audio",
      fps: 24,
      aspectRatio: "16:9",
      clips: [makePlanClip({ order: 1, usageId: "u1", effectiveSeconds: 4 })],
    });
    expect(xmlNoAudio).not.toContain("<audio>");

    const xml = renderFcp7Xml({
      name: "with-audio",
      fps: 24,
      aspectRatio: "16:9",
      clips: [makePlanClip({ order: 1, usageId: "u1", effectiveSeconds: 4 })],
      audioClips: [
        makePlanAudioClip({
          id: "bgm_1",
          kind: "bgm",
          label: "背景 & 乐",
          fileName: "bgm.wav",
          packageMediaRelativePath: "./音频素材/bgm.wav",
          startSeconds: 0,
          effectiveSeconds: 4,
          trimStartSeconds: 1,
          sourceDurationSeconds: 10,
        }),
        makePlanAudioClip({
          id: "sfx_1",
          kind: "sfx",
          label: "撞击A",
          fileName: "hit1.wav",
          packageMediaRelativePath: "./音频素材/hit1.wav",
          startSeconds: 1,
          effectiveSeconds: 2,
        }),
        makePlanAudioClip({
          id: "sfx_2",
          kind: "sfx",
          label: "撞击B",
          fileName: "hit2.wav",
          packageMediaRelativePath: "./音频素材/hit2.wav",
          startSeconds: 1.5,
          effectiveSeconds: 1,
        }),
      ],
    });

    expect(xml).toContain("<audio>");
    expect(xml).toContain("</audio>");
    expect(xml).not.toContain("<transitionitem>");
    expect(xml).toContain("<pathurl>./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/bgm.wav</pathurl>");
    expect(xml).toContain("<pathurl>./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/hit1.wav</pathurl>");
    expect(xml).toContain("<pathurl>./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/hit2.wav</pathurl>");
    expect(xml).toContain("背景 &amp; 乐_bgm_1");

    const audioBlock = xml.slice(xml.indexOf("      <audio>"), xml.lastIndexOf("      </audio>"));
    const trackBlocks = audioBlock.match(/<track>[\s\S]*?<\/track>/gu) ?? [];
    // 1 bgm track + 2 overlapping sfx sub-tracks = 3 tracks
    expect(trackBlocks).toHaveLength(3);
    for (const block of trackBlocks) {
      const starts = [...block.matchAll(/<start>(\d+)<\/start>/gu)].map((m) => Number(m[1]));
      const ends = [...block.matchAll(/<end>(\d+)<\/end>/gu)].map((m) => Number(m[1]));
      expect(starts.length).toBeGreaterThan(0);
      expect(starts.length).toBe(ends.length);
      for (let i = 1; i < starts.length; i += 1) {
        expect(starts[i]!).toBeGreaterThanOrEqual(ends[i - 1]!);
      }
    }
  });
});

/* ================= 3. Export Preflight Audio Warnings ================= */

describe("preflight: 缺失/不可读/未绑定/0 时长音轨产出非阻断告警，绝不阻断视频导出", () => {
  it("准确识别 5 类音轨状态并填充 audioWarnings / missingAudioTrackIds / audioSummary / activeAudioClipCount", async () => {
    const root = await makeFixture("preflight-audio");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });

    // 导入有效 WAV
    const impValid = await importProjectAudioAsset(root, {
      fileName: "narration.wav",
      contentBuffer: buildSyntheticWav(3.5),
    });
    expect(impValid.ok).toBe(true);
    if (!impValid.ok) return;

    // 手工写入一个损坏（魔数非法）的 .wav 文件到项目内
    const corruptRel = "assets/library/audio/corrupt_bad.wav";
    writeFileSync(path.join(root, corruptRel), Buffer.from("NOT_A_VALID_WAV", "utf8"));

    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
        audioTracksExtension: {
          tracks: [
            {
              id: "dub_ok",
              kind: "dubbing",
              relativePath: impValid.data.asset.relativePath,
              startSeconds: 0.5,
              label: "正常配音",
            },
            {
              id: "bgm_muted",
              kind: "bgm",
              relativePath: impValid.data.asset.relativePath,
              startSeconds: 0,
              muted: true,
              label: "静音配乐",
            },
            {
              id: "sfx_missing",
              kind: "sfx",
              relativePath: "assets/library/audio/does_not_exist.wav",
              startSeconds: 1,
              endSeconds: 2,
              label: "缺失音效",
            },
            {
              id: "sfx_corrupt",
              kind: "sfx",
              relativePath: corruptRel,
              startSeconds: 2,
              endSeconds: 3,
              label: "损坏音效",
            },
            {
              id: "dub_unbound",
              kind: "dubbing",
              startSeconds: 0,
              label: "未绑定配音",
            },
            {
              id: "bgm_zero",
              kind: "bgm",
              relativePath: impValid.data.asset.relativePath,
              startSeconds: 1,
              endSeconds: 1,
              label: "零时长配乐",
            },
          ],
        },
      }),
    );
    expect(written.ok).toBe(true);

    const report = await runExportPreflight(root, {
      routes: ["cross-platform", "ffmpeg-mp4"],
      skipFfmpegBinaryCheck: true,
    });
    // 音频问题绝不阻断视频导出
    expect(report.canProceed).toBe(true);
    expect(report.blockers).toHaveLength(0);
    expect(report.summary.activeAudioClipCount).toBe(1);
    expect(report.audioSummary).toEqual({
      total: 6,
      active: 1,
      muted: 1,
      missing: 1,
      unreadable: 1,
      byKind: { dubbing: 1, bgm: 0, sfx: 0 },
    });
    expect(report.missingAudioTrackIds).toEqual(["sfx_missing", "sfx_corrupt"]);

    const warnCodes = (report.audioWarnings ?? []).map((w) => w.code);
    expect(warnCodes).toEqual([
      "preflight-audio-missing",
      "preflight-audio-unreadable",
      "preflight-audio-unbound",
      "preflight-audio-zero-duration",
    ]);
    expect((report.audioWarnings ?? []).every((w) => w.level === "warning")).toBe(true);
  });
});

/* ================= 4. Export Orchestration (Routes 1 / 2 / 3) ================= */

describe("runExport: 路线 1 音频素材/ 暂存与清单文档、路线 2 混音直出、路线 3 传递与 ExportSummary.audioTracks", () => {
  it("全三路线协同：暂存 音频素材/、写入 OTIO/FCP7/清单/说明、驱动 FFmpeg 混音与剪映草稿、填充 audioTracks 汇总", async () => {
    const root = await makeFixture("all-routes");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 6, reviewStatus: "accepted" });

    const impDub = await importProjectAudioAsset(root, {
      fileName: "主角配音.wav",
      contentBuffer: buildSyntheticWav(3),
    });
    const impBgm = await importProjectAudioAsset(root, {
      fileName: "主题配乐.wav",
      contentBuffer: buildSyntheticWav(2),
    });
    expect(impDub.ok && impBgm.ok).toBe(true);
    if (!impDub.ok || !impBgm.ok) return;

    // 也在 legacy 子目录放一份同名文件验证跨目录重名防冲突
    const legacyDir = path.join(root, "assets", "audio");
    mkdirSync(legacyDir, { recursive: true });
    const collidingFileName = path.posix.basename(impBgm.data.asset.relativePath);
    const legacyCollidingRel = `assets/audio/${collidingFileName}`;
    await writeFile(path.join(root, legacyCollidingRel), buildSyntheticWav(1.5));

    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
        audioTracksExtension: {
          tracks: [
            {
              id: "dub_1",
              kind: "dubbing",
              relativePath: impDub.data.asset.relativePath,
              startSeconds: 0.5,
              volume: 1.0,
              label: "开场独白",
            },
            {
              id: "bgm_1",
              kind: "bgm",
              relativePath: impBgm.data.asset.relativePath,
              startSeconds: 0,
              endSeconds: 6,
              volume: 0.3,
              fadeInSeconds: 0.5,
              fadeOutSeconds: 1.0,
              loop: true,
              label: "背景音乐",
            },
            {
              id: "sfx_same_name",
              kind: "sfx",
              relativePath: legacyCollidingRel,
              startSeconds: 2,
              volume: 1.2,
              label: "同名冲突音效",
            },
            {
              id: "sfx_missing",
              kind: "sfx",
              relativePath: "assets/library/audio/missing_sfx.wav",
              startSeconds: 3,
              endSeconds: 4,
              label: "缺失音效",
            },
            {
              id: "bgm_muted",
              kind: "bgm",
              relativePath: impBgm.data.asset.relativePath,
              startSeconds: 0,
              muted: true,
              label: "备用静音配乐",
            },
          ],
        },
      }),
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const capturedFfmpegArgs: string[][] = [];
    const ffmpegStub = vi.fn(async (_exe: string, args: string[]) => {
      capturedFfmpegArgs.push(args);
      const outPath = args[args.length - 1]!;
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from("mixed-mp4-bytes"));
      return { ok: true, stderr: "", exitCode: 0 };
    });

    const fakeDraft = createFakeDraftGenerator();
    const res = await runExport({
      projectRoot: root,
      input: {
        sequenceFingerprint: written.view.sequenceFingerprint!,
        routes: ["cross-platform", "ffmpeg-mp4", "jianying-draft"],
        burnSubtitles: false,
      },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: fakeDraft.generator,
      ffmpegExecutor: ffmpegStub,
      skipFfmpegBinaryCheck: true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 1. ExportSummary.audioTracks 汇总准确
    expect(res.data.audioTracks).toEqual({
      total: 5,
      active: 3,
      muted: 1,
      skipped: 1,
      byKind: { dubbing: 1, bgm: 1, sfx: 1 },
      mixedIntoMp4: true,
      stagedDirRelPath: "音频素材",
      warnings: [
        expect.objectContaining({
          trackId: "sfx_missing",
          kind: "sfx",
          label: "缺失音效",
        }),
      ],
    });

    // 2. Route 1：音频素材/ 已暂存且同名文件自动消歧（共 3 份独立音频文件）
    const stagedAudioDir = path.join(res.data.exportDir, "音频素材");
    expect(existsSync(stagedAudioDir)).toBe(true);
    const stagedFiles = readdirSync(stagedAudioDir).sort();
    expect(stagedFiles).toHaveLength(3);
    expect(stagedFiles.some((f) => f.includes("_2.wav"))).toBe(true);

    // OTIO 与 FCP7 XML 均包含音频轨与 RFC 3986 编码后的 ./音频素材/ 引用
    const otioTxt = readFileSync(res.data.otioPath!, "utf8");
    const fcpTxt = readFileSync(res.data.fcp7XmlPath!, "utf8");
    expect(otioTxt).toContain('"kind": "Audio"');
    expect(otioTxt).toContain("./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/");
    expect(fcpTxt).toContain("<audio>");
    expect(fcpTxt).toContain("./%E9%9F%B3%E9%A2%91%E7%B4%A0%E6%9D%90/");

    // 00_素材包清单.md 与 01_粗剪顺序说明.md 记录音频轨与缺失告警
    const manifestTxt = readFileSync(res.data.manifestPath, "utf8");
    const instructionsTxt = readFileSync(res.data.instructionsPath, "utf8");
    expect(manifestTxt).toContain("## 多轨音频清单");
    expect(manifestTxt).toContain("开场独白");
    expect(manifestTxt).toContain("缺失音效");
    expect(instructionsTxt).toContain("多轨混音");
    expect(instructionsTxt).toContain("## 多轨音频清单");
    expect(instructionsTxt).toContain("缺失音效");

    // 3. Route 2：FFmpeg Stage 2 注入 filter_complex 混音、纯 ASCII 暂存、-c:v copy，且 .ffmpeg-parts 已清
    const stage2Cmd = capturedFfmpegArgs[capturedFfmpegArgs.length - 1]!.join(" ");
    expect(stage2Cmd).toContain("-filter_complex");
    expect(stage2Cmd).toContain("audio-001.wav");
    expect(stage2Cmd).toContain("-stream_loop -1 -i audio-002.wav");
    expect(stage2Cmd).toContain("-c:v copy");
    expect(existsSync(path.join(res.data.exportDir, ".ffmpeg-parts"))).toBe(false);

    // 4. Route 3：draftGenerator 收到 3 条活跃 audioClips，且 stagedMediaAbsolutePath 已重映射到最终交付目录
    expect(fakeDraft.requests).toHaveLength(1);
    const draftAudio = fakeDraft.requests[0]!.audioClips ?? [];
    expect(draftAudio).toHaveLength(3);
    expect(draftAudio.every((clip) => existsSync(clip.stagedMediaAbsolutePath!))).toBe(true);
    expect(draftAudio[0]!.stagedMediaAbsolutePath!.startsWith(res.data.exportDir)).toBe(true);
  });

  it("仅选路线 2（不选路线 1）时仍直接从项目音频库混音，且不创建 音频素材/ 目录", async () => {
    const root = await makeFixture("mp4-only");
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    const imp = await importProjectAudioAsset(root, {
      fileName: "score.wav",
      contentBuffer: buildSyntheticWav(4),
    });
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;

    const written = await writeSequenceTable(
      root,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [] }],
        audioTracksExtension: {
          tracks: [{ id: "bgm_only", kind: "bgm", relativePath: imp.data.asset.relativePath, startSeconds: 0, volume: 0.5 }],
        },
      }),
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const ffmpegStub = vi.fn(async (_exe: string, args: string[]) => {
      const outPath = args[args.length - 1]!;
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from("mp4-only-mixed"));
      return { ok: true, stderr: "", exitCode: 0 };
    });

    const res = await runExport({
      projectRoot: root,
      input: { sequenceFingerprint: written.view.sequenceFingerprint!, routes: ["ffmpeg-mp4"], burnSubtitles: false },
      signal: new AbortController().signal,
      onStageUpdate: vi.fn(),
      draftGenerator: createFakeDraftGenerator().generator,
      ffmpegExecutor: ffmpegStub,
      skipFfmpegBinaryCheck: true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.audioTracks).toMatchObject({
      total: 1,
      active: 1,
      mixedIntoMp4: true,
      stagedDirRelPath: null,
    });
    expect(existsSync(path.join(res.data.exportDir, "音频素材"))).toBe(false);
    expect(existsSync(path.join(res.data.exportDir, ".ffmpeg-parts"))).toBe(false);
  });
});

/* ================= 5. Jianying Draft Multi-Track Audio ================= */

describe("jianying-draft-runner: materials.audios + audio_fades + audio tracks + 循环平铺 + 越界/缺失告警", () => {
  it("写入活跃音频素材与音频轨，支持循环平铺、淡入淡出限幅、同轨重叠拆轨与越界/缺失告警，并保留视频/字幕轨与 jycrypto 自检", async () => {
    const root = await makeFixture("jy-audio");
    const draftsRoot = path.join(root, ".tmp-jy-drafts");
    mkdirSync(draftsRoot, { recursive: true });
    const indexPath = path.join(draftsRoot, "root_meta_info.json");
    writeFileSync(indexPath, JSON.stringify({ all_draft_store: [], draft_ids: 0 }), "utf8");
    const jyBinDir = path.join(root, ".tmp-jy-app");
    mkdirSync(jyBinDir, { recursive: true });
    const fakeExe = path.join(jyBinDir, "jycrypto.exe");
    writeFileSync(fakeExe, "stub");
    writeFileSync(path.join(jyBinDir, "videoeditor.dll"), "fake-dll");
    const fakeProfile = {
      jianying: "11.6.0",
      sha256: createHash("sha256").update("fake-dll").digest("hex"),
      appVersion: "11.6.0",
      newVersion: "189.0.0",
    };

    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 5, reviewStatus: "accepted" });
    const srcVideo = path.join(root, "outputs", "video", "镜头-001", "镜头-001_v001_c01.mp4");

    const audioSrcDir = path.join(root, "assets", "library", "audio");
    mkdirSync(audioSrcDir, { recursive: true });
    const bgmPath = path.join(audioSrcDir, "bgm_loop.wav");
    const dubPath = path.join(audioSrcDir, "dub_voice.wav");
    writeFileSync(bgmPath, buildSyntheticWav(2));
    writeFileSync(dubPath, buildSyntheticWav(3));

    const cryptoCalls: string[][] = [];
    const generator = createRealJianyingDraftGenerator({
      discoverJianyingDir: () => jyBinDir,
      resolveJianyingProfile: async () => ({ profile: fakeProfile, issues: [] }),
      resolveJycryptoPath: () => fakeExe,
      jianyingIsRunning: () => false,
      defaultJianyingIndexFilePath: () => indexPath,
      draftsRootFromIndex: async () => draftsRoot,
      runJycrypto: (_exe, _jyDir, args) => {
        cryptoCalls.push(args);
        if (args[0] === "self") return { ok: true, output: "match=1" };
        if (args[0] === "enc") {
          writeFileSync(args[2]!, readFileSync(args[1]!));
          return { ok: true, output: "roundtrip=1" };
        }
        return { ok: false, output: "err" };
      },
    });

    const outcome = await generator({
      projectRoot: root,
      draftName: "avw-audio-draft-test",
      aspectRatio: "16:9",
      skipped: [],
      subtitles: [
        { id: "sub1", anchorUsageId: "u1", speaker: "A", primaryText: "保留字幕", secondaryText: "", startSeconds: 0, endSeconds: 2 },
      ],
      segments: [
        {
          trimStartMicros: 0,
          sourceDurationMicros: 5_000_000,
          segment: {
            row: {
              cutOrder: 1,
              watchOrder: 1,
              shotKey: "镜头-001",
              storyboardNames: [],
              videoFile: "镜头-001_v001_c01.mp4",
              videoIdentity: null,
              availability: "accepted",
              durationSeconds: 5,
              startSeconds: 0,
              endSeconds: 5,
            },
            sourceAbsolutePath: srcVideo,
            durationMicros: 5_000_000,
            targetStartMicros: 0,
            videoSize: { width: 1920, height: 1080 },
          },
        },
      ],
      audioClips: [
        // 1. 循环 BGM：源 2s，覆盖 0..5s -> 自动平铺 3 段（2s + 2s + 1s），首段淡入、尾段淡出
        makePlanAudioClip({
          id: "bgm_1",
          kind: "bgm",
          label: "循环背景乐",
          fileName: "bgm_loop.wav",
          absolutePath: bgmPath,
          startSeconds: 0,
          effectiveSeconds: 5,
          sourceDurationSeconds: 2,
          volume: 0.35,
          fadeInSeconds: 1,
          fadeOutSeconds: 0.8,
          loop: true,
        }),
        // 2 & 3. 同轨重叠配音（共用同一源文件，验证去重复制 + 重叠拆轨）
        makePlanAudioClip({
          id: "dub_a",
          kind: "dubbing",
          label: "对白A",
          fileName: "dub_voice.wav",
          absolutePath: dubPath,
          startSeconds: 0.5,
          effectiveSeconds: 2,
          trimStartSeconds: 0.2,
          sourceDurationSeconds: 3,
          volume: 1.2,
        }),
        makePlanAudioClip({
          id: "dub_b",
          kind: "dubbing",
          label: "对白B",
          fileName: "dub_voice.wav",
          absolutePath: dubPath,
          startSeconds: 1.5,
          effectiveSeconds: 2,
          trimStartSeconds: 0,
          sourceDurationSeconds: 3,
          volume: 0.9,
        }),
        // 4. 超出视频 5s 范围的音效 -> 跳过并产生警告
        makePlanAudioClip({
          id: "sfx_oob",
          kind: "sfx",
          label: "越界音效",
          fileName: "dub_voice.wav",
          absolutePath: dubPath,
          startSeconds: 6,
          effectiveSeconds: 1,
        }),
        // 5. 源文件缺失 -> 跳过并产生警告，不阻塞草稿生成
        makePlanAudioClip({
          id: "sfx_missing",
          kind: "sfx",
          label: "缺失音效",
          fileName: "gone.wav",
          absolutePath: path.join(audioSrcDir, "gone.wav"),
          startSeconds: 1,
          effectiveSeconds: 1,
        }),
      ],
    });

    expect(outcome.generated).toBe(true);
    if (!outcome.generated) return;

    // 保留 jycrypto self 自检与 enc 加密流程
    expect(cryptoCalls[0]).toEqual(["self"]);
    expect(cryptoCalls.filter((c) => c[0] === "enc")).toHaveLength(2);

    // 告警清晰覆盖越界与缺失音频
    expect(outcome.warnings?.some((w) => w.includes("超出剪映视频总时长范围"))).toBe(true);
    expect(outcome.warnings?.some((w) => w.includes("缺失音效"))).toBe(true);

    // materials/audio/ 严格去重复制（仅 bgm_loop.wav 与 dub_voice.wav 两份）
    expect(readdirSync(path.join(outcome.draftDir, "materials", "audio")).sort()).toEqual([
      "bgm_loop.wav",
      "dub_voice.wav",
    ]);

    const plainContent = JSON.parse(
      readFileSync(path.join(outcome.draftDir, ".cranefilm", "draft_content.plain.json"), "utf8"),
    ) as {
      tracks: Array<{
        type: string;
        segments: Array<{
          material_id: string;
          volume?: number;
          target_timerange: { start: number; duration: number };
          source_timerange?: { start: number; duration: number };
          extra_material_refs?: string[];
        }>;
      }>;
      materials: {
        videos: unknown[];
        texts: unknown[];
        audios: Array<{ id: string; type: string; path: string; name: string; duration: number }>;
        audio_fades?: Array<{ id: string; fade_in_duration: number; fade_out_duration: number }>;
      };
    };

    // 原有视频轨与字幕轨完整保留
    expect(plainContent.tracks.some((t) => t.type === "mixed")).toBe(true);
    expect(plainContent.tracks.some((t) => t.type === "text")).toBe(true);
    expect(plainContent.materials.texts).toHaveLength(1);

    // 3 条活跃音频素材（bgm_1 + dub_a + dub_b）
    expect(plainContent.materials.audios).toHaveLength(3);
    expect(plainContent.materials.audios.every((a) => a.path.includes("/materials/audio/"))).toBe(true);

    // 音频轨数：dubbing 拆 2 轨（dub_a 与 dub_b 重叠）+ bgm 1 轨 = 3 条 audio 轨道
    const audioTracks = plainContent.tracks.filter((t) => t.type === "audio");
    expect(audioTracks).toHaveLength(3);

    // BGM 循环平铺 3 段：0..2s, 2..4s, 4..5s
    const bgmTrack = audioTracks.find((t) => t.segments.length === 3);
    expect(bgmTrack).toBeDefined();
    expect(bgmTrack!.segments.map((s) => s.target_timerange)).toEqual([
      { start: 0, duration: 2_000_000 },
      { start: 2_000_000, duration: 2_000_000 },
      { start: 4_000_000, duration: 1_000_000 },
    ]);
    expect(bgmTrack!.segments.every((s) => s.volume === 0.35)).toBe(true);

    // BGM 淡入在首段（1s），淡出在尾段（0.8s）
    const fades = plainContent.materials.audio_fades ?? [];
    expect(fades.some((f) => f.fade_in_duration === 1_000_000 && f.fade_out_duration === 0)).toBe(true);
    expect(fades.some((f) => f.fade_in_duration === 0 && f.fade_out_duration === 800_000)).toBe(true);

    // draft_meta_info.plain.json 包含 type: 1 音频素材组
    const plainMeta = JSON.parse(
      readFileSync(path.join(outcome.draftDir, ".cranefilm", "draft_meta_info.plain.json"), "utf8"),
    ) as { draft_materials: Array<{ type: number; value: unknown[] }> };
    const audioMetaGroup = plainMeta.draft_materials.find((g) => g.type === 1);
    expect(audioMetaGroup?.value).toHaveLength(3);
  });
});
