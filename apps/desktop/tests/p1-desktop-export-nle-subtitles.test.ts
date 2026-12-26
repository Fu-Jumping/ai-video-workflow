// Wave C2b (DG-2) P1 regression suite: U-072, U-073, U-074.
// Pure local unit/integration checks; zero network calls; zero paid calls; public-release audit clean.
import { describe, expect, it } from "vitest";

import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import {
  computeContiguousVideoFrameRanges,
  encodeNleMediaUrl,
  expandLoopingAudioSegments,
  normalizeNleFrameRate,
} from "../src/service/export/nle-format.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import {
  buildExportSubtitleCues,
  renderAss,
  renderSrt,
  wrapMultilineSubtitle,
  wrapSubtitleLine,
} from "../src/service/export/subtitles.js";
import type { ExportPlanAudioClip, ExportPlanClip, ExportSubtitleCue } from "../src/service/export/types.js";

function makeClip(overrides: Partial<ExportPlanClip> & { usageId: string }): ExportPlanClip {
  const startSeconds = overrides.startSeconds ?? 0;
  const effectiveSeconds = overrides.effectiveSeconds ?? 2;
  return {
    order: overrides.order ?? 1,
    usageId: overrides.usageId,
    shotId: overrides.shotId ?? `shot-${overrides.usageId}`,
    shotKey: overrides.shotKey ?? `场-001/镜头组-001/${overrides.usageId}`,
    storyboardNames: overrides.storyboardNames ?? ["分镜-01"],
    clipType: overrides.clipType ?? "video",
    fitMode: overrides.fitMode ?? "contain",
    segmentDirName: overrides.segmentDirName ?? `01_${overrides.usageId}`,
    timelineClipName: overrides.timelineClipName ?? `#01_${overrides.usageId}`,
    sourceDurationSeconds: overrides.sourceDurationSeconds === undefined ? effectiveSeconds : overrides.sourceDurationSeconds,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    trimEndSeconds: overrides.trimEndSeconds === undefined ? effectiveSeconds : overrides.trimEndSeconds,
    effectiveSeconds,
    startSeconds,
    endSeconds: overrides.endSeconds ?? startSeconds + effectiveSeconds,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath:
      overrides.packageMediaRelativePath === undefined
        ? `./01_${overrides.usageId}/clip.mp4`
        : overrides.packageMediaRelativePath,
    fileName: overrides.fileName === undefined ? "clip.mp4" : overrides.fileName,
    audioEnabled: overrides.audioEnabled ?? true,
    audioVolume: overrides.audioVolume ?? 1,
    hasAudioStream: overrides.hasAudioStream ?? false,
    missing: overrides.missing ?? false,
    ...(overrides.missingReason !== undefined ? { missingReason: overrides.missingReason } : {}),
  };
}

function makeAudioClip(overrides: Partial<ExportPlanAudioClip> & { id: string }): ExportPlanAudioClip {
  const startSeconds = overrides.startSeconds ?? 0;
  const effectiveSeconds = overrides.effectiveSeconds ?? 4;
  return {
    id: overrides.id,
    kind: overrides.kind ?? "bgm",
    label: overrides.label ?? "配乐",
    relativePath: overrides.relativePath ?? "assets/library/audio/track.wav",
    absolutePath: overrides.absolutePath ?? "/srv/project/assets/library/audio/track.wav",
    extension: overrides.extension ?? ".wav",
    fileName: overrides.fileName ?? "track.wav",
    startSeconds,
    endSeconds: overrides.endSeconds ?? startSeconds + effectiveSeconds,
    effectiveSeconds,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    sourceDurationSeconds: overrides.sourceDurationSeconds === undefined ? 10 : overrides.sourceDurationSeconds,
    volume: overrides.volume ?? 1,
    muted: overrides.muted ?? false,
    fadeInSeconds: overrides.fadeInSeconds ?? 0,
    fadeOutSeconds: overrides.fadeOutSeconds ?? 0,
    loop: overrides.loop ?? false,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? "./音频素材/track.wav",
  };
}

