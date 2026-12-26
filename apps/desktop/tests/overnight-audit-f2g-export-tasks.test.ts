// Overnight audit F2g_svc_export_tasks offline regression tests covering all 32 assigned bug fixes.
// Strictly offline: zero real network calls, zero generation credits, synthetic buffers and loopback mocks only.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
} from "cranefilm/lib/media-records";

import {
  hasValidAudioMagic,
  probeAudioBuffer,
  probeAudioFile,
} from "../src/service/export/audio-probe.js";
import { buildAudioMixFilterComplex } from "../src/service/export/ffmpeg-runner.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import { renderAss, sanitizeAssSpeaker } from "../src/service/export/subtitles.js";
import type { ExportPlanAudioClip } from "../src/service/export/types.js";
import {
  importProjectAudioAsset,
  listProjectAudioAssets,
} from "../src/service/project/audio-library.js";
import {
  MAX_AUDIO_SECONDS,
  audioTrackExtensionItemSchema,
  buildSequenceTableView,
  readSequenceTable,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import { buildStaticPreview } from "../src/service/project/static-preview.js";
import { handleDeliveryRoutes } from "../src/service/routes/delivery-routes.js";
import {
  continueContinuationBatchGate,
  dedupeSignatureOf,
  previewAiGenerationGate,
  submitAiGenerationGate,
  type AiGateHost,
} from "../src/service/tasks/ai-generation-gate.js";
import {
  prepareSnapshot,
  simulatedUnitCost,
  type BatchItem,
  type BatchSnapshot,
  type BatchTaskBinding,
} from "../src/service/tasks/batch-authorization.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import {
  getContinuationBatch,
  upsertContinuationBatch,
  type ContinuationBatchRecord,
} from "../src/service/tasks/continuations.js";
import { runExport, type ExportDraftRequest } from "../src/service/tasks/export.js";
import { taskLedgerRow } from "../src/service/tasks/generation-facts.js";
import { isSafeTargetOutputDir, type GenerationPlatform } from "../src/service/tasks/generation.js";
import { GenerationPlatformHttpError } from "../src/service/tasks/platform-types.js";
import { createRealJianyingDraftGenerator } from "../src/service/tasks/jianying-draft-runner.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockPngBuffer, createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import type { TaskView } from "../src/service/tasks/types.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const fixtures: E8Fixture[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as ReturnType<typeof vi.fn>;
});

