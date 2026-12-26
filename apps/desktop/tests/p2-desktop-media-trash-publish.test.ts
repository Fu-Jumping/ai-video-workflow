// Stage 3 Wave C3 (S3-8) regression tests: U-157, U-158 (Q5 Option 2 Backend + HTTP), U-159, U-160, U-161 (Q4 Option 1).
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hasValidAudioMagic, probeAudioBuffer, probeAudioFile } from "../src/service/export/audio-probe.js";
import { runExportPreflight } from "../src/service/export/preflight.js";
import { startDesktopService, type RunningService } from "../src/service/main.js";
import { importProjectAudioAsset } from "../src/service/project/audio-library.js";
import { writeSequenceTable } from "../src/service/project/sequence-store.js";
import {
  CoverCropError,
  cropDecodedPng,
  decodePngPixels,
  exportCroppedCover,
  renderCleanCoverPng,
} from "../src/service/publish/cover-crop.js";
import {
  draftPublishBundleFromStep1To3,
  PUBLISH_DIR_NAME,
  PUBLISH_MARKDOWN_FILES,
  readPublishWorkspace,
  writePublishWorkspace,
} from "../src/service/publish/store.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { cropReferenceImage } from "../src/service/references/crop.js";
import { cleanOrphanReferences, importReferenceAsset } from "../src/service/references/library.js";
import {
  listSafeTrash,
  moveFileToSafeTrash,
  pruneSafeTrash,
  restoreFileFromSafeTrash,
} from "../src/service/references/trash.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { createE8Fixture, type E8Fixture } from "./helpers/e8-fixture.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const healthFixtures: HealthCheckFixture[] = [];
const e8Fixtures: E8Fixture[] = [];
const services: RunningService[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProject(name: string): Promise<string> {
  const fx = await createHealthCheckFixture(name);
  healthFixtures.push(fx);
  return fx.projectRoot;
}

async function makeE8(name: string): Promise<string> {
  const fx = await createE8Fixture(name);
  e8Fixtures.push(fx);
  return fx.projectRoot;
}

function encodeSynchsafe32(value: number): Buffer {
  return Buffer.from([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function buildValidWav(durationSeconds: number, sampleRate = 8000, channels = 1): Buffer {
  const bitsPerSample = 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = Math.round(byteRate * durationSeconds);
  const buf = Buffer.alloc(44 + dataSize);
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

afterEach(async () => {
  for (const svc of services.splice(0).reverse()) {
    await svc.close().catch(() => undefined);
  }
  for (const fx of healthFixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  for (const fx of e8Fixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("U-157: audio-probe large ID3 seek, forged ID3 rejection, WAV dataSize clamp & iteration caps", () => {
  it("clamps truncated WAV dataSize to actual file length", () => {
    // 2 KB file claiming 10 MB of PCM data (byteRate = 192,000 B/s)
    const truncated = Buffer.alloc(44 + 1920);
    truncated.write("RIFF", 0, 4, "latin1");
    truncated.writeUInt32LE(36 + 10_000_000, 4);
    truncated.write("WAVE", 8, 4, "latin1");
    truncated.write("fmt ", 12, 4, "latin1");
    truncated.writeUInt32LE(16, 16);
    truncated.writeUInt16LE(1, 20);
    truncated.writeUInt16LE(2, 22);
    truncated.writeUInt32LE(48000, 24);
    truncated.writeUInt32LE(192000, 28);
    truncated.writeUInt16LE(4, 32);
    truncated.writeUInt16LE(16, 34);
    truncated.write("data", 36, 4, "latin1");
    truncated.writeUInt32LE(10_000_000, 40);

    const probed = probeAudioBuffer(truncated, ".wav");
    expect(probed.valid).toBe(true);
    expect(probed.durationSeconds).toBeCloseTo(1920 / 192000, 4);
  });

  it("seeks past >128KB ID3v2 on >4MB MP3/AAC files and rejects forged oversized ID3 headers", async () => {
    const dir = await makeTempDir("avw-u157-audio-");
    const id3PayloadSize = 200 * 1024;
    const id3Header = Buffer.concat([
      Buffer.from("ID3", "latin1"),
      Buffer.from([3, 0, 0]),
      encodeSynchsafe32(id3PayloadSize),
    ]);
    const id3EndOffset = 10 + id3PayloadSize;
    const totalSize = 4_500_000;

    // 1. Valid >4MB MP3 with 200KB ID3v2 + MPEG-1 Layer III 128kbps 44.1kHz stereo frame at id3EndOffset
    const validMp3Path = path.join(dir, "large-id3.mp3");
    const mp3Frame = Buffer.alloc(417);
    mp3Frame[0] = 0xff;
    mp3Frame[1] = 0xfb;
    mp3Frame[2] = 0x90;
    mp3Frame[3] = 0x00;
    const fh1 = await open(validMp3Path, "w");
    try {
      await fh1.write(id3Header, 0, id3Header.length, 0);
      await fh1.write(mp3Frame, 0, mp3Frame.length, id3EndOffset);
      await fh1.write(mp3Frame, 0, mp3Frame.length, id3EndOffset + 417);
      await fh1.truncate(totalSize);
    } finally {
      await fh1.close();
    }
    const mp3Res = await probeAudioFile(validMp3Path, { allowFfmpegFallback: false });
    expect(mp3Res.valid).toBe(true);
    expect(mp3Res.durationSeconds).not.toBeNull();
    expect(mp3Res.durationSeconds!).toBeGreaterThan(200);

    // 2. Forged >4MB MP3 with garbage after ID3v2 -> rejected
    const forgedMp3Path = path.join(dir, "forged-id3.mp3");
    const fh2 = await open(forgedMp3Path, "w");
    try {
      await fh2.write(id3Header, 0, id3Header.length, 0);
      await fh2.write(Buffer.from("NOT_MPEG_DATA_0000"), 0, 18, id3EndOffset);
      await fh2.truncate(totalSize);
    } finally {
      await fh2.close();
    }
    const forgedRes = await probeAudioFile(forgedMp3Path, { allowFfmpegFallback: false });
    expect(forgedRes.valid).toBe(false);

    // 3. Buffer check rejects ID3 declaring size beyond totalByteSize
    const giantId3Buf = Buffer.concat([
      Buffer.from("ID3", "latin1"),
      Buffer.from([3, 0, 0]),
      encodeSynchsafe32(10 * 1024 * 1024),
      Buffer.alloc(32),
    ]);
    expect(hasValidAudioMagic(giantId3Buf, ".mp3", 500_000)).toBe(false);

    // 4. Valid >4MB AAC with 200KB ID3v2 + ADTS frames at id3EndOffset
    const validAacPath = path.join(dir, "large-id3.aac");
    const adtsFrameLen = 256;
    const adtsFrame = Buffer.alloc(adtsFrameLen);
    adtsFrame[0] = 0xff;
    adtsFrame[1] = 0xf1; // MPEG-4 ADTS, layer 00, protection absent
    adtsFrame[2] = 0x50; // profile AAC-LC, sfIdx=4 (44100 Hz)
    adtsFrame[3] = 0x80 | ((adtsFrameLen >> 11) & 0x03); // channels=2
    adtsFrame[4] = (adtsFrameLen >> 3) & 0xff;
    adtsFrame[5] = ((adtsFrameLen & 0x07) << 5) | 0x1f;
    adtsFrame[6] = 0xfc;
    const fh3 = await open(validAacPath, "w");
    try {
      await fh3.write(id3Header, 0, id3Header.length, 0);
      await fh3.write(adtsFrame, 0, adtsFrame.length, id3EndOffset);
      await fh3.write(adtsFrame, 0, adtsFrame.length, id3EndOffset + adtsFrameLen);
      await fh3.truncate(totalSize);
    } finally {
      await fh3.close();
    }
    const aacRes = await probeAudioFile(validAacPath, { allowFfmpegFallback: false });
    expect(aacRes.valid).toBe(true);
    expect(aacRes.durationSeconds).not.toBeNull();
    expect(aacRes.durationSeconds!).toBeGreaterThan(100);

    // 5. >4MB WAV with 25,000 tiny dummy JUNK chunks terminates promptly (iteration cap)
    const manyChunksWav = path.join(dir, "many-chunks.wav");
    const chunkCount = 25_000;
    const chunkBuf = Buffer.alloc(12 + chunkCount * 8);
    chunkBuf.write("RIFF", 0, 4, "latin1");
    chunkBuf.writeUInt32LE(totalSize - 8, 4);
    chunkBuf.write("WAVE", 8, 4, "latin1");
    for (let i = 0; i < chunkCount; i += 1) {
      chunkBuf.write("JUNK", 12 + i * 8, 4, "latin1");
      chunkBuf.writeUInt32LE(0, 12 + i * 8 + 4);
    }
    const fh4 = await open(manyChunksWav, "w");
    try {
      await fh4.write(chunkBuf, 0, chunkBuf.length, 0);
      await fh4.truncate(totalSize);
    } finally {
      await fh4.close();
    }
    const t0 = Date.now();
    const cappedWav = await probeAudioFile(manyChunksWav, { allowFfmpegFallback: false });
    expect(cappedWav.valid).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe("U-158 (Q5 Option 2): safe trash hardening, crop cache GC & HTTP trash endpoints", () => {
  it("retries EBUSY, handles EXDEV fallback, truncates long names, rejects symlinks, and supports list/restore/prune", async () => {
    const projectRoot = await makeProject("u158-trash");
    const refsDir = path.join(projectRoot, "assets", "library", "references");
    await mkdir(refsDir, { recursive: true });

    // 1. Long filename truncation + EBUSY retry
    const longFile = path.join(refsDir, `${"a".repeat(180)}.png`);
    await writeFile(longFile, renderCleanCoverPng(16, 16, [30, 60, 90]));
    let ebusyAttempts = 0;
    const moved1 = await moveFileToSafeTrash(projectRoot, longFile, undefined, {
      fsOps: {
        sleep: async () => undefined,
        rename: async (src, dst) => {
          ebusyAttempts += 1;
          if (ebusyAttempts < 3) {
            const err = Object.assign(new Error("busy"), { code: "EBUSY" });
            throw err;
          }
          const { rename } = await import("node:fs/promises");
          await rename(src, dst);
        },
      },
    });
    expect(ebusyAttempts).toBe(3);
    expect(moved1.method).toBe("avw-trash");
    expect(moved1.entryId).toBeDefined();
    expect(moved1.entryId!.length).toBeLessThanOrEqual(120);
    expect(existsSync(longFile)).toBe(false);

    // 2. EXDEV cross-volume fallback moves file cleanly without data loss
    const exdevFile = path.join(refsDir, "cross-vol.png");
    const exdevBytes = renderCleanCoverPng(20, 20, [90, 40, 20]);
    await writeFile(exdevFile, exdevBytes);
    let renameCalls = 0;
    const moved2 = await moveFileToSafeTrash(projectRoot, exdevFile, undefined, {
      fsOps: {
        sleep: async () => undefined,
        rename: async (src, dst) => {
          renameCalls += 1;
          if (renameCalls === 1) {
            throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
          }
          const { rename } = await import("node:fs/promises");
          await rename(src, dst);
        },
      },
    });
    expect(moved2.entryId).toBeDefined();
    expect(existsSync(exdevFile)).toBe(false);

    // 3. listSafeTrash returns both entries with manifest originalRelPath
    const listed = await listSafeTrash(projectRoot);
    expect(listed.totalCount).toBe(2);
    const exdevEntry = listed.items.find((item) => item.id === moved2.entryId);
    expect(exdevEntry?.originalRelPath).toBe("assets/library/references/cross-vol.png");
    expect(exdevEntry?.kind).toBe("reference");

    // 4. restoreFileFromSafeTrash refuses overwrite when target already exists
    await writeFile(exdevFile, Buffer.from("existing"));
    const blockedRestore = await restoreFileFromSafeTrash(projectRoot, { entryId: moved2.entryId! });
    expect(blockedRestore.ok).toBe(false);
    if (!blockedRestore.ok) expect(blockedRestore.code).toBe("trash-restore-target-exists");

    // Remove conflicting file and restore cleanly
    await rm(exdevFile, { force: true });
    const restored = await restoreFileFromSafeTrash(projectRoot, { entryId: moved2.entryId! });
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.restoredRelPath).toBe("assets/library/references/cross-vol.png");
    }
    expect((await readFile(exdevFile)).equals(exdevBytes)).toBe(true);

    // 5. pruneSafeTrash requires confirmed=true, then deletes remaining item
    const unconfirmedPrune = await pruneSafeTrash(projectRoot, { all: true });
    expect(unconfirmedPrune.ok).toBe(false);
    if (!unconfirmedPrune.ok) expect(unconfirmedPrune.code).toBe("confirm-required");

    const pruned = await pruneSafeTrash(projectRoot, { confirmed: true, all: true });
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.deletedCount).toBe(1);
      expect(pruned.remainingCount).toBe(0);
    }

    // 6. Symlink target rejected before dereferencing
    const linkPath = path.join(refsDir, "sym.png");
    let linkMade = false;
    try {
      await symlink(exdevFile, linkPath);
      linkMade = true;
    } catch {
      linkMade = false;
    }
    if (linkMade) {
      await expect(moveFileToSafeTrash(projectRoot, linkPath)).rejects.toThrow();
    }
  });

  it("GCs orphaned crop cache files on cleanOrphanReferences and serves /api/project/references/trash* routes", async () => {
    const projectRoot = await makeProject("u158-http-gc");
    const imgBytes = renderCleanCoverPng(64, 64, [20, 140, 220]);
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: imgBytes.toString("base64"),
      fileName: "orphan-with-crop.png",
      origin: "external",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const cropped = await cropReferenceImage(projectRoot, {
      referenceId: imported.item.id,
      rect: { x: 0, y: 0, width: 32, height: 32 },
    });
    expect(cropped.ok).toBe(true);
    if (!cropped.ok) return;
    const cropAbs = path.join(projectRoot, cropped.crop.relativePath);
    expect(existsSync(cropAbs)).toBe(true);

    const cleaned = await cleanOrphanReferences(projectRoot, {
      confirmed: true,
      includeUnreferencedItems: true,
    });
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) return;
    expect(cleaned.trashed.length).toBe(1);
    expect(cleaned.trashedCrops?.length).toBe(1);
    expect(existsSync(cropAbs)).toBe(false);

    // Exercise HTTP routes over live service
    const service = await startDesktopService({
      token: "tok-u158-http",
      settings: createSettingsRuntime({ directory: null }),
    });
    services.push(service);
    const headers = {
      authorization: `Bearer ${service.getToken()}`,
      "content-type": "application/json",
    };

    await fetch(`http://127.0.0.1:${service.port}/api/project/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: projectRoot }),
    });

    const listRes = await fetch(`http://127.0.0.1:${service.port}/api/project/references/trash`, { headers });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { ok: boolean; data: { items: Array<{ id: string; kind: string }>; totalCount: number } };
    expect(listJson.ok).toBe(true);
    expect(listJson.data.totalCount).toBe(2);
    expect(listJson.data.items.some((i) => i.kind === "crop-cache")).toBe(true);

    // Readonly mode blocks restore & prune
    await fetch(`http://127.0.0.1:${service.port}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ writeMode: "readonly" }),
    });
    const roRestore = await fetch(`http://127.0.0.1:${service.port}/api/project/references/trash/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ entryId: listJson.data.items[0]!.id }),
    });
    const roRestoreJson = (await roRestore.json()) as { ok: boolean; error?: { code: string } };
    expect(roRestoreJson.ok).toBe(false);
    expect(roRestoreJson.error?.code).toBe("write-mode-readonly");

    // Switch back to direct mode -> restore 1 item & prune remaining
    await fetch(`http://127.0.0.1:${service.port}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ writeMode: "direct" }),
    });
    const refEntry = listJson.data.items.find((i) => i.kind === "reference")!;
    const restoreRes = await fetch(`http://127.0.0.1:${service.port}/api/project/references/trash/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ entryId: refEntry.id }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreJson = (await restoreRes.json()) as { ok: boolean; data: { restoredRelPath: string } };
    expect(restoreJson.ok).toBe(true);
    expect(existsSync(path.join(projectRoot, restoreJson.data.restoredRelPath))).toBe(true);

    const pruneRes = await fetch(`http://127.0.0.1:${service.port}/api/project/references/trash/prune`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirmed: true, all: true }),
    });
    expect(pruneRes.status).toBe(200);
    const pruneJson = (await pruneRes.json()) as { ok: boolean; data: { deletedCount: number; remainingCount: number } };
    expect(pruneJson.ok).toBe(true);
    expect(pruneJson.data.deletedCount).toBe(1);
    expect(pruneJson.data.remainingCount).toBe(0);
  });
});

describe("U-159: cover-crop NaN/Infinity guards & croppedPngBase64 aspect-ratio check", () => {
  it("rejects NaN/Infinity coordinates and mismatched croppedPngBase64 aspect ratio", async () => {
    const srcPng = renderCleanCoverPng(160, 90, [80, 120, 160]);
    const decoded = decodePngPixels(srcPng);

    expect(() =>
      cropDecodedPng({ source: decoded, x: Number.NaN, y: 0, width: 100, height: 50 }),
    ).toThrow(CoverCropError);
    expect(() =>
      cropDecodedPng({ source: decoded, x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 50 }),
    ).toThrow(CoverCropError);

    const projectRoot = await makeProject("u159-crop");
    const masterRel = path.posix.join(PUBLISH_DIR_NAME, "封面素材", "master.png");
    await mkdir(path.dirname(path.join(projectRoot, masterRel)), { recursive: true });
    await writeFile(path.join(projectRoot, masterRel), srcPng);

    await expect(
      exportCroppedCover({
        projectRoot,
        sourceRelPath: masterRel,
        ratio: "16:9",
        crop: { x: Number.NaN, y: 0, width: 1, height: 1 },
      }),
    ).rejects.toMatchObject({ code: "cover-crop-failed" });

    // 3:4 PNG supplied for 16:9 ratio -> rejected
    const verticalPng = renderCleanCoverPng(120, 160, [10, 20, 30]);
    await expect(
      exportCroppedCover({
        projectRoot,
        sourceRelPath: masterRel,
        ratio: "16:9",
        crop: { x: 0, y: 0, width: 1, height: 1 },
        croppedPngBase64: verticalPng.toString("base64"),
      }),
    ).rejects.toMatchObject({ code: "cover-crop-invalid-image" });

    // Valid 16:9 PNG supplied for 16:9 ratio -> succeeds
    const valid16x9 = renderCleanCoverPng(160, 90, [10, 20, 30]);
    const ok = await exportCroppedCover({
      projectRoot,
      sourceRelPath: masterRel,
      ratio: "16:9",
      crop: { x: 0, y: 0, width: 1, height: 1 },
      croppedPngBase64: valid16x9.toString("base64"),
    });
    expect(ok.exportedWidth).toBe(160);
    expect(ok.exportedHeight).toBe(90);
  });
});

describe("U-160: preflight missing placeholder_still & looped audio trimStart >= duration", () => {
  it("counts unavailable placeholder_still as missing (blocking skip-missing) and accepts looped audio with trimStart >= duration", async () => {
    const projectRoot = await makeE8("u160-preflight");

    // Import a valid 5s WAV audio file
    const importedAudio = await importProjectAudioAsset(projectRoot, {
      fileName: "loop-bgm.wav",
      contentBuffer: buildValidWav(5),
    });
    expect(importedAudio.ok).toBe(true);
    if (!importedAudio.ok) return;

    // Save sequence with:
    // 1) a single placeholder_still segment pointing to shot-001 (which has no still image file)
    // 2) two looped audio tracks with trimStartSeconds=12 > 5s duration (one with endSeconds=10, one without endSeconds)
    const saved = await writeSequenceTable(projectRoot, {
      usages: [
        {
          usageId: "u-still-missing",
          shotId: "shot-001",
          storyboardIds: ["分镜-01"],
          clipType: "placeholder_still",
          trimStartSeconds: 0,
          trimEndSeconds: 3,
        },
      ],
      audioTracksExtension: {
        tracks: [
          {
            id: "bgm-loop-bounded",
            kind: "bgm",
            relativePath: importedAudio.data.asset.relativePath,
            startSeconds: 0,
            endSeconds: 10,
            trimStartSeconds: 12,
            loop: true,
          },
          {
            id: "bgm-loop-unbounded",
            kind: "bgm",
            relativePath: importedAudio.data.asset.relativePath,
            startSeconds: 0,
            trimStartSeconds: 12,
            loop: true,
          },
        ],
      },
    });
    expect(saved.ok).toBe(true);

    const preflight = await runExportPreflight(projectRoot, {
      routes: ["ffmpeg-mp4"],
      missingStrategy: "skip-missing",
      skipFfmpegBinaryCheck: true,
    });
    expect(preflight.missingCount).toBe(1);
    expect(preflight.needsMissingStrategyChoice).toBe(true);
    expect(preflight.summary.stillCount).toBe(0);
    expect(preflight.canProceed).toBe(false);
    expect(preflight.blockers.some((b) => b.code === "export-no-playable-clips")).toBe(true);

    // Both looped audio tracks must be active with ZERO zero-duration warnings
    expect(preflight.audioSummary?.active).toBe(2);
    expect(preflight.audioWarnings?.some((w) => w.code === "preflight-audio-zero-duration")).toBe(false);
  });
});

describe("U-161 (Q4 Option 1): publish store tag comma escaping, bounded markdown scan & partial write rollback", () => {
  it("preserves commas, dunhao and backslashes in tags across write/read round-trip", async () => {
    const projectRoot = await makeProject("u161-tags");
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.tags = ["光影,质感", "短片，创作", "人物、场景", "short film", "path\\slash"];
    bundle.platforms.bilibili.tags = ["单条,逗号标签"];

    await writePublishWorkspace(projectRoot, bundle);
    const reread = await readPublishWorkspace(projectRoot);
    expect(reread.platforms.douyin.tags).toEqual(["光影,质感", "短片，创作", "人物、场景", "short film", "path\\slash"]);
    expect(reread.platforms.bilibili.tags).toEqual(["单条,逗号标签"]);
  });

  it("skips oversized >2MB markdown files and deep recursion during draftPublishBundleFromStep1To3", async () => {
    const projectRoot = await makeProject("u161-bounds");
    const step1Dir = path.join(projectRoot, "01_概念策划");
    await mkdir(step1Dir, { recursive: true });
    // Oversized 2.5MB file containing a sentinel token that must be skipped
    const hugePath = path.join(step1Dir, "huge.md");
    await writeFile(hugePath, `# HUGE_SENTINEL_SKIP\n${"x".repeat(2_600_000)}`, "utf8");
    // Deeply nested file beyond depth 5 that must be skipped
    const deepDir = path.join(step1Dir, "d1", "d2", "d3", "d4", "d5", "d6");
    await mkdir(deepDir, { recursive: true });
    await writeFile(path.join(deepDir, "too-deep.md"), "# DEEP_SENTINEL_SKIP\n", "utf8");

    const drafted = await draftPublishBundleFromStep1To3(projectRoot);
    expect(drafted.platforms.douyin.title).not.toContain("HUGE_SENTINEL_SKIP");
    expect(drafted.platforms.douyin.title).not.toContain("DEEP_SENTINEL_SKIP");
  });

  it("restores previously written files and reports clear failure state when mid-write fails", async () => {
    const projectRoot = await makeProject("u161-partial");
    const initial = createEmptyPublishBundle();
    initial.platforms.douyin.title = "原始安全标题";
    await writePublishWorkspace(projectRoot, initial);

    const publishDir = path.join(projectRoot, PUBLISH_DIR_NAME);
    const next = createEmptyPublishBundle();
    next.platforms.douyin.title = "半成品标题";
    const visited: string[] = [];
    await expect(
      writePublishWorkspace(projectRoot, next, {
        beforeWriteFile: (fileName) => {
          visited.push(fileName);
          if (fileName === PUBLISH_MARKDOWN_FILES.bodies) {
            throw new Error("simulated disk full");
          }
        },
      }),
    ).rejects.toThrow(PUBLISH_MARKDOWN_FILES.bodies);

    // 00_发布总表.md and 01_标题.md were written before failure on 02_简介正文.md and rolled back
    expect(visited).toContain(PUBLISH_MARKDOWN_FILES.titles);
    const titlesContent = await readFile(path.join(publishDir, PUBLISH_MARKDOWN_FILES.titles), "utf8");
    expect(titlesContent).toContain("原始安全标题");
    expect(titlesContent).not.toContain("半成品标题");
  });
});