describe("Wave C2b (DG-2): U-072 Bilingual ASS Layer, WrapStyle, Seam Snap & NaN Safety", () => {
  it("renders overlapping bilingual cues as atomic Layer-0 Dialogue blocks with WrapStyle: 0 and preserves PrimaryLang/SecondaryLang styles", () => {
    const cues: ExportSubtitleCue[] = [
      {
        id: "c1",
        anchorUsageId: "u1",
        speaker: "甲",
        primaryText: "第一句主语台词",
        secondaryText: "First secondary line",
        startSeconds: 0,
        endSeconds: 3,
      },
      {
        id: "c2",
        anchorUsageId: "u1",
        speaker: "乙",
        primaryText: "重叠的第二句主语",
        secondaryText: "Overlapping secondary line",
        startSeconds: 1.5,
        endSeconds: 4.5,
      },
      {
        id: "c3",
        anchorUsageId: "u1",
        speaker: "丙",
        primaryText: "仅主语台词",
        secondaryText: "",
        startSeconds: 5,
        endSeconds: 7,
      },
      {
        id: "c4",
        anchorUsageId: "u1",
        speaker: "丁",
        primaryText: "",
        secondaryText: "Secondary only subtitle",
        startSeconds: 7,
        endSeconds: 9,
      },
    ];

    const ass = renderAss(cues, "9:16");
    expect(ass).toContain("WrapStyle: 0");
    expect(ass).not.toContain("WrapStyle: 2");
    expect(ass).toMatch(/Style: PrimaryLang,Noto Sans CJK SC,[^\n]*,290,1\n/u);
    expect(ass).toMatch(/Style: SecondaryLang,Noto Sans CJK SC,[^\n]*,220,1\n/u);
    expect(ass).not.toContain("Dialogue: 1,");

    const dialogues = ass.split("\n").filter((line) => line.startsWith("Dialogue: 0,"));
    expect(dialogues).toHaveLength(4);
    expect(dialogues[0]).toContain("第一句主语台词\\N{\\rSecondaryLang}First secondary line");
    expect(dialogues[1]).toContain("重叠的第二句主语\\N{\\rSecondaryLang}Overlapping secondary line");
    // Primary-only cue carries zero ASS override braces (preserving D11a-06)
    expect(dialogues[2]).not.toContain("{");
    expect(dialogues[2]).not.toContain("}");
    expect(dialogues[3]).toContain(",SecondaryLang,丁,0,0,0,,Secondary only subtitle");
  });

  it("splits oversized continuous tokens while preserving normal English word boundaries and strips control chars", () => {
    const normalWrapped = wrapSubtitleLine("This extraordinary cinematic sequence", 20);
    expect(normalWrapped).toEqual(["This extraordinary", "cinematic sequence"]);

    const giantToken = "a".repeat(65);
    const splitLines = wrapSubtitleLine(giantToken, 20);
    expect(splitLines.length).toBe(4);
    expect(splitLines.every((line) => line.length <= 20)).toBe(true);
    expect(splitLines.join("")).toBe(giantToken);

    const sanitized = wrapMultilineSubtitle("第一\u0007行\t第二\u001b段\u007f", 40);
    expect(sanitized).toEqual(["第一行 第二段"]);
  });

  it("snaps tiny seam overlaps <= 0.02s while preserving intentional multi-speaker overlaps", () => {
    const clip = makeClip({ usageId: "u1", startSeconds: 0, endSeconds: 10, effectiveSeconds: 10 });
    const cues = buildExportSubtitleCues(
      [clip],
      [
        {
          id: "s1",
          anchorUsageId: "u1",
          speaker: "A",
          primaryText: "第一句",
          secondaryText: "",
          offsetStart: 0,
          offsetEnd: 2.01,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0,
          resolvedAbsEnd: 2.01,
        },
        {
          id: "s2",
          anchorUsageId: "u1",
          speaker: "B",
          primaryText: "紧接第二句",
          secondaryText: "",
          offsetStart: 2.0,
          offsetEnd: 5.0,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 2.0,
          resolvedAbsEnd: 5.0,
        },
        {
          id: "s3",
          anchorUsageId: "u1",
          speaker: "C",
          primaryText: "故意重叠第三句",
          secondaryText: "",
          offsetStart: 4.0,
          offsetEnd: 6.5,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 4.0,
          resolvedAbsEnd: 6.5,
        },
      ],
    );
    expect(cues).toHaveLength(3);
    // 0.01s rounding seam snapped cleanly
    expect(cues[0]!.endSeconds).toBe(2.0);
    expect(cues[1]!.startSeconds).toBe(2.0);
    // 1.0s intentional overlap preserved
    expect(cues[1]!.endSeconds).toBe(5.0);
    expect(cues[2]!.startSeconds).toBe(4.0);
  });

  it("formats NaN, Infinity, and negative timestamps safely in both SRT and ASS", () => {
    const badCues: ExportSubtitleCue[] = [
      {
        id: "nan-cue",
        anchorUsageId: "u1",
        speaker: "旁白",
        primaryText: "边界时间测试",
        secondaryText: "Boundary check",
        startSeconds: Number.NaN,
        endSeconds: Number.POSITIVE_INFINITY,
      },
      {
        id: "neg-cue",
        anchorUsageId: "u1",
        speaker: "旁白",
        primaryText: "负值测试",
        secondaryText: "",
        startSeconds: -5,
        endSeconds: -1,
      },
    ];
    const srt = renderSrt(badCues, "16:9");
    const ass = renderAss(badCues, "16:9");
    expect(srt).not.toContain("NaN");
    expect(srt).toContain("00:00:00,000 --> 00:00:00,000");
    expect(ass).not.toContain("NaN");
    expect(ass).toContain("Dialogue: 0,0:00:00.00,0:00:00.00,");
  });
});