afterEach(async () => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`f2g-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

function buildSyntheticWav(durationSeconds: number, sampleRate = 48000, channels = 2): Buffer {
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = Math.round(byteRate * durationSeconds);
  const payloadLen = dataSize;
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

function buildAdtsAacFrame(sampleRateIdx = 3, channels = 2): Buffer {
  // 7-byte raw ADTS frame (protectionAbsent=1, frameLength=7, numRawBlocks=0 -> 1024 samples)
  const frame = Buffer.alloc(7);
  frame[0] = 0xff;
  frame[1] = 0xf1;
  frame[2] = ((1) << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channels >> 2) & 0x01);
  frame[3] = ((channels & 0x03) << 6) | ((7 >> 11) & 0x03);
  frame[4] = (7 >> 3) & 0xff;
  frame[5] = ((7 & 0x07) << 5) | 0x1f;
  frame[6] = 0xfc;
  return frame;
}

function isoBox(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "latin1");
  body.copy(out, 8);
  return out;
}

function makePlanAudioClip(overrides: Partial<ExportPlanAudioClip>): ExportPlanAudioClip {
  return {
    id: overrides.id ?? "aud-1",
    kind: overrides.kind ?? "bgm",
    label: overrides.label ?? "bgm",
    relativePath: overrides.relativePath ?? "assets/library/audio/test.wav",
    absolutePath: overrides.absolutePath ?? path.join(os.tmpdir(), "test.wav"),
    extension: overrides.extension ?? ".wav",
    fileName: overrides.fileName ?? "test.wav",
    startSeconds: overrides.startSeconds ?? 0,
    endSeconds: overrides.endSeconds ?? 5,
    effectiveSeconds: overrides.effectiveSeconds ?? 5,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    sourceDurationSeconds: overrides.sourceDurationSeconds === undefined ? 10 : overrides.sourceDurationSeconds,
    volume: overrides.volume ?? 1,
    muted: overrides.muted ?? false,
    fadeInSeconds: overrides.fadeInSeconds ?? 0,
    fadeOutSeconds: overrides.fadeOutSeconds ?? 0,
    loop: overrides.loop ?? false,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? null,
  };
}

function makeFakeRes(): {
  res: ServerResponse;
  getStatus: () => number;
  getBody: () => string;
} {
  let status = 200;
  let body = "";
  const headers = new Map<string, string>();
  const fake = {
    writableEnded: false,
    destroyed: false,
    get statusCode() {
      return status;
    },
    set statusCode(val: number) {
      status = val;
    },
    setHeader(name: string, val: string) {
      headers.set(name.toLowerCase(), String(val));
      return fake;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString();
      fake.writableEnded = true;
      return fake;
    },
  };
  return {
    res: fake as unknown as ServerResponse,
    getStatus: () => status,
    getBody: () => body,
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("F2g export, audio, sequence & preview regressions (D11a)", () => {
  it("D11a-01: probeAudioFile terminates on >4 MiB M4A with size64=0 or size64=8 extended box", async () => {
    const dir = await makeTempDir("f2g-d11a-01-");
    const ftyp = isoBox("ftyp", Buffer.from("M4A \x00\x00\x00\x00M4A isom", "latin1"));
    for (const badSize of [0n, 8n]) {
      const extHeader = Buffer.alloc(16);
      extHeader.writeUInt32BE(1, 0);
      extHeader.write("mdat", 4, 4, "latin1");
      extHeader.writeBigUInt64BE(badSize, 8);
      const pad = Buffer.alloc(4 * 1024 * 1024 + 64);
      const filePath = path.join(dir, `bad-${badSize.toString()}.m4a`);
      await writeFile(filePath, Buffer.concat([ftyp, extHeader, pad]));
      const result = await probeAudioFile(filePath, { allowFfmpegFallback: false });
      expect(result.valid).toBe(true);
      expect(result.durationSeconds).toBeNull();
      expect(result.probeSource).toBe("none");
    }
  });

  it("D11a-02 & D11a-13: delivery audio routes keep FFmpeg fallback enabled when externalFfmpegPath is null and skip body parsing on readonly/not-open", async () => {
    const root = await makeProjectFixture("d11a-02-13");
    const payload = JSON.stringify({ fileName: "a.wav", contentBase64: buildSyntheticWav(1).toString("base64") });
    const req = new Readable({
      read() {
        this.push(Buffer.from(payload));
        this.push(null);
      },
    }) as unknown as IncomingMessage;
    req.method = "POST";
    req.headers = { "content-type": "application/json" };
    const parseSpy = vi.spyOn(JSON, "parse");

    const { res, getBody } = makeFakeRes();
    const handled = await handleDeliveryRoutes({
      req,
      res,
      url: new URL("http://127.0.0.1/api/sequence/audio/import"),
      pathname: "/api/sequence/audio/import",
      method: "POST",
      logsDirectory: null,
      servicePort: null,
      session: {
        dataSource: { snapshot: { projectRoot: root } },
        writeMode: "readonly",
        settings: { externalFfmpegPath: () => null },
      } as never,
    });
    expect(handled).toBe(true);
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
    expect(JSON.parse(getBody()).error?.code).toBe("write-mode-readonly");

    // No project open
    const reqNotOpen = new Readable({
      read() {
        this.push(null);
      },
    }) as unknown as IncomingMessage;
    reqNotOpen.method = "POST";
    const notOpenRes = makeFakeRes();
    await handleDeliveryRoutes({
      req: reqNotOpen,
      res: notOpenRes.res,
      url: new URL("http://127.0.0.1/api/sequence/audio/import"),
      pathname: "/api/sequence/audio/import",
      method: "POST",
      logsDirectory: null,
      servicePort: null,
      session: {
        dataSource: null,
        writeMode: "direct",
        settings: { externalFfmpegPath: () => null },
      } as never,
    });
    expect(JSON.parse(notOpenRes.getBody()).ok).toBe(false);

    // Listing route when externalFfmpegPath() is null succeeds cleanly with bundled fallback not forced off
    const listReq = { method: "GET", headers: {} } as unknown as IncomingMessage;
    const listRes = makeFakeRes();
    await handleDeliveryRoutes({
      req: listReq,
      res: listRes.res,
      url: new URL("http://127.0.0.1/api/sequence/audio/assets"),
      pathname: "/api/sequence/audio/assets",
      method: "GET",
      logsDirectory: null,
      servicePort: null,
      session: {
        dataSource: { snapshot: { projectRoot: root } },
        writeMode: "direct",
        settings: { externalFfmpegPath: () => null },
      } as never,
    });
    expect(JSON.parse(listRes.getBody()).ok).toBe(true);
  });

  it("D11a-03: audio-library imports, deduplicates, and lists through a symlinked/junctioned projectRoot", async () => {
    const root = await makeProjectFixture("d11a-03");
    const linkParent = await makeTempDir("f2g-d11a-03-link-");
    const linkRoot = path.join(linkParent, "proj-link");
    await symlink(root, linkRoot, process.platform === "win32" ? "junction" : "dir");

    const wav = buildSyntheticWav(2);
    const first = await importProjectAudioAsset(linkRoot, { fileName: "bgm.wav", contentBuffer: wav });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.deduplicated).toBe(false);

    const second = await importProjectAudioAsset(linkRoot, { fileName: "bgm-copy.wav", contentBuffer: wav });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.deduplicated).toBe(true);

    const listed = await listProjectAudioAssets(linkRoot);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data.assets.length).toBe(1);
    expect(listed.data.assets[0]?.relativePath).toBe(first.data.asset.relativePath);
  });

  it("D11a-04: probeAudioBuffer does not truncate ADTS AAC duration at 300,000 frames", () => {
    const frameCount = 300_005;
    const single = buildAdtsAacFrame(3, 2); // 48 kHz stereo
    const buf = Buffer.alloc(single.length * frameCount);
    for (let i = 0; i < frameCount; i += 1) {
      single.copy(buf, i * single.length);
    }
    const probed = probeAudioBuffer(buf, ".aac");
    expect(probed.valid).toBe(true);
    expect(probed.durationSeconds).not.toBeNull();
    const expectedExact = (frameCount * 1024) / 48000;
    expect(probed.durationSeconds!).toBeGreaterThan((300_000 * 1024) / 48000);
    expect(Math.abs(probed.durationSeconds! - expectedExact)).toBeLessThan(0.01);
  });

  it("D11a-05: hasValidAudioMagic rejects fake ID3v2-only MP3 buffers while allowing larger-file prefix samples", () => {
    const fakeId3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40]),
      Buffer.from("<html>evil</html>", "latin1"),
    ]);
    expect(hasValidAudioMagic(fakeId3, ".mp3")).toBe(false);
    expect(hasValidAudioMagic(fakeId3, ".mp3", fakeId3.length + 1024)).toBe(true);
  });

  it("D11a-06: escapeAssText replaces ASCII braces with fullwidth lookalikes", () => {
    expect(sanitizeAssSpeaker("甲{\\fs300}乙")).toBe("甲\uFF5B\\fs300\uFF5D乙");
    const ass = renderAss(
      [
        {
          id: "cue-1",
          anchorUsageId: "u1",
          speaker: "{\\fs300}Speaker",
          primaryText: "{\\c&H0000FF&}Hello",
          secondaryText: "",
          startSeconds: 0,
          endSeconds: 2,
        },
      ],
      "16:9",
    );
    const dialogueLines = ass.split("\n").filter((line) => line.startsWith("Dialogue:"));
    expect(dialogueLines.length).toBeGreaterThan(0);
    for (const line of dialogueLines) {
      expect(line).not.toContain("{");
      expect(line).not.toContain("}");
      expect(line).toContain("\uFF5B");
      expect(line).toContain("\uFF5D");
    }
  });

  it("D11a-07 & D11a-08: FFmpeg mix clamps non-looping clips past EOF, skips sub-microsecond clips, and schema bounds audio timestamps", () => {
    const parsedTooBig = audioTrackExtensionItemSchema.safeParse({
      id: "aud-big",
      kind: "bgm",
      startSeconds: 1e20,
      endSeconds: 1e22,
    });
    expect(parsedTooBig.success).toBe(false);
    expect(MAX_AUDIO_SECONDS).toBe(86_400);

    const mixClamped = buildAudioMixFilterComplex([
      makePlanAudioClip({
        id: "clamp",
        loop: false,
        sourceDurationSeconds: 3,
        trimStartSeconds: 0,
        startSeconds: 0,
        endSeconds: 8,
        effectiveSeconds: 8,
        fadeOutSeconds: 1,
      }),
    ]);
    expect(mixClamped).toContain("atrim=start=0:duration=3");
    expect(mixClamped).toContain("afade=t=out:st=2:d=1");

    const mixPastEof = buildAudioMixFilterComplex([
      makePlanAudioClip({
        id: "past-eof",
        loop: false,
        sourceDurationSeconds: 3,
        trimStartSeconds: 5,
        startSeconds: 0,
        endSeconds: 8,
        effectiveSeconds: 8,
      }),
    ]);
    expect(mixPastEof).toBe("");

    const mixTiny = buildAudioMixFilterComplex([
      makePlanAudioClip({
        id: "tiny",
        effectiveSeconds: 1e-7,
        startSeconds: 0,
        endSeconds: 1e-7,
      }),
    ]);
    expect(mixTiny).toBe("");
  });

  it("D11a-09: probeAudioBuffer ignores truncated WAV fmt chunk instead of reading into data chunk", () => {
    const buf = Buffer.alloc(12 + 8 + 8 + 8 + 16);
    buf.write("RIFF", 0, 4, "latin1");
    buf.writeUInt32LE(buf.length - 8, 4);
    buf.write("WAVE", 8, 4, "latin1");
    buf.write("fmt ", 12, 4, "latin1");
    buf.writeUInt32LE(8, 16); // truncated: < 16 bytes
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(2, 22);
    buf.writeUInt32LE(48000, 24);
    buf.write("data", 28, 4, "latin1");
    buf.writeUInt32LE(16, 32);
    buf.writeUInt32LE(192000, 36);
    const probed = probeAudioBuffer(buf, ".wav");
    expect(probed.valid).toBe(true);
    expect(probed.sampleRate).toBeNull();
    expect(probed.durationSeconds).toBeNull();
  });

  it("D11a-10: parseMvhdDuration ignores all-ones unknown-duration sentinels for v0 and v1", () => {
    const ftyp = isoBox("ftyp", Buffer.from("M4A \x00\x00\x00\x00M4A isom", "latin1"));
    const mvhdV0 = Buffer.alloc(100);
    mvhdV0[0] = 0;
    mvhdV0.writeUInt32BE(48000, 12);
    mvhdV0.writeUInt32BE(0xffffffff, 16);
    const probeV0 = probeAudioBuffer(Buffer.concat([ftyp, isoBox("moov", isoBox("mvhd", mvhdV0))]), ".m4a");
    expect(probeV0.valid).toBe(true);
    expect(probeV0.durationSeconds).toBeNull();
    expect(probeV0.probeSource).toBe("none");

    const mvhdV1 = Buffer.alloc(112);
    mvhdV1[0] = 1;
    mvhdV1.writeUInt32BE(48000, 20);
    mvhdV1.writeBigUInt64BE(0xffffffffffffffffn, 24);
    const probeV1 = probeAudioBuffer(Buffer.concat([ftyp, isoBox("moov", isoBox("mvhd", mvhdV1))]), ".m4a");
    expect(probeV1.valid).toBe(true);
    expect(probeV1.durationSeconds).toBeNull();
    expect(probeV1.probeSource).toBe("none");
  });

  it("D11a-11: writeSequenceTable re-probes audio sourceDurationSeconds and clears stale duration on file switch", async () => {
    const root = await makeProjectFixture("d11a-11");
    await writeVideoCandidate(root, "shot-001", { version: 1, seconds: 4 });
    const audioDir = path.join(root, "assets", "library", "audio");
    mkdirSync(audioDir, { recursive: true });
    writeFileSync(path.join(audioDir, "three.wav"), buildSyntheticWav(3));
    // Valid fLaC magic with no STREAMINFO block (pure-Node duration is null)
    writeFileSync(path.join(audioDir, "nodur.flac"), Buffer.from("fLaC", "latin1"));

    const saved = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"], clipType: "video" }],
      subtitles: [],
      audioTracksExtension: {
        tracks: [
          {
            id: "a1",
            kind: "bgm",
            relativePath: "assets/library/audio/three.wav",
            startSeconds: 0,
            endSeconds: 8,
            loop: false,
            sourceDurationSeconds: 10, // stale client duration
          },
        ],
      },
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.view.audioTracksExtension.tracks[0]?.sourceDurationSeconds).toBe(3);
    // D11a-07 check in sequence view too: non-looping endSeconds=8 clamped to 3
    expect(saved.view.audioTracks?.[0]?.effectiveDurationSeconds).toBe(3);

    const switched = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"], clipType: "video" }],
      subtitles: [],
      audioTracksExtension: {
        tracks: [
          {
            id: "a1",
            kind: "bgm",
            relativePath: "assets/library/audio/nodur.flac",
            startSeconds: 0,
            sourceDurationSeconds: 10, // stale from previous file
          },
        ],
      },
    });
    expect(switched.ok).toBe(true);
    const readBack = await readSequenceTable(root);
    expect(readBack.status).toBe("ok");
    if (readBack.status === "ok") {
      expect(readBack.table?.audioTracksExtension.tracks[0]?.sourceDurationSeconds).toBeUndefined();
    }
    const view = await buildSequenceTableView(root, readBack.table);
    expect(view.ok).toBe(true);
  });

  it("D11a-12: buildStaticPreview skips rejected keyframe-01 and selects available keyframe-02", async () => {
    const root = await makeProjectFixture("d11a-12");
    await writeVideoCandidate(root, "shot-001", { version: 1, seconds: 4 });
    const pngBytes = buildValidMockPngBuffer();
    const pngSha = createHash("sha256").update(pngBytes).digest("hex");

    const kf1Id: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "关键帧-01" };
    const kf1Dir = path.join(root, mediaOutputDirectory(kf1Id));
    mkdirSync(kf1Dir, { recursive: true });
    writeFileSync(path.join(kf1Dir, "kf1.png"), pngBytes);
    await writeMediaRecord(root, {
      identity: kf1Id,
      displayName: "关键帧-01",
      source: "imported",
      currentSelection: "kf1.png",
      candidates: [
        { version: 1, candidate: 1, fileName: "kf1.png", platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "rejected", selected: true, bytes: pngBytes.length, sha256: pngSha },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const kf2Id: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "关键帧-02" };
    const kf2Dir = path.join(root, mediaOutputDirectory(kf2Id));
    mkdirSync(kf2Dir, { recursive: true });
    writeFileSync(path.join(kf2Dir, "kf2.png"), pngBytes);
    await writeMediaRecord(root, {
      identity: kf2Id,
      displayName: "关键帧-02",
      source: "imported",
      currentSelection: "kf2.png",
      candidates: [
        { version: 1, candidate: 1, fileName: "kf2.png", platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true, bytes: pngBytes.length, sha256: pngSha },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Update storyboard to declare both keyframes
    const sbPath = path.join(root, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbText = await readFile(sbPath, "utf8");
    const kfBlock = `\n#### 关键帧 02\n\n- 对应分镜：分镜 1\n- 关键时刻：第二帧\n\n\`\`\`text\nframe 2\n\`\`\`\n`;
    const videoSectionIdx = sbText.indexOf("## 三、视频提示词");
    await writeFile(
      sbPath,
      videoSectionIdx >= 0
        ? `${sbText.slice(0, videoSectionIdx)}${kfBlock}\n${sbText.slice(videoSectionIdx)}`
        : `${sbText}${kfBlock}`,
      "utf8",
    );

    const saved = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"], clipType: "video" }],
      subtitles: [],
    });
    expect(saved.ok).toBe(true);

    const preview = await buildStaticPreview(root, "confirmed");
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.segments[0]?.image.status).toBe("available");
    expect(preview.data.segments[0]?.image.fileName).toBe("kf2.png");
  });

  it("D11a-14: renderOtioTimeline wraps trimStartSeconds modulo sourceDurationSeconds for looping clips", () => {
    const otio = JSON.parse(
      renderOtioTimeline({
        name: "loop-test",
        fps: 25,
        aspectRatio: "16:9",
        clips: [],
        subtitles: [],
        audioClips: [
          makePlanAudioClip({
            id: "loop-1",
            loop: true,
            sourceDurationSeconds: 4,
            trimStartSeconds: 5,
            effectiveSeconds: 2,
            startSeconds: 0,
            endSeconds: 2,
          }),
        ],
      }),
    ) as {
      tracks: { children: Array<{ kind: string; children: Array<{ source_range: { start_time: { value: number } } }> }> };
    };
    const audioTrack = otio.tracks.children.find((t) => t.kind === "Audio");
    expect(audioTrack).toBeDefined();
    expect(audioTrack!.children[0]?.source_range.start_time.value).toBe(25);
  });
});