describe("Wave C2b (DG-2): U-073 NLE Cumulative Frame Math, NTSC Rate & RFC 3986 URL Encoding", () => {
  it("eliminates cumulative A/V frame drift across 50 fractional-second clips at 23.976 fps in FCP7 XML and OTIO", () => {
    const clipCount = 50;
    const stepSec = 1.333;
    const totalSec = clipCount * stepSec;
    const exact23976 = 24000 / 1001;
    const expectedTotalFrames = Math.round(totalSec * exact23976);

    const clips: ExportPlanClip[] = [];
    for (let i = 0; i < clipCount; i += 1) {
      clips.push(
        makeClip({
          order: i + 1,
          usageId: `u${i + 1}`,
          startSeconds: Number((i * stepSec).toFixed(6)),
          endSeconds: Number(((i + 1) * stepSec).toFixed(6)),
          effectiveSeconds: stepSec,
          sourceDurationSeconds: stepSec,
        }),
      );
    }
    const tailAudio = makeAudioClip({
      id: "sfx_tail",
      kind: "sfx",
      label: "落点音效",
      startSeconds: totalSec,
      effectiveSeconds: 1.0,
      sourceDurationSeconds: 1.0,
    });

    // FCP7 XML check
    const xml = renderFcp7Xml({
      name: "drift-check",
      fps: 23.976,
      aspectRatio: "16:9",
      clips,
      audioClips: [tailAudio],
    });
    expect(xml).toContain("<timebase>24</timebase><ntsc>TRUE</ntsc>");
    const videoSection = xml.slice(xml.indexOf("      <video>"), xml.indexOf("      </video>"));
    const vStarts = [...videoSection.matchAll(/<start>(\d+)<\/start>/gu)].map((m) => Number(m[1]));
    const vEnds = [...videoSection.matchAll(/<end>(\d+)<\/end>/gu)].map((m) => Number(m[1]));
    expect(vStarts).toHaveLength(clipCount);
    for (let i = 1; i < clipCount; i += 1) {
      expect(vStarts[i]).toBe(vEnds[i - 1]);
    }
    const finalVideoEnd = vEnds[clipCount - 1]!;
    expect(Math.abs(finalVideoEnd - expectedTotalFrames)).toBeLessThanOrEqual(1);

    const audioSection = xml.slice(xml.indexOf("      <audio>"), xml.lastIndexOf("      </audio>"));
    const audioStart = Number(audioSection.match(/<start>(\d+)<\/start>/u)![1]);
    expect(Math.abs(finalVideoEnd - audioStart)).toBeLessThanOrEqual(1);

    // OTIO check
    const otio = JSON.parse(
      renderOtioTimeline({
        name: "drift-check",
        fps: 23.976,
        aspectRatio: "16:9",
        clips,
        subtitles: [],
        audioClips: [tailAudio],
      }),
    ) as {
      metadata: { avw_fps: number };
      tracks: {
        children: Array<{
          kind: string;
          children: Array<{ OTIO_SCHEMA: string; source_range: { duration: { value: number; rate: number } } }>;
        }>;
      };
    };
    expect(otio.metadata.avw_fps).toBeCloseTo(exact23976, 6);
    const otioVideoFrames = otio.tracks.children[0]!.children.reduce(
      (sum, child) => sum + child.source_range.duration.value,
      0,
    );
    expect(otioVideoFrames).toBe(finalVideoEnd);
    const otioAudioGap = otio.tracks.children[1]!.children[0]!;
    expect(otioAudioGap.OTIO_SCHEMA).toBe("Gap.1");
    expect(otioAudioGap.source_range.duration.value).toBe(audioStart);
  });

  it("aligns non-NTSC fractional fps consistently across FCP7 XML and OTIO", () => {
    const rate = normalizeNleFrameRate(24.6);
    expect(rate).toEqual({ timebase: 25, ntsc: "FALSE", exactFps: 25 });
    const ranges = computeContiguousVideoFrameRanges(
      [makeClip({ usageId: "u1", effectiveSeconds: 2, startSeconds: 0, endSeconds: 2 })],
      rate.exactFps,
    );
    expect(ranges[0]!.durFrames).toBe(50);

    const xml = renderFcp7Xml({
      name: "frac-fps",
      fps: 24.6,
      aspectRatio: "16:9",
      clips: [makeClip({ usageId: "u1", effectiveSeconds: 2, startSeconds: 0, endSeconds: 2 })],
    });
    expect(xml).toContain("<timebase>25</timebase><ntsc>FALSE</ntsc>");

    const otio = JSON.parse(
      renderOtioTimeline({
        name: "frac-fps",
        fps: 24.6,
        aspectRatio: "16:9",
        clips: [makeClip({ usageId: "u1", effectiveSeconds: 2, startSeconds: 0, endSeconds: 2 })],
        subtitles: [],
      }),
    ) as { metadata: { avw_fps: number } };
    expect(otio.metadata.avw_fps).toBe(25);
  });

  it("percent-encodes RFC 3986 special chars and UTF-8 CJK paths in FCP7 <pathurl> and OTIO target_url", () => {
    expect(encodeNleMediaUrl("./01_镜#1/file 100%?.mp4")).toBe(
      "./01_%E9%95%9C%231/file%20100%25%3F.mp4",
    );
    expect(encodeNleMediaUrl("D:\\studio\\clip #2 (final)!.mp4")).toBe(
      "file://localhost/D:/studio/clip%20%232%20%28final%29%21.mp4",
    );
    expect(encodeNleMediaUrl("/srv/media/shot #1?v=2.mp4")).toBe(
      "file://localhost/srv/media/shot%20%231%3Fv%3D2.mp4",
    );

    const specialClip = makeClip({
      usageId: "sp1",
      packageMediaRelativePath: "./01_镜#1/file 100%?.mp4",
      fileName: "file 100%?.mp4",
    });
    const xml = renderFcp7Xml({ name: "url-test", fps: 24, aspectRatio: "16:9", clips: [specialClip] });
    expect(xml).toContain("<pathurl>./01_%E9%95%9C%231/file%20100%25%3F.mp4</pathurl>");
    expect(xml).not.toContain("<pathurl>./01_镜#1/");

    const otio = JSON.parse(
      renderOtioTimeline({
        name: "url-test",
        fps: 24,
        aspectRatio: "16:9",
        clips: [specialClip],
        subtitles: [],
      }),
    ) as { tracks: { children: Array<{ children: Array<{ media_reference: { target_url: string } }> }> } };
    expect(otio.tracks.children[0]!.children[0]!.media_reference.target_url).toBe(
      "./01_%E9%95%9C%231/file%20100%25%3F.mp4",
    );
  });
});