describe("F2g task runner, billing, continuation & Jianying regressions (D11b)", () => {
  it("D11b-01: fixed-count mj-niji8 quotes 4x unit credits (48 for count=1, 96 for count=2)", async () => {
    const snap1 = prepareSnapshot({
      items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "anime rain", model: "mj-niji8", count: 1 }],
    });
    expect(snap1.estimatedAmount).toBe(48);
    expect(snap1.costDescription).toContain("4 张");
    expect(simulatedUnitCost({ category: "keyframe", model: "mj-niji8", references: [] })).toBe(48);

    const snap2 = prepareSnapshot({
      items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "anime rain", model: "mj-niji8", count: 2 }],
    });
    expect(snap2.estimatedAmount).toBe(96);

    const root = await makeTempDir("f2g-d11b-01-");
    const host: AiGateHost = {
      projectRoot: root,
      listTasks: () => [],
      getTask: () => null,
      cancelTask: async () => ({ ok: false, error: { code: "not-found", message: "missing" } }),
      prepareGenerationBatch: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      authorizeGenerationBatch: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      redownloadTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      readWriteMode: () => "direct",
      readAiAutoGenerate: () => true,
      readAiAutoGenerateLimits: () => ({
        imageMaxItems: 20,
        imageMaxCredits: 500,
        videoMaxItems: 10,
        videoMaxCredits: 500,
        confirmVideoAlways: false,
      }),
      readGlobalConcurrency: () => 2,
    };
    const preview = await previewAiGenerationGate(host, {
      items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "anime rain", model: "mj-niji8", count: 2 }],
      skipKeyframeGate: true,
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.estimatedCredits).toBe(96);
    }
  });

  it("D11b-02: executeContinuationPathGate ('first-two') validates snapshot and blocks replay", async () => {
    const root = await makeTempDir("f2g-d11b-02-");
    const manager = await createTaskManager({
      projectRoot: root,
      generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } }),
      generationPollIntervalMs: 5,
    });
    cleanups.push(() => manager.close());

    const prepared = await manager.prepareGenerationBatch({
      items: [
        { objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "p1", count: 1 },
        { objectId: "shot-002", category: "keyframe", purpose: "关键帧-01", prompt: "p2", count: 1 },
        { objectId: "shot-003", category: "keyframe", purpose: "关键帧-01", prompt: "p3", count: 1 },
      ],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const tampered: BatchSnapshot = {
      ...structuredClone(prepared.data),
      items: prepared.data.items.map((item, i) => (i === 2 ? { ...item, prompt: "tampered" } : item)),
    };
    const badRes = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: tampered,
      authorized: true,
      authorizedBy: "creator",
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.code).toBe("generation-authorization-stale");

    const first = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: prepared.data,
      authorized: true,
      authorizedBy: "creator",
    });
    expect(first.ok).toBe(true);

    const replay = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: prepared.data,
      authorized: true,
      authorizedBy: "creator",
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.code).toBe("generation-authorization-stale");
    await manager.whenSettled();
  });

  it("D11b-03: submitAiGenerationGate rejects retryOfTaskId on uncertain, unknown, local-save-failed, or missing tasks", async () => {
    const root = await makeTempDir("f2g-d11b-03-");
    const tasks = new Map<string, TaskView>();
    const makeTask = (id: string, patch: Partial<TaskView>): TaskView => ({
      id,
      type: "generation",
      state: "finished",
      flags: [],
      stages: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...patch,
    });
    tasks.set("uncertain", makeTask("uncertain", { lifecycleState: "submission-uncertain", failureClass: "remote-unknown" }));
    tasks.set("unknown", makeTask("unknown", { lifecycleState: "failed", failureClass: "remote-unknown" }));
    tasks.set("local-fail", makeTask("local-fail", { lifecycleState: "failed", failureClass: "local-save-failed" }));

    let prepareCalls = 0;
    const host: AiGateHost = {
      projectRoot: root,
      listTasks: () => [...tasks.values()],
      getTask: (id) => tasks.get(id) ?? null,
      cancelTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      prepareGenerationBatch: async () => {
        prepareCalls += 1;
        return { ok: false, error: { code: "unused", message: "unused" } };
      },
      authorizeGenerationBatch: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      redownloadTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      readWriteMode: () => "direct",
      readAiAutoGenerate: () => true,
      readAiAutoGenerateLimits: () => ({
        imageMaxItems: 20,
        imageMaxCredits: 500,
        videoMaxItems: 10,
        videoMaxCredits: 500,
        confirmVideoAlways: false,
      }),
      readGlobalConcurrency: () => 2,
    };
    const items = [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "x", count: 1 }];
    for (const [id, expectedCode] of [
      ["missing", "task-not-found"],
      ["uncertain", "recheck-required-before-retry"],
      ["unknown", "recheck-required-before-retry"],
      ["local-fail", "redownload-unavailable"],
    ] as const) {
      const res = await submitAiGenerationGate(host, { items, retryOfTaskId: id, skipKeyframeGate: true });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe(expectedCode);
    }
    expect(prepareCalls).toBe(0);
  });

  it("D11b-04: recheckRemoteTask rejects queued task and concurrent redownloadTask rejects duplicate", async () => {
    const root = await makeTempDir("f2g-d11b-04-");
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    let downloadStarted!: () => void;
    const dlStartedPromise = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });
    let releaseDownload!: () => void;
    const dlGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let dlCalls = 0;

    let downloadImpl = async () => {
      dlCalls += 1;
      downloadStarted();
      await dlGate;
      return { fileNameStem: "out", extension: ".png", content: buildValidMockPngBuffer() };
    };

    const customPlatform: GenerationPlatform = {
      platformId: "mock",
      listJobs: () => [],
      async submit(input) {
        await submitGate;
        return {
          platformTaskId: "pt-1",
          platform: "mock",
          status: "completed",
          submittedAt: new Date().toISOString(),
          cdnUrl: "https://mock.local/a.png",
          idempotencyKey: input.idempotencyKey,
        };
      },
      async poll(id) {
        return {
          platformTaskId: id,
          platform: "mock",
          status: "completed",
          submittedAt: new Date().toISOString(),
          cdnUrl: "https://mock.local/a.png",
        };
      },
      download: () => downloadImpl(),
      async lookupByIdempotencyKey() {
        return { found: false };
      },
    };

    const manager = await createTaskManager({
      projectRoot: root,
      generationPlatform: customPlatform,
      generationPollIntervalMs: 5,
    });
    cleanups.push(() => manager.close());

    const prep = await manager.prepareGenerationBatch({
      items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "test", count: 1 }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "tester", snapshot: prep.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    const taskId = auth.data.tasks[0]!.id;

    // Task is running/queued in submitGate
    const recheckDuringQueue = await manager.recheckRemoteTask(taskId);
    expect(recheckDuringQueue.ok).toBe(false);
    if (!recheckDuringQueue.ok) expect(recheckDuringQueue.error.code).toBe("invalid-task-state");

    releaseSubmit();
    await dlStartedPromise;
    releaseDownload();
    await manager.whenSettled();

    // Now test duplicate concurrent redownloadTask calls
    let releaseRedl!: () => void;
    const redlGate = new Promise<void>((resolve) => {
      releaseRedl = resolve;
    });
    const prevDl = dlCalls;
    downloadImpl = async () => {
      dlCalls += 1;
      await redlGate;
      return { fileNameStem: "out", extension: ".png", content: buildValidMockPngBuffer() };
    };
    const p1 = manager.redownloadTask(taskId);
    const p2 = manager.redownloadTask(taskId);
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe("redownload-in-flight");
    releaseRedl();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(dlCalls - prevDl).toBe(1);
  });

  it("D11b-05 & D11b-15: pauseStaleBatchTasks preserves pause intent and abortAll cancels queued tasks cleanly", async () => {
    const root = await makeTempDir("f2g-d11b-05-15-");
    let blockFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      blockFirst = resolve;
    });
    const manager = await createTaskManager({
      projectRoot: root,
      runHealthCheckImpl: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void firstGate.then(resolve);
        });
        return { ok: true, data: {} };
      },
    });
    cleanups.push(() => manager.close());

    const hc1 = await manager.triggerHealthCheck();
    expect(hc1.ok).toBe(true);
    const exp1 = await manager.triggerExport({});
    expect(exp1.ok).toBe(false); // missing sequenceFingerprint (just checking health check queued flow)

    manager.abortAll();
    blockFirst();
    await manager.whenSettled();

    if (hc1.ok) {
      const done = manager.getTask(hc1.data.id);
      expect(done?.state).toBe("finished");
    }
    const hc2 = await manager.triggerHealthCheck();
    expect(hc2.ok).toBe(true);
    manager.abortAll();
    await manager.whenSettled();

    // Pause stale task while queued in manager
    const root2 = await makeTempDir("f2g-d11b-05b-");
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowPlatform: GenerationPlatform = {
      platformId: "mock",
      listJobs: () => [],
      async submit(input) {
        await slowGate;
        return {
          platformTaskId: "pt-slow",
          platform: "mock",
          status: "completed",
          submittedAt: new Date().toISOString(),
          cdnUrl: "https://mock.local/s.png",
          idempotencyKey: input.idempotencyKey,
        };
      },
      async poll(id) {
        return { platformTaskId: id, platform: "mock", status: "completed", submittedAt: new Date().toISOString(), cdnUrl: "https://mock.local/s.png" };
      },
      async download() {
        return { fileNameStem: "s", extension: ".png", content: buildValidMockPngBuffer() };
      },
    };
    const m2 = await createTaskManager({ projectRoot: root2, generationPlatform: slowPlatform, generationPollIntervalMs: 5 });
    cleanups.push(() => m2.close());
    const prep = await m2.prepareGenerationBatch({
      concurrencyLimit: 1,
      items: [
        { objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "a", count: 1 },
        { objectId: "shot-002", category: "keyframe", purpose: "关键帧-01", prompt: "b", count: 1 },
      ],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await m2.authorizeGenerationBatch({ authorized: true, authorizedBy: "tester", snapshot: prep.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    await waitUntil(() => auth.data.tasks.some((t) => m2.getTask(t.id)?.state === "running"), "first task running");
    const pausedCount = await m2.pauseStaleBatchTasks("upstream changed");
    expect(pausedCount).toBe(1);
    const secondTask = m2.getTask(auth.data.tasks[1]!.id);
    expect(secondTask?.state).toBe("queued");
    expect(secondTask?.lifecycleState).toBe("paused-stale");
    releaseSlow();
    await m2.whenSettled();
  });

  it("D11b-06: taskLedgerRow marks post-receipt paused-for-auth as settlement 'unknown'", () => {
    const binding: BatchTaskBinding = {
      batchId: "b1",
      snapshotFingerprint: "f1",
      itemIndex: 0,
      ordinal: 1,
      item: {
        objectId: "shot-001",
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "p",
        count: 1,
        scenario: "success",
        references: [],
        platform: "libtv",
        model: "lib-image-2.6-s",
      },
      estimatedAmount: 10,
      concurrencyLimit: 2,
    };
    const baseTask: TaskView = {
      id: "t1",
      type: "generation",
      state: "queued",
      lifecycleState: "paused-for-auth",
      flags: [],
      stages: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    expect(taskLedgerRow(baseTask, binding).settlement).toBe("not-charged");
    expect(
      taskLedgerRow(
        {
          ...baseTask,
          platformReceipt: { platform: "libtv", platformTaskId: "pt-1", submittedAt: "2026-01-01T00:00:00.500Z" },
        },
        binding,
      ).settlement,
    ).toBe("unknown");
  });

  it("D11b-07 & D11b-12: Jianying draft deduplicates colliding names case-insensitively, preserves array index, and normalizes draft_root_path", async () => {
    const workDir = await makeTempDir("f2g-d11b-07-12-");
    const jianyingDir = path.join(workDir, "jy");
    const draftsRoot = path.join(workDir, "drafts");
    mkdirSync(jianyingDir, { recursive: true });
    mkdirSync(draftsRoot, { recursive: true });
    const fakeExe = path.join(jianyingDir, "jycrypto.exe");
    writeFileSync(fakeExe, "stub");
    writeFileSync(path.join(jianyingDir, "videoeditor.dll"), "fake-dll");
    const fakeProfile = {
      jianying: "11.6.0",
      sha256: createHash("sha256").update("fake-dll").digest("hex"),
      appVersion: "11.6.0",
      newVersion: "189.0.0",
    };
    const d1 = path.join(workDir, "dir1");
    const d2 = path.join(workDir, "dir2");
    const d3 = path.join(workDir, "dir3");
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    mkdirSync(d3, { recursive: true });
    const f1 = path.join(d1, "Shot.mp4");
    const f2 = path.join(d2, "shot.mp4");
    const f3 = path.join(d3, "02_Shot.mp4");
    writeFileSync(f1, "v1");
    writeFileSync(f2, "v2");
    writeFileSync(f3, "v3");

    const indexPath = path.join(workDir, "root_meta_info.json");
    writeFileSync(indexPath, "[]", "utf8");

    const makeSeg = (src: string, videoFile: string, idx: number): ExportDraftRequest["segments"][number] => ({
      trimStartMicros: 0,
      sourceDurationMicros: 2_000_000,
      segment: {
        row: {
          cutOrder: idx + 1,
          watchOrder: idx + 1,
          shotKey: `镜头-00${idx + 1}`,
          storyboardNames: [],
          videoFile,
          videoIdentity: null,
          availability: "accepted",
          durationSeconds: 2,
          startSeconds: idx * 2,
          endSeconds: (idx + 1) * 2,
        },
        sourceAbsolutePath: src,
        durationMicros: 2_000_000,
        targetStartMicros: idx * 2_000_000,
        videoSize: { width: 1920, height: 1080 },
      },
    });

    const gen = createRealJianyingDraftGenerator({
      discoverJianyingDir: () => jianyingDir,
      resolveJianyingProfile: async () => ({
        profile: fakeProfile,
        issues: [],
      }),
      resolveJycryptoPath: () => fakeExe,
      jianyingIsRunning: () => false,
      defaultJianyingIndexFilePath: () => indexPath,
      draftsRootFromIndex: async () => draftsRoot,
      runJycrypto: async (_exe, _dir, args) => {
        if (args[0] === "self") return { ok: true, output: "match=1" };
        if (args[0] === "enc" && args[1] && args[2]) {
          writeFileSync(args[2], readFileSync(args[1]));
          return { ok: true, output: "roundtrip=1" };
        }
        return { ok: false, output: "err" };
      },
    });

    const out = await gen({
      projectRoot: workDir,
      draftName: "colliding-draft",
      segments: [makeSeg(f1, "Shot.mp4", 0), makeSeg(f2, "shot.mp4", 1), makeSeg(f3, "02_Shot.mp4", 2)],
      skipped: [],
    });
    expect(out.generated).toBe(true);
    if (!out.generated) return;
    const copied = await readdir(path.join(out.draftDir, "materials", "video"));
    expect(copied.length).toBe(3);
    expect(new Set(copied.map((n) => n.toLowerCase())).size).toBe(3);
    expect(readFileSync(indexPath, "utf8")).toBe("[]");
    expect((out.warnings ?? []).some((w) => w.includes("顶层不是对象"))).toBe(true);

    // Non-win32 platforms (e.g. macOS APFS / Linux) must also deduplicate target names case-insensitively.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      const outLinux = await gen({
        projectRoot: workDir,
        draftName: "colliding-draft-linux",
        segments: [makeSeg(f1, "Shot.mp4", 0), makeSeg(f2, "shot.mp4", 1), makeSeg(f3, "02_Shot.mp4", 2)],
        skipped: [],
      });
      expect(outLinux.generated).toBe(true);
      if (!outLinux.generated) return;
      const copiedLinux = await readdir(path.join(outLinux.draftDir, "materials", "video"));
      expect(copiedLinux.length).toBe(3);
      expect(new Set(copiedLinux.map((n) => n.toLowerCase())).size).toBe(3);
    } finally {
      platformSpy.mockRestore();
    }

    // Valid object index -> draft_root_path normalized with forward slashes
    writeFileSync(indexPath, JSON.stringify({ all_draft_store: [], draft_ids: 0 }), "utf8");
    const out2 = await gen({
      projectRoot: workDir,
      draftName: "posix-draft",
      segments: [makeSeg(f1, "Shot.mp4", 0)],
      skipped: [],
    });
    expect(out2.generated).toBe(true);
    const updated = JSON.parse(readFileSync(indexPath, "utf8")) as { all_draft_store: Array<{ draft_root_path: string }> };
    expect(updated.all_draft_store[0]?.draft_root_path).not.toContain("\\");
  });

  it("D11b-08: dedupeSignatureOf covers quality/count/extraParams/targetOutputDir/cropId and submitAiGenerationGate deduplicates intra-batch items", async () => {
    const base = {
      objectId: "shot-001",
      category: "keyframe",
      purpose: "关键帧-01",
      prompt: "city",
      model: "lib-image-2.6-s",
      references: [{ path: "assets/r.png", sha256: "a".repeat(64), cropId: "c1" }],
    };
    expect(dedupeSignatureOf({ ...base, quality: "medium" })).not.toBe(dedupeSignatureOf({ ...base, quality: "high" }));
    expect(dedupeSignatureOf({ ...base, count: 1 })).not.toBe(dedupeSignatureOf({ ...base, count: 2 }));
    expect(dedupeSignatureOf({ ...base, extraParams: { a: 1, b: 2 } })).toBe(dedupeSignatureOf({ ...base, extraParams: { b: 2, a: 1 } }));
    expect(dedupeSignatureOf({ ...base, targetOutputDir: "out/a" })).not.toBe(dedupeSignatureOf({ ...base, targetOutputDir: "out/b" }));
    expect(dedupeSignatureOf(base)).not.toBe(dedupeSignatureOf({ ...base, references: [{ ...base.references[0]!, cropId: "c2" }] }));

    const root = await makeTempDir("f2g-d11b-08-");
    const manager = await createTaskManager({
      projectRoot: root,
      generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } }),
      generationPollIntervalMs: 5,
    });
    cleanups.push(() => manager.close());
    const submitted = await manager.submitAiGeneration({
      items: [
        { objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "dup prompt", count: 1 },
        { objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "dup prompt", count: 1 },
      ],
      skipKeyframeGate: true,
    });
    expect(submitted.ok).toBe(true);
    if (submitted.ok && submitted.data.mode === "needs-confirmation") {
      expect(submitted.data.snapshot.totalCount).toBe(1);
    } else if (submitted.ok && submitted.data.mode === "submitted") {
      expect(submitted.data.tasks.length).toBe(1);
    }
    await manager.whenSettled();
  });

  it("D11b-09 & D11b-14: continuations preserve skipKeyframeGate, block cancelled refresh-prompts, follow retriedByTaskId, and back up partially corrupt stores", async () => {
    const root = await makeTempDir("f2g-d11b-09-14-");
    const contDir = path.join(root, ".cranefilm");
    mkdirSync(contDir, { recursive: true });
    const contFile = path.join(contDir, "batch-continuations.json");
    const validRecord: ContinuationBatchRecord = {
      batchId: "b-valid",
      mode: "first-two",
      status: "cancelled",
      authorizedBy: "tester",
      initiator: "creator",
      totalCount: 2,
      enqueuedTaskIds: [],
      remainingItems: [],
      concurrencyLimit: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    writeFileSync(
      contFile,
      JSON.stringify({ version: 1, batches: [validRecord, { bad: true }], updatedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );

    const item: BatchItem = {
      objectId: "shot-001",
      category: "keyframe",
      purpose: "关键帧-01",
      prompt: "orig",
      count: 1,
      scenario: "success",
      references: [],
      platform: "mock",
      model: "lib-image-2.6-s",
    };
    await upsertContinuationBatch(root, {
      batchId: "b-active",
      mode: "first-two",
      status: "active",
      authorizedBy: "tester",
      initiator: "creator",
      totalCount: 2,
      enqueuedTaskIds: ["t-fail"],
      remainingItems: [item],
      concurrencyLimit: 2,
      skipKeyframeGate: true,
      skipKeyframeGateReason: "unit-test",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const backups = (await readdir(contDir)).filter((f) => f.includes(".corrupt-") && f.endsWith(".bak"));
    expect(backups.length).toBeGreaterThan(0);

    const taskMap = new Map<string, TaskView>([
      [
        "t-fail",
        {
          id: "t-fail",
          type: "generation",
          state: "finished",
          lifecycleState: "failed",
          failureClass: "remote-failed",
          retriedByTaskId: "t-ok",
          flags: [],
          stages: [],
          result: { ok: false, error: { code: "generation-remote-failed", message: "boom" } },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
      ],
      [
        "t-ok",
        {
          id: "t-ok",
          type: "generation",
          state: "finished",
          lifecycleState: "succeeded",
          flags: [],
          stages: [],
          result: { ok: true, data: {} },
          createdAt: "2026-01-01T00:00:02.000Z",
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
      ],
    ]);

    let capturedSkipGate: boolean | undefined;
    const host: AiGateHost = {
      projectRoot: root,
      listTasks: () => [...taskMap.values()],
      getTask: (id) => taskMap.get(id) ?? null,
      cancelTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      prepareGenerationBatch: async (input) => {
        const rec = input as { skipKeyframeGate?: boolean };
        capturedSkipGate = rec.skipKeyframeGate;
        return {
          ok: true,
          data: prepareSnapshot({ items: (input as { items: unknown[] }).items, skipKeyframeGate: rec.skipKeyframeGate }),
        };
      },
      authorizeGenerationBatch: async () => ({ ok: true, data: { batchId: "b2", authorizationId: "a2", tasks: [] } }),
      redownloadTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
      readWriteMode: () => "direct",
      readAiAutoGenerate: () => true,
      readAiAutoGenerateLimits: () => ({
        imageMaxItems: 20,
        imageMaxCredits: 500,
        videoMaxItems: 10,
        videoMaxCredits: 500,
        confirmVideoAlways: false,
      }),
      readGlobalConcurrency: () => 2,
    };

    const refreshCancelled = await continueContinuationBatchGate(host, {
      batchId: "b-valid",
      action: "refresh-prompts",
      updatedPrompts: [{ index: 0, prompt: "resurrect" }],
    });
    expect(refreshCancelled.ok).toBe(false);
    expect((await getContinuationBatch(root, "b-valid"))?.status).toBe("cancelled");

    const blankRefresh = await continueContinuationBatchGate(host, {
      batchId: "b-active",
      action: "refresh-prompts",
      updatedPrompts: [{ index: 0, prompt: "   " }],
    });
    expect(blankRefresh.ok).toBe(false);

    const resumed = await continueContinuationBatchGate(host, { batchId: "b-active", action: "next-two" });
    expect(resumed.ok).toBe(true);
    expect(capturedSkipGate).toBe(true);
  });

  it("D11b-10: isSafeTargetOutputDir and prepareSnapshot reject hidden/system directories", () => {
    for (const bad of [".cranefilm/evil", ".git/hooks", "a:b/c", "dir./sub", "assets/out "]) {
      expect(isSafeTargetOutputDir(bad)).toBe(false);
      expect(() =>
        prepareSnapshot({
          items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "x", targetOutputDir: bad }],
        }),
      ).toThrow();
    }
    expect(isSafeTargetOutputDir("assets/library/drafts")).toBe(true);
  });

  it("D11b-11: libtv-platform poll rejects mismatched taskId entry and maps unknown status code to 'unknown'", async () => {
    let responseBody: unknown = { code: 0, data: { progresses: [{ taskId: "other-task", status: 2, taskResult: "https://cdn.example/x.png" }] } };
    const platform = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: "https://account.libtv.test",
        canvasBaseUrl: "https://canvas.libtv.test",
        canvasId: null,
        allowInsecureLocalHttp: false,
      }),
      getCredentials: () => ({
        credentials: { usertoken: "test-token" },
        error: null,
      }),
      pollTransientRetries: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const mismatch = await platform.poll("target-task");
    expect(mismatch.status).toBe("unknown");

    responseBody = { code: 0, data: { progresses: [{ taskId: "target-task", status: 4 }] } };
    const expired = await platform.poll("target-task");
    expect(expired.status).toBe("unknown");
  });

  it("D11b-13: runExport omits 音频素材/ instructions when Route 1 is off and clamps non-looping audio duration to EOF", async () => {
    const root = await makeProjectFixture("d11b-13");
    await writeVideoCandidate(root, "shot-001", { version: 1, seconds: 4 });
    const audioDir = path.join(root, "assets", "library", "audio");
    mkdirSync(audioDir, { recursive: true });
    writeFileSync(path.join(audioDir, "ten.wav"), buildSyntheticWav(10));

    const saved = await writeSequenceTable(root, {
      schemaVersion: 2,
      usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: ["storyboard-01"], clipType: "video" }],
      subtitles: [],
      audioTracksExtension: {
        tracks: [
          {
            id: "a1",
            kind: "bgm",
            relativePath: "assets/library/audio/ten.wav",
            startSeconds: 0,
            endSeconds: 60,
            trimStartSeconds: 2,
            loop: false,
          },
        ],
      },
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const result = await runExport({
      projectRoot: root,
      input: {
        sequenceFingerprint: saved.view.sequenceFingerprint!,
        routes: ["cross-platform"],
      },
      signal: new AbortController().signal,
      onStageUpdate: async () => undefined,
      draftGenerator: createFakeDraftGenerator().generator,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const otioRaw = readFileSync(result.data.otioPath!, "utf8");
    const otio = JSON.parse(otioRaw) as {
      tracks: { children: Array<{ kind: string; children: Array<{ source_range: { duration: { value: number; rate: number } } }> }> };
    };
    const audioTrack = otio.tracks.children.find((t) => t.kind === "Audio");
    expect(audioTrack).toBeDefined();
    const dur = audioTrack!.children[0]!.source_range.duration;
    expect(dur.value / dur.rate).toBe(8);
    expect(existsSync(path.join(result.data.exportDir, "音频素材"))).toBe(true);

    // Ensure distinct millisecond timestamp for second export directory
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Route 1 disabled (ffmpeg-mp4 only): 01_粗剪顺序说明.md must not reference 音频素材/
    const mp4OnlyRes = await runExport({
      projectRoot: root,
      input: {
        sequenceFingerprint: saved.view.sequenceFingerprint!,
        routes: ["ffmpeg-mp4"],
        burnSubtitles: false,
      },
      signal: new AbortController().signal,
      onStageUpdate: async () => undefined,
      draftGenerator: createFakeDraftGenerator().generator,
      skipFfmpegBinaryCheck: true,
      ffmpegExecutor: async (_exe, args) => {
        const outPath = args[args.length - 1];
        if (outPath) {
          mkdirSync(path.dirname(outPath), { recursive: true });
          writeFileSync(outPath, Buffer.from("fake-mp4"));
        }
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(mp4OnlyRes.ok).toBe(true);
    if (!mp4OnlyRes.ok) return;
    const instructions = readFileSync(mp4OnlyRes.data.instructionsPath, "utf8");
    expect(instructions).not.toContain("音频素材/");
  });

  it("D11b-16: recheckRemoteTask sets explicit failure when completed snapshot lacks cdnUrl", async () => {
    const root = await makeTempDir("f2g-d11b-16-");
    let firstSubmit = true;
    const platform: GenerationPlatform = {
      platformId: "mock",
      listJobs: () => [],
      async submit(input) {
        if (firstSubmit) {
          firstSubmit = false;
          throw new GenerationPlatformHttpError({
            code: "generation-submission-uncertain",
            message: "timeout-uncertain",
            httpStatus: 504,
            uncertainSubmission: true,
          });
        }
        return { platformTaskId: "pt-no-url", platform: "mock", status: "completed", submittedAt: new Date().toISOString(), idempotencyKey: input.idempotencyKey };
      },
      async poll(id) {
        return { platformTaskId: id, platform: "mock", status: "completed", submittedAt: new Date().toISOString() };
      },
      async download() {
        return { fileNameStem: "x", extension: ".png", content: buildValidMockPngBuffer() };
      },
      async lookupByIdempotencyKey() {
        return {
          found: true,
          snapshot: { platformTaskId: "pt-no-url", platform: "mock", status: "completed", submittedAt: new Date().toISOString() },
        };
      },
    };
    const manager = await createTaskManager({ projectRoot: root, generationPlatform: platform, generationPollIntervalMs: 5 });
    cleanups.push(() => manager.close());
    const prep = await manager.prepareGenerationBatch({
      items: [{ objectId: "shot-001", category: "keyframe", purpose: "关键帧-01", prompt: "x", count: 1 }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "tester", snapshot: prep.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    await manager.whenSettled();
    const taskId = auth.data.tasks[0]!.id;
    const rechecked = await manager.recheckRemoteTask(taskId);
    expect(rechecked.ok).toBe(true);
    if (rechecked.ok) {
      expect(rechecked.data.state).toBe("finished");
      expect(rechecked.data.lifecycleState).toBe("failed");
      expect(rechecked.data.failureClass).toBe("remote-unknown");
      expect(rechecked.data.progressHint).toContain("缺少可下载直链");
    }
  });

  it("D11b-17: prepareSnapshot allows duration 'auto' only when the active mode supports auto/none", () => {
    const valid = prepareSnapshot({
      items: [
        {
          objectId: "shot-001",
          category: "video",
          purpose: "视频",
          prompt: "edit clip",
          model: "star-video2.5-flash",
          modeType: "videoEdit2video",
          duration: "auto",
          references: [{ path: "assets/ref.png", version: "1", sha256: "a".repeat(64) }],
        },
      ],
    });
    expect(valid.items[0]?.modeType).toBe("videoEdit2video");

    expect(() =>
      prepareSnapshot({
        items: [
          {
            objectId: "shot-001",
            category: "video",
            purpose: "视频",
            prompt: "t2v clip",
            model: "star-video2.5-flash",
            modeType: "text2video",
            duration: "auto",
            references: [],
          },
        ],
      }),
    ).toThrow();
  });

  it("D11b-18: createConcurrencyPolicy appends mock-only qualifier only for mock platform", () => {
    const policy = createConcurrencyPolicy({
      readLoad: () => ({ cpuRatio: 0.1, freeMemoryRatio: 0.8 }),
    });
    expect(policy.decide("libtv", 2).reason).not.toContain("仅本地模拟能力");
    expect(policy.decide("dreamina", 2).reason).not.toContain("仅本地模拟能力");
    expect(policy.decide("mock", 2).reason).toContain("仅本地模拟能力");
  });
});