describe("Wave C2b (DG-2): U-074 Linked Video Audio, Loop BGM Tiling, Audio Levels & Missing-Media Slug", () => {
  it("emits linked FCP7 video audio track + bidirectional <link> + audiolevels ONLY when hasAudioStream === true", () => {
    const voicedClip = makeClip({
      usageId: "voiced1",
      effectiveSeconds: 4,
      audioEnabled: true,
      hasAudioStream: true,
      audioVolume: 0.5,
    });
    const xmlVoiced = renderFcp7Xml({
      name: "voiced-seq",
      fps: 24,
      aspectRatio: "16:9",
      clips: [voicedClip],
    });
    expect(xmlVoiced).toContain("<audio>");
    expect(xmlVoiced).toContain('<clipitem id="video-audio-voiced1">');
    expect(xmlVoiced).toContain('<file id="file-voiced1"/>');
    expect(xmlVoiced).toContain("<linkclipref>clip-voiced1</linkclipref>");
    expect(xmlVoiced).toContain("<linkclipref>video-audio-voiced1</linkclipref>");
    expect(xmlVoiced).toContain("<effectid>audiolevels</effectid>");
    expect(xmlVoiced).toContain("<value>0.5</value>");

    const silentClip = makeClip({
      usageId: "silent1",
      effectiveSeconds: 4,
      audioEnabled: true,
      hasAudioStream: false,
    });
    const xmlSilent = renderFcp7Xml({
      name: "silent-seq",
      fps: 24,
      aspectRatio: "16:9",
      clips: [silentClip],
    });
    expect(xmlSilent).not.toContain("<audio>");
  });

  it("tiles 10s looping BGM over 25s into 3 physical segments (10s + 10s + 5s) with fade-in on tile 1 and fade-out on tile 3", () => {
    const loopBgm = makeAudioClip({
      id: "bgm_loop",
      kind: "bgm",
      label: "循环背景乐",
      fileName: "loop.wav",
      packageMediaRelativePath: "./音频素材/loop.wav",
      startSeconds: 0,
      effectiveSeconds: 25,
      trimStartSeconds: 0,
      sourceDurationSeconds: 10,
      volume: 0.4,
      fadeInSeconds: 2,
      fadeOutSeconds: 3,
      loop: true,
    });

    const segments = expandLoopingAudioSegments(loopBgm);
    expect(segments.map((s) => s.effectiveSeconds)).toEqual([10, 10, 5]);
    expect(segments.map((s) => s.fadeInSeconds)).toEqual([2, 0, 0]);
    expect(segments.map((s) => s.fadeOutSeconds)).toEqual([0, 0, 3]);

    // FCP7 XML verification
    const xml = renderFcp7Xml({
      name: "loop-bgm",
      fps: 24,
      aspectRatio: "16:9",
      clips: [makeClip({ usageId: "v1", effectiveSeconds: 25, sourceDurationSeconds: 25 })],
      audioClips: [loopBgm],
    });
    expect(xml).toContain('<clipitem id="audio-clip-bgm_loop-tile-1">');
    expect(xml).toContain('<clipitem id="audio-clip-bgm_loop-tile-2">');
    expect(xml).toContain('<clipitem id="audio-clip-bgm_loop-tile-3">');
    // File definition appears once, followed by lightweight references
    expect(xml.match(/<file id="audio-file-bgm_loop">/gu)).toHaveLength(1);
    expect(xml.match(/<file id="audio-file-bgm_loop"\/>/gu)).toHaveLength(2);
    // Physical file duration is strictly 240 frames (10s * 24fps), never inflated to 600
    const fileBlock = xml.slice(xml.indexOf('<file id="audio-file-bgm_loop">'), xml.indexOf("</file>", xml.indexOf('<file id="audio-file-bgm_loop">')));
    expect(fileBlock).toContain("<duration>240</duration>");
    // Audio levels + fade keyframes present
    expect(xml).toContain("<effectid>audiolevels</effectid>");
    expect(xml).toContain("<keyframe><when>0</when><value>0</value></keyframe>");
    expect(xml).toContain("<keyframe><when>48</when><value>0.4</value></keyframe>");

    // OTIO verification
    const otio = JSON.parse(
      renderOtioTimeline({
        name: "loop-bgm",
        fps: 24,
        aspectRatio: "16:9",
        clips: [makeClip({ usageId: "v1", effectiveSeconds: 25, sourceDurationSeconds: 25 })],
        subtitles: [],
        audioClips: [loopBgm],
      }),
    ) as {
      tracks: {
        children: Array<{
          kind: string;
          children: Array<{
            OTIO_SCHEMA: string;
            source_range: { duration: { value: number } };
            media_reference: { available_range: { duration: { value: number } } };
            metadata: { fadeInSeconds: number; fadeOutSeconds: number };
          }>;
        }>;
      };
    };
    const bgmTrack = otio.tracks.children.find((t) => t.kind === "Audio")!;
    expect(bgmTrack.children).toHaveLength(3);
    expect(bgmTrack.children.map((c) => c.source_range.duration.value)).toEqual([240, 240, 120]);
    for (const tile of bgmTrack.children) {
      expect(tile.media_reference.available_range.duration.value).toBe(240);
    }
    expect(bgmTrack.children.map((c) => c.metadata.fadeInSeconds)).toEqual([2, 0, 0]);
    expect(bgmTrack.children.map((c) => c.metadata.fadeOutSeconds)).toEqual([0, 0, 3]);
  });

  it("emits FCP7 <generatoritem> Slug with zero empty <pathurl> and OTIO MissingReference.1 for missing-media clips", () => {
    const missingClip = makeClip({
      usageId: "miss1",
      effectiveSeconds: 3,
      packageMediaRelativePath: null,
      fileName: null,
      missing: true,
      missingReason: "待补拍",
    });

    const xml = renderFcp7Xml({
      name: "missing-slug",
      fps: 24,
      aspectRatio: "16:9",
      clips: [missingClip],
    });
    expect(xml).toContain('<generatoritem id="slug-miss1">');
    expect(xml).toContain("<effectid>Slug</effectid>");
    expect(xml).not.toContain("<pathurl></pathurl>");
    expect(xml).toContain("<start>0</start>");
    expect(xml).toContain("<end>72</end>");

    const otio = JSON.parse(
      renderOtioTimeline({
        name: "missing-slug",
        fps: 24,
        aspectRatio: "16:9",
        clips: [missingClip],
        subtitles: [],
      }),
    ) as { tracks: { children: Array<{ children: Array<{ media_reference: { OTIO_SCHEMA: string } }> }> } };
    expect(otio.tracks.children[0]!.children[0]!.media_reference.OTIO_SCHEMA).toBe("MissingReference.1");
  });
});
