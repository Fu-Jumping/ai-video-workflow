// Wave C2c 回归测试：U-075（封面裁切与纯节点解码器防炸弹/截断校验）、U-076（dedupe 严检/调色板/真感知 dHash 与 crop 回退）、
// U-077（verifyNoSymlinkInsideRoot 权限报错阻断/原始路径与魔数收紧/cleanOrphanReferences 目录边界）、
// U-078（assign 同锁/多用途/缺镜头阻断与 relink 同步元数据/清旧裁切/歧义阻断）、U-079（asset-cache TTL/容量上限/原型键/软链拦截）。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalMediaObjectId, readMediaRecord, type MediaIdentity } from "cranefilm/lib/media-records";

import {
  libtvAssetCachePath,
  libtvOrderContractsPath,
  referencesIndexPath,
} from "../src/service/persist/avw-paths.js";
import {
  CoverCropError,
  decodePngPixels,
  exportCroppedCover,
  listCoverCandidateImages,
  renderCleanCoverPng,
} from "../src/service/publish/cover-crop.js";
import {
  decodeJpegPixels,
  decodeWebpPixels,
  MAX_DECODE_DIMENSION,
  MAX_DECODE_PIXELS,
  parseMultiFormatDimensions,
} from "../src/service/publish/image-codecs.js";
import { assignReferenceToTarget } from "../src/service/references/assign.js";
import {
  checkOfflineAssetCacheHits,
  CorruptAssetCacheError,
  DEFAULT_ASSET_CACHE_TTL_MS,
  lookupAssetCacheEntry,
  MAX_ASSET_CACHE_ENTRIES,
  MAX_CORRUPT_BACKUPS,
  MAX_ORDER_CONTRACT_SNAPSHOTS,
  recordUploadedAssetCache,
  saveOrderContractSnapshot,
} from "../src/service/references/asset-cache.js";
import { cropReferenceImage } from "../src/service/references/crop.js";
import {
  dHashHammingDistance,
  findSimilarReferences,
  inspectImageBuffer,
} from "../src/service/references/dedupe.js";
import {
  cleanOrphanReferences,
  importReferenceAsset,
  readReferencesIndex,
} from "../src/service/references/library.js";
import {
  relinkMissingReferencesFromFolder,
  relinkSingleReference,
} from "../src/service/references/relink.js";
import {
  hasValidMediaMagicForExtension,
  SafeMediaRefError,
  validateRawRelativeMediaPath,
  verifyNoSymlinkInsideRoot,
} from "../src/service/references/safe-media-ref.js";
import { createE8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const symlinksToClean: string[] = [];

async function makeTempDir(prefix = "avw-p1-img-refs-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir"): Promise<boolean> {
  try {
    await symlink(target, linkPath, type === "dir" && process.platform === "win32" ? "junction" : type);
    symlinksToClean.push(linkPath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const linkPath of symlinksToClean.splice(0).reverse()) {
    await rm(linkPath, { recursive: false, force: true }).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/* ---------------- Binary Fixture Helpers (100% synthetic, zero external files) ---------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function buildDuplicateIhdrPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function build24ByteFakePng(width = 8, height = 8): Buffer {
  const buf = Buffer.alloc(24);
  PNG_SIG.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildPalettePng(width = 4, height = 4): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // indexed palette
  const plte = Buffer.from([
    20, 40, 80,
    220, 180, 90,
  ]);
  const raw = Buffer.alloc(height * (1 + width), 0);
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + width)] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[y * (1 + width) + 1 + x] = x < width / 2 ? 0 : 1;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function build16BitPng(width = 4, height = 4): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 16;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 6), 0);
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

class MsbBitWriter {
  private readonly out: number[] = [];
  private cur = 0;
  private count = 0;

  writeBits(val: number, n: number): void {
    for (let i = n - 1; i >= 0; i -= 1) {
      this.cur = (this.cur << 1) | ((val >>> i) & 1);
      this.count += 1;
      if (this.count === 8) {
        this.out.push(this.cur);
        if (this.cur === 0xff) this.out.push(0x00);
        this.cur = 0;
        this.count = 0;
      }
    }
  }

  toBuffer(): Buffer {
    if (this.count > 0) {
      const padded = (this.cur << (8 - this.count)) | ((1 << (8 - this.count)) - 1);
      this.out.push(padded);
      if (padded === 0xff) this.out.push(0x00);
    }
    return Buffer.from(this.out);
  }
}

/** 构造 16x8 最小合法基线灰度 JPEG（左右 2 个 8x8 块，可控 DC 亮度差，兼容纯节点解码器）。 */
function buildBaselineGradientJpeg(
  leftDc: number,
  rightDc: number,
  options: { app1PayloadBytes?: number; truncateScan?: boolean } = {},
): Buffer {
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 16)]);
  // DC Huffman: 0 -> dcLen=0; 10 -> dcLen=5 (diff magnitude 16..31 or -31..-16)
  const dhtDc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x15, 0x00, 0x01, 0x01]),
    Buffer.alloc(14, 0),
    Buffer.from([0x00, 0x05]),
  ]);
  // AC Huffman: 0 -> EOB (0x00)
  const dhtAc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x10, 0x01]),
    Buffer.alloc(15, 0),
    Buffer.from([0x00]),
  ]);
  const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 8, 0x00, 0x08, 0x00, 0x10, 1, 1, 0x11, 0]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0x00, 0x00, 0x3f, 0x00]);

  const appSegments: Buffer[] = [];
  let remainingApp1 = options.app1PayloadBytes ?? 0;
  while (remainingApp1 > 0) {
    const chunkPayload = Math.min(remainingApp1, 60_000);
    const segLen = chunkPayload + 2;
    const hdr = Buffer.from([0xff, 0xe1, (segLen >>> 8) & 0xff, segLen & 0xff]);
    appSegments.push(Buffer.concat([hdr, Buffer.alloc(chunkPayload, 0x41)]));
    remainingApp1 -= chunkPayload;
  }

  let scanData: Buffer = Buffer.alloc(0);
  if (!options.truncateScan) {
    const bw = new MsbBitWriter();
    const writeDcAndEob = (diff: number) => {
      if (diff === 0) {
        bw.writeBits(0, 1);
      } else {
        bw.writeBits(0b10, 2);
        const abs = Math.abs(diff);
        bw.writeBits(diff > 0 ? abs : 31 - abs, 5);
      }
      bw.writeBits(0, 1); // AC EOB
    };
    writeDcAndEob(leftDc);
    writeDcAndEob(rightDc - leftDc);
    scanData = bw.toBuffer();
  }

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...appSegments,
    dqt,
    dhtDc,
    dhtAc,
    sof0,
    sos,
    scanData,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function buildMcuBombJpeg(): Buffer {
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  const dhtDc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x00, 0x01]),
    Buffer.alloc(15, 0),
    Buffer.from([0x00]),
  ]);
  const dhtAc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x10, 0x01]),
    Buffer.alloc(15, 0),
    Buffer.from([0x00]),
  ]);
  // 3 components each with h=4, v=4 => 3 * 16 = 48 blocks/MCU (> ITU-T T.81 §A.2.3 limit 10)
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11,
    8, 0x00, 0x20, 0x00, 0x20,
    3,
    1, 0x44, 0,
    2, 0x44, 0,
    3, 0x44, 0,
  ]);
  // Complete 3-component interleaved SOS so decoder reaches blocksPerMcu > 10 guard
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x0c,
    3,
    1, 0x00,
    2, 0x00,
    3, 0x00,
    0x00, 0x3f, 0x00,
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), dqt, dhtDc, dhtAc, sof0, sos, Buffer.from([0x00, 0xff, 0xd9])]);
}

class LsbBitWriter {
  private readonly bytes: number[] = [];
  private acc = 0;
  private bits = 0;

  writeBits(val: number, n: number): void {
    for (let i = 0; i < n; i += 1) {
      this.acc |= ((val >>> i) & 1) << this.bits;
      this.bits += 1;
      if (this.bits === 8) {
        this.bytes.push(this.acc & 0xff);
        this.acc = 0;
        this.bits = 0;
      }
    }
  }

  writeSimple1Huffman(symbol: number): void {
    this.writeBits(1, 1); // isSimple
    this.writeBits(0, 1); // numSymbols = 1
    this.writeBits(1, 1); // 8-bit first symbol
    this.writeBits(symbol & 0xff, 8);
  }

  writeSimple2Huffman(sym0: number, sym1: number): void {
    this.writeBits(1, 1); // isSimple
    this.writeBits(1, 1); // numSymbols = 2
    this.writeBits(1, 1); // 8-bit first symbol
    this.writeBits(sym0 & 0xff, 8);
    this.writeBits(sym1 & 0xff, 8);
  }

  toBuffer(): Buffer {
    if (this.bits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

function buildRiffWebp(chunks: Array<{ id: string; payload: Buffer }>): Buffer {
  const parts: Buffer[] = [Buffer.from("WEBP", "ascii")];
  for (const chunk of chunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(chunk.id, 0, 4, "ascii");
    hdr.writeUInt32LE(chunk.payload.length, 4);
    parts.push(hdr, chunk.payload);
    if ((chunk.payload.length & 1) === 1) parts.push(Buffer.from([0]));
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function buildVp8lWebp(width: number, height: number, writeBody: (w: LsbBitWriter) => void): Buffer {
  const w = new LsbBitWriter();
  w.writeBits(0x2f, 8);
  w.writeBits(width - 1, 14);
  w.writeBits(height - 1, 14);
  w.writeBits(0, 1); // alphaIsUsed
  w.writeBits(0, 3); // version
  writeBody(w);
  return buildRiffWebp([{ id: "VP8L", payload: w.toBuffer() }]);
}

function buildGradientVp8lWebp(lowG: number, highG: number, inverted = false): Buffer {
  const width = 16;
  const height = 8;
  return buildVp8lWebp(width, height, (w) => {
    w.writeBits(0, 1); // no transforms
    w.writeBits(0, 1); // no color cache
    w.writeBits(0, 1); // no huffman meta
    w.writeSimple2Huffman(lowG, highG); // green
    w.writeSimple1Huffman(0); // red
    w.writeSimple1Huffman(0); // blue
    w.writeSimple1Huffman(255); // alpha
    w.writeSimple1Huffman(0); // dist
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const rightHalf = x >= width / 2;
        w.writeBits(inverted ? (rightHalf ? 0 : 1) : (rightHalf ? 1 : 0), 1);
      }
    }
  });
}

function buildVp8lExcessHuffGroupsWebp(): Buffer {
  return buildVp8lWebp(4, 4, (w) => {
    w.writeBits(0, 1); // no transforms
    w.writeBits(0, 1); // no color cache
    w.writeBits(1, 1); // has huffman meta
    w.writeBits(0, 3); // huffMetaBits = 2 => 1x1 meta image
    // Recursive 1x1 meta image:
    w.writeBits(0, 1); // sub-image no color cache
    w.writeSimple1Huffman(16); // green = 16
    w.writeSimple1Huffman(5); // red = 5 => metaGroup = (5 << 8) | 16 = 1296 => numHuffGroups = 1297 > 1024
    w.writeSimple1Huffman(0); // blue
    w.writeSimple1Huffman(255); // alpha
    w.writeSimple1Huffman(0); // dist
  });
}

function buildMinimal26ByteVp8l(): Buffer {
  const payload = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00, 0x00]); // 1x1 VP8L header (5B) + 1B body
  const buf = buildRiffWebp([{ id: "VP8L", payload }]);
  expect(buf.length).toBe(26);
  return buf;
}

function buildTruncatedWebpChunk(): Buffer {
  const buf = Buffer.alloc(28, 0);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(520, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(500, 16); // claims 500 bytes when only 8 bytes remain
  buf[20] = 0x2f;
  return buf;
}

function buildTruncatedVp8LossyWebp(): Buffer {
  // Valid VP8 keyframe header (64x64 => 16 macroblocks), firstPartSize=4, truncated payload (16B total).
  const payload = Buffer.from([
    0x90, 0x00, 0x00, // keyframe=0, version=0, show=1, firstPartSize=4
    0x9d, 0x01, 0x2a, // VP8 start code
    0x40, 0x00, // width = 64
    0x40, 0x00, // height = 64
    0x00, 0x00, 0x00, 0x00, // 4 bytes partition 0 (far too short for 16 MBs)
    0x00, 0x00, // 2 bytes token partition
  ]);
  return buildRiffWebp([{ id: "VP8 ", payload }]);
}

/* ============================================================================
 * Tests
 * ============================================================================ */

describe("U-075: 封面裁切与纯节点图像解码器安全上限与截断校验", () => {
  it("统一解码上限为 6144 / 25M，拒绝重复 IHDR 的 PNG 与 >32MB 封面源图", async () => {
    expect(MAX_DECODE_DIMENSION).toBe(6144);
    expect(MAX_DECODE_PIXELS).toBe(25_000_000);
    expect(() => decodePngPixels(buildDuplicateIhdrPng())).toThrow(/重复.*IHDR/u);

    const projectRoot = await makeTempDir("avw-u075-cover-");
    const coverDir = path.join(projectRoot, "07_发布物料", "封面素材");
    await mkdir(coverDir, { recursive: true });
    const hugeFile = path.join(coverDir, "oversized.png");
    const fh = await open(hugeFile, "w");
    try {
      await fh.truncate(32 * 1024 * 1024 + 1);
    } finally {
      await fh.close();
    }

    let caught: unknown = null;
    try {
      await exportCroppedCover({
        projectRoot,
        sourceRelPath: "07_发布物料/封面素材/oversized.png",
        ratio: "16:9",
        crop: { x: 0, y: 0, width: 16, height: 9 },
      });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CoverCropError);
    expect((caught as CoverCropError).code).toBe("cover-crop-invalid-image");
  });

  it("listCoverCandidateImages 仅读文件头切片（含 70KB EXIF 的 JPEG 也能经 256KB 回退解析宽高）", async () => {
    const projectRoot = await makeTempDir("avw-u075-scan-");
    const coverDir = path.join(projectRoot, "07_发布物料", "封面素材");
    await mkdir(coverDir, { recursive: true });

    // 写入 2MB 稀疏 PNG（头部为合法 16x16 PNG，尾部填充零，仅靠文件头切片即可识别）
    const pngPath = path.join(coverDir, "header-only-sparse.png");
    const validPng = renderCleanCoverPng(16, 16, [40, 80, 120]);
    const fh = await open(pngPath, "w");
    try {
      await fh.write(validPng, 0, validPng.length, 0);
      await fh.truncate(2 * 1024 * 1024);
    } finally {
      await fh.close();
    }

    // 写入含 ~72KB APP1 块的 JPEG（超过首读 64KB，命中 256KB 受限重试路径）
    const jpegWithLargeExif = buildBaselineGradientJpeg(0, 20, { app1PayloadBytes: 72_000 });
    await writeFile(path.join(coverDir, "large-exif.jpg"), jpegWithLargeExif);

    const candidates = await listCoverCandidateImages(projectRoot);
    const pngCand = candidates.find((c) => c.label === "header-only-sparse.png");
    const jpgCand = candidates.find((c) => c.label === "large-exif.jpg");
    expect(pngCand).toMatchObject({ width: 16, height: 16, format: "png" });
    expect(jpgCand).toMatchObject({ width: 16, height: 8, format: "jpeg" });
  });

  it("拒绝 MCU 块超限 JPEG、提前 EOI 截断 JPEG、>1024 霍夫曼组 VP8L、截断 WebP chunk 与截断 VP8 帧", () => {
    expect(() => decodeJpegPixels(buildMcuBombJpeg())).toThrow(/MCU.*48 > 10/u);
    expect(() => decodeJpegPixels(buildBaselineGradientJpeg(0, 20, { truncateScan: true }))).toThrow(/EOI|截断/u);
    expect(() => decodeWebpPixels(buildVp8lExcessHuffGroupsWebp())).toThrow(/霍夫曼分组数量超出安全上限/u);
    expect(() => decodeWebpPixels(buildTruncatedWebpChunk())).toThrow(/数据块截断损坏/u);
    expect(() => decodeWebpPixels(buildTruncatedVp8LossyWebp())).toThrow(/截断损坏/u);
  });
});

describe("U-076: dedupe 严格 PNG 验真、调色板/16位 PNG 裁切、JPEG/WebP 真实感知 dHash 与 26B VP8L", () => {
  it("24 字节伪造 PNG 在 inspectImageBuffer、importReferenceAsset 与 cropReferenceImage(croppedPngBase64) 全链路被拒绝", async () => {
    const fakePng = build24ByteFakePng(8, 8);
    expect(() => inspectImageBuffer(fakePng)).toThrow();

    const projectRoot = await makeTempDir("avw-u076-fake-png-");
    const importedFake = await importReferenceAsset(projectRoot, {
      bytesBase64: fakePng.toString("base64"),
      fileName: "fake24.png",
    });
    expect(importedFake.ok).toBe(false);
    if (!importedFake.ok) expect(importedFake.code).toBe("invalid-media-format");

    const realJpg = buildBaselineGradientJpeg(0, 25);
    const importedJpg = await importReferenceAsset(projectRoot, {
      bytesBase64: realJpg.toString("base64"),
      fileName: "valid.jpg",
    });
    expect(importedJpg.ok).toBe(true);
    if (!importedJpg.ok) return;

    const fakeCrop = await cropReferenceImage(projectRoot, {
      referenceId: importedJpg.item.id,
      rect: { x: 0, y: 0, width: 8, height: 8 },
      croppedPngBase64: fakePng.toString("base64"),
    });
    expect(fakeCrop.ok).toBe(false);
    if (!fakeCrop.ok) expect(fakeCrop.code).toBe("invalid-media-format");
  });

  it("索引调色板 PNG 支持导入与直接裁切；16 位 PNG 无 croppedPngBase64 报 invalid-media-format，提供合法 croppedPngBase64 时回退成功", async () => {
    const projectRoot = await makeTempDir("avw-u076-palette-16bit-");

    const paletteImport = await importReferenceAsset(projectRoot, {
      bytesBase64: buildPalettePng(4, 4).toString("base64"),
      fileName: "palette.png",
    });
    expect(paletteImport.ok).toBe(true);
    if (!paletteImport.ok) return;

    const paletteCrop = await cropReferenceImage(projectRoot, {
      referenceId: paletteImport.item.id,
      rect: { x: 0, y: 0, width: 2, height: 2 },
    });
    expect(paletteCrop.ok).toBe(true);

    const png16Import = await importReferenceAsset(projectRoot, {
      bytesBase64: build16BitPng(4, 4).toString("base64"),
      fileName: "hdr16.png",
    });
    expect(png16Import.ok).toBe(true);
    if (!png16Import.ok) return;

    const cropWithoutFallback = await cropReferenceImage(projectRoot, {
      referenceId: png16Import.item.id,
      rect: { x: 0, y: 0, width: 2, height: 2 },
    });
    expect(cropWithoutFallback.ok).toBe(false);
    if (!cropWithoutFallback.ok) expect(cropWithoutFallback.code).toBe("invalid-media-format");

    const fallbackPng = renderCleanCoverPng(2, 2, [100, 150, 200]);
    const cropWithFallback = await cropReferenceImage(projectRoot, {
      referenceId: png16Import.item.id,
      rect: { x: 0, y: 0, width: 2, height: 2 },
      croppedPngBase64: fallbackPng.toString("base64"),
    });
    expect(cropWithFallback.ok).toBe(true);
  });

  it("JPEG 与 WebP VP8L 计算真实像素感知 dHash 命中 findSimilarReferences；26B 最小 VP8L 正确解析尺寸", async () => {
    expect(parseMultiFormatDimensions(buildMinimal26ByteVp8l())).toEqual({
      width: 1,
      height: 1,
      format: "webp",
    });

    const jpg1 = inspectImageBuffer(buildBaselineGradientJpeg(0, 25));
    const jpg2 = inspectImageBuffer(buildBaselineGradientJpeg(0, 27));
    const jpgInverted = inspectImageBuffer(buildBaselineGradientJpeg(25, 0));
    expect(jpg1.sha256).not.toBe(jpg2.sha256);
    expect(dHashHammingDistance(jpg1.dHash, jpg2.dHash)).toBeLessThanOrEqual(4);
    expect(dHashHammingDistance(jpg1.dHash, jpgInverted.dHash)).toBeGreaterThan(4);

    const webp1 = inspectImageBuffer(buildGradientVp8lWebp(40, 220, false));
    const webp2 = inspectImageBuffer(buildGradientVp8lWebp(42, 222, false));
    const webpInverted = inspectImageBuffer(buildGradientVp8lWebp(40, 220, true));
    expect(webp1.sha256).not.toBe(webp2.sha256);
    expect(dHashHammingDistance(webp1.dHash, webp2.dHash)).toBeLessThanOrEqual(4);
    expect(dHashHammingDistance(webp1.dHash, webpInverted.dHash)).toBeGreaterThan(4);

    const projectRoot = await makeTempDir("avw-u076-similar-");
    const impJpg = await importReferenceAsset(projectRoot, {
      bytesBase64: buildBaselineGradientJpeg(0, 25).toString("base64"),
      fileName: "grad1.jpg",
    });
    const impWebp = await importReferenceAsset(projectRoot, {
      bytesBase64: buildGradientVp8lWebp(40, 220, false).toString("base64"),
      fileName: "grad1.webp",
    });
    expect(impJpg.ok && impWebp.ok).toBe(true);
    const index = await readReferencesIndex(projectRoot);
    const jpgHits = findSimilarReferences(jpg2.dHash, index.items, 4);
    expect(jpgHits.some((h) => h.fileName === "grad1.jpg")).toBe(true);
    const webpHits = findSimilarReferences(webp2.dHash, index.items, 4);
    expect(webpHits.some((h) => h.fileName === "grad1.webp")).toBe(true);
  });
});

describe("U-077: safe-media-ref 权限报错阻断/控制字符与保留名/容器魔数，以及 cleanOrphanReferences 目录边界", () => {
  it("verifyNoSymlinkInsideRoot(allowMissing: true) 遇到 lstat EACCES/EPERM 时返回 invalid 而非误判 ok: true", async () => {
    const projectRoot = await makeTempDir("avw-u077-eacces-");
    const lockedTarget = path.join(projectRoot, "locked-dir", "child.png");
    const blockedSegment = path.join(projectRoot, "locked-dir");

    vi.resetModules();
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        lstat: async (p: Parameters<typeof actual.lstat>[0], opts?: Parameters<typeof actual.lstat>[1]) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(blockedSegment).toLowerCase()) {
            const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          }
          return actual.lstat(p, opts);
        },
      };
    });

    try {
      const mockedMod = await import("../src/service/references/safe-media-ref.js");
      const res = await mockedMod.verifyNoSymlinkInsideRoot(projectRoot, lockedTarget, { allowMissing: true });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("invalid");
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }

    // 非 mock 环境下：普通文件充当父目录返回 type-mismatch，正常缺失路径配合 allowMissing 返回 ok: true
    const regularFile = path.join(projectRoot, "file-not-dir");
    await writeFile(regularFile, "x", "utf8");
    const notDir = await verifyNoSymlinkInsideRoot(projectRoot, path.join(regularFile, "sub.png"), { allowMissing: true });
    expect(notDir.ok).toBe(false);
    if (!notDir.ok) expect(notDir.reason).toBe("type-mismatch");

    const okMissing = await verifyNoSymlinkInsideRoot(projectRoot, path.join(projectRoot, "future", "new.png"), {
      allowMissing: true,
    });
    expect(okMissing.ok).toBe(true);
  });

  it("validateRawRelativeMediaPath 在 trim 前阻断控制字符并拦截 Windows 保留设备名；魔数收紧拒绝伪造 .mov/.mp4", () => {
    for (const badPath of [
      "\nassets/a.png",
      "assets/a.png\r",
      "\tassets/a.png",
      "assets/CON.png",
      "assets/nul.mp4",
      "assets/COM1/a.png",
      "assets/lpt9.jpg",
    ]) {
      expect(() => validateRawRelativeMediaPath(badPath)).toThrow(SafeMediaRefError);
    }

    const makeAtom = (size: number, atom: string) => {
      const b = Buffer.alloc(16, 0);
      b.writeUInt32BE(size, 0);
      b.write(atom, 4, "ascii");
      return b;
    };

    expect(hasValidMediaMagicForExtension(makeAtom(16, "free"), ".mov")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(16, "skip"), ".mov")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(16, "wide"), ".mov")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(4, "ftyp"), ".mp4")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(4, "moov"), ".mov")).toBe(false);

    expect(hasValidMediaMagicForExtension(makeAtom(20, "ftyp"), ".mp4")).toBe(true);
    expect(hasValidMediaMagicForExtension(makeAtom(0, "ftyp"), ".mp4")).toBe(true);
    expect(hasValidMediaMagicForExtension(makeAtom(24, "moov"), ".mov")).toBe(true);
    expect(hasValidMediaMagicForExtension(makeAtom(24, "mdat"), ".mov")).toBe(true);
  });

  it("cleanOrphanReferences(includeUnreferencedItems) 绝不回收库外项目文件，仅解绑其索引并正常回收库内孤图", async () => {
    const projectRoot = await makeTempDir("avw-u077-clean-bounds-");
    const outsideRel = "02_世界设定/hero.png";
    const outsideAbs = path.join(projectRoot, "02_世界设定", "hero.png");
    await mkdir(path.dirname(outsideAbs), { recursive: true });
    const pngOutside = renderCleanCoverPng(8, 8, [10, 200, 30]);
    await writeFile(outsideAbs, pngOutside);

    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: renderCleanCoverPng(8, 8, [200, 30, 10]).toString("base64"),
      fileName: "in-lib.png",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const indexPath = referencesIndexPath(projectRoot);
    const index = await readReferencesIndex(projectRoot);
    index.items.push({
      ...index.items[0]!,
      id: "ref_outside_setting",
      fileName: "hero.png",
      relativePath: outsideRel,
      sha256: createHash("sha256").update(pngOutside).digest("hex"),
      usages: [],
    });
    await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");

    const cleaned = await cleanOrphanReferences(projectRoot, {
      confirmed: true,
      includeUnreferencedItems: true,
    });
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) return;

    // 库外文件仍在磁盘完整保留，仅解绑索引并列入 unlinkedOutsideLibrary
    expect(existsSync(outsideAbs)).toBe(true);
    expect(cleaned.unlinkedOutsideLibrary).toEqual([outsideRel]);
    // 库内未引用原图被正常移入回收站
    expect(cleaned.trashed.map((t) => t.relativePath)).toEqual([imported.item.relativePath]);
    expect(existsSync(path.join(projectRoot, imported.item.relativePath))).toBe(false);

    const afterIndex = await readReferencesIndex(projectRoot);
    expect(afterIndex.items).toEqual([]);
  });
});

describe("U-078: assign 多用途保留/缺失镜头阻断 与 relink 元数据同步/清旧裁切/同名歧义拦截", () => {
  it("同参考图先后指派为同镜头首帧与尾帧时保留两条用途；缺失镜头拒绝写入；非法 targetId/slotIndex 被拦截", async () => {
    const fixture = await createE8Fixture("u078-assign");
    tempDirs.push(fixture.tempRoot);
    const root = fixture.projectRoot;

    const imp = await importReferenceAsset(root, {
      bytesBase64: renderCleanCoverPng(8, 8, [30, 60, 90]).toString("base64"),
      fileName: "kf.png",
    });
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;

    const kf1 = await assignReferenceToTarget(root, {
      referenceId: imp.item.id,
      targetType: "keyframe",
      shotId: "镜头-001",
      purpose: "首帧",
    });
    expect(kf1.ok).toBe(true);

    const kf2 = await assignReferenceToTarget(root, {
      referenceId: imp.item.id,
      targetType: "keyframe",
      shotId: "镜头-001",
      purpose: "尾帧",
    });
    expect(kf2.ok).toBe(true);
    if (kf2.ok) {
      const canonicalShot001 = canonicalMediaObjectId("镜头-001");
      const purposes = kf2.item.usages
        .filter((u) => u.targetType === "keyframe" && u.targetId === canonicalShot001)
        .map((u) => u.purpose)
        .sort();
      expect(purposes).toEqual(["尾帧", "首帧"]);
    }

    // 缺失镜头必须阻断并返回 shot-not-found，且零写盘
    const missingShot = await assignReferenceToTarget(root, {
      referenceId: imp.item.id,
      targetType: "keyframe",
      shotId: "镜头-999",
      purpose: "首帧",
    });
    expect(missingShot.ok).toBe(false);
    if (!missingShot.ok) expect(missingShot.code).toBe("shot-not-found");
    const ghostIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-999", purpose: "首帧" };
    expect(await readMediaRecord(root, ghostIdentity)).toBeUndefined();

    // 非法 targetId 与非正整数 slotIndex 被拒绝
    const emptyTarget = await assignReferenceToTarget(root, {
      referenceId: imp.item.id,
      targetType: "shot",
      targetId: "   ",
    });
    expect(emptyTarget.ok).toBe(false);
    if (!emptyTarget.ok) expect(emptyTarget.code).toBe("invalid-assign-target");

    const badSlot = await assignReferenceToTarget(root, {
      referenceId: imp.item.id,
      targetType: "shot",
      targetId: "镜头-001",
      slotIndex: 0,
    });
    expect(badSlot.ok).toBe(false);
    if (!badSlot.ok) expect(badSlot.code).toBe("invalid-slot-index");
  });

  it("单条与批量重连替换为新图时同步 mimeType/sizeBytes、清空旧 crops、保留 mountedSha256、使用 8 位哈希尾缀；同名异图目录触发歧义拦截", async () => {
    const projectRoot = await makeTempDir("avw-u078-relink-");
    const pngA = renderCleanCoverPng(10, 10, [10, 20, 30]);
    const jpgB = buildBaselineGradientJpeg(0, 25);
    const pngC = renderCleanCoverPng(10, 10, [200, 100, 50]);

    const imp = await importReferenceAsset(projectRoot, {
      bytesBase64: pngA.toString("base64"),
      fileName: "01.png",
    });
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;

    const cropped = await cropReferenceImage(projectRoot, {
      referenceId: imp.item.id,
      rect: { x: 1, y: 1, width: 4, height: 4 },
    });
    expect(cropped.ok).toBe(true);
    if (!cropped.ok) return;

    const assigned = await assignReferenceToTarget(projectRoot, {
      referenceId: imp.item.id,
      cropId: cropped.crop.id,
      targetType: "shot",
      targetId: "镜头-001",
      slotIndex: 1,
    });
    expect(assigned.ok).toBe(true);
    const lockedSha = cropped.crop.sha256;

    // 1) 单条重连替换为不同格式新图（PNG -> JPEG）
    const single = await relinkSingleReference(projectRoot, {
      referenceId: imp.item.id,
      bytesBase64: jpgB.toString("base64"),
      fileName: "01.png",
    });
    expect(single.ok).toBe(true);
    if (!single.ok) return;
    const expectedJpgSha = createHash("sha256").update(jpgB).digest("hex");
    expect(single.item.mime).toBe("image/jpeg");
    expect(single.item.mimeType).toBe("image/jpeg");
    expect(single.item.bytes).toBe(jpgB.length);
    expect(single.item.sizeBytes).toBe(jpgB.length);
    expect(single.item.crops).toEqual([]);
    expect(single.item.usages[0]?.mountedSha256).toBe(lockedSha);
    expect(single.item.relativePath).toMatch(new RegExp(`_${expectedJpgSha.slice(0, 8)}\\.jpg$`, "u"));
    expect(single.item.relativePath).not.toMatch(/_[0-9a-f]{6,8}_[0-9a-f]{6,8}\./iu);

    // 2) 模拟丢失后，在含两张不同内容同名 01.png 的目录批量重连 -> 拒绝盲配并报告 ambiguousIds
    await rm(path.join(projectRoot, single.item.relativePath), { force: true });
    const ambigDir = await makeTempDir("avw-u078-ambig-");
    await mkdir(path.join(ambigDir, "a"), { recursive: true });
    await mkdir(path.join(ambigDir, "b"), { recursive: true });
    await writeFile(path.join(ambigDir, "a", "01.png"), pngA);
    await writeFile(path.join(ambigDir, "b", "01.png"), pngC);

    const ambigRes = await relinkMissingReferencesFromFolder(projectRoot, ambigDir);
    expect(ambigRes.ok).toBe(true);
    if (ambigRes.ok) {
      expect(ambigRes.relinkedCount).toBe(0);
      expect(ambigRes.stillMissingIds).toContain(imp.item.id);
      expect(ambigRes.ambiguousIds).toContain(imp.item.id);
    }

    // 3) 唯一文件名回退目录（pngC 与当前 sha 不同）-> 同步 mimeType/sizeBytes 且文件名切到 pngC 的 8 位哈希尾缀
    const uniqueDir = await makeTempDir("avw-u078-unique-");
    await writeFile(path.join(uniqueDir, "01.png"), pngC);
    const batchOk = await relinkMissingReferencesFromFolder(projectRoot, uniqueDir);
    expect(batchOk.ok).toBe(true);
    if (batchOk.ok) {
      expect(batchOk.relinkedCount).toBe(1);
      expect(batchOk.ambiguousIds).toBeUndefined();
    }
    const finalIndex = await readReferencesIndex(projectRoot);
    const finalItem = finalIndex.items[0]!;
    const expectedPngCSha = createHash("sha256").update(pngC).digest("hex");
    expect(finalItem.mime).toBe("image/png");
    expect(finalItem.mimeType).toBe("image/png");
    expect(finalItem.bytes).toBe(pngC.length);
    expect(finalItem.sizeBytes).toBe(pngC.length);
    expect(finalItem.crops).toEqual([]);
    expect(finalItem.usages[0]?.mountedSha256).toBe(lockedSha);
    expect(finalItem.relativePath).toMatch(new RegExp(`_${expectedPngCSha.slice(0, 8)}\\.png$`, "u"));
  });
});

describe("U-079: asset-cache TTL 过期、容量上限裁剪、损坏备份上限、原型键防护与软链阻断", () => {
  it("过期缓存条目只读返回未命中且不写盘；超上限写入自动裁剪保留最新条目", async () => {
    const projectRoot = await makeTempDir("avw-u079-ttl-cap-");
    const cacheFile = libtvAssetCachePath(projectRoot);
    await mkdir(path.dirname(cacheFile), { recursive: true });

    const nowMs = Date.now();
    const expiredIso = new Date(nowMs - DEFAULT_ASSET_CACHE_TTL_MS - 60_000).toISOString();
    const freshIso = new Date(nowMs - 60_000).toISOString();
    const expiredSha = "1".repeat(64);
    const freshSha = "2".repeat(64);

    // 预置 1 条过期 + MAX_ASSET_CACHE_ENTRIES + 5 条未过期条目（含时间梯度）
    const seededEntries: Record<string, unknown> = {
      [`${expiredSha}:mock`]: {
        cacheKey: `${expiredSha}:mock`,
        localSha256: expiredSha,
        platform: "mock",
        remoteAssetId: "remote-expired",
        updatedAt: expiredIso,
      },
      [`${freshSha}:mock`]: {
        cacheKey: `${freshSha}:mock`,
        localSha256: freshSha,
        platform: "mock",
        remoteAssetId: "remote-fresh",
        updatedAt: freshIso,
      },
    };
    for (let i = 0; i < MAX_ASSET_CACHE_ENTRIES + 5; i += 1) {
      const sha = i.toString(16).padStart(64, "a");
      seededEntries[`${sha}:mock`] = {
        cacheKey: `${sha}:mock`,
        localSha256: sha,
        platform: "mock",
        remoteAssetId: `remote-${i}`,
        updatedAt: new Date(nowMs - (MAX_ASSET_CACHE_ENTRIES + 10 - i) * 1000).toISOString(),
      };
    }
    const rawBefore = `${JSON.stringify({ version: 1, entries: seededEntries, updatedAt: freshIso }, null, 2)}\n`;
    await writeFile(cacheFile, rawBefore, "utf8");

    // 1) 过期条目返回 null / cached: false，且只读查表零写盘
    expect(await lookupAssetCacheEntry(projectRoot, expiredSha, "mock", { nowMs })).toBeNull();
    const offlineCheck = await checkOfflineAssetCacheHits(
      projectRoot,
      [
        { sha256: expiredSha, path: "assets/expired.png" },
        { sha256: freshSha, path: "assets/fresh.png" },
      ],
      "mock",
      { nowMs },
    );
    expect(offlineCheck.cachedCount).toBe(1);
    expect(offlineCheck.missingCount).toBe(1);
    expect(offlineCheck.hits[0]?.cached).toBe(false);
    expect(offlineCheck.hits[1]?.cached).toBe(true);
    expect(await readFile(cacheFile, "utf8")).toBe(rawBefore);

    // 2) 新增记录时触发淘汰过期 + 按容量上限裁剪至 <= MAX_ASSET_CACHE_ENTRIES
    const newestSha = "f".repeat(64);
    await recordUploadedAssetCache(projectRoot, {
      localSha256: newestSha,
      platform: "mock",
      remoteAssetId: "remote-newest",
    });
    const afterCache = JSON.parse(await readFile(cacheFile, "utf8")) as {
      entries: Record<string, { remoteAssetId: string }>;
    };
    expect(Object.keys(afterCache.entries).length).toBeLessThanOrEqual(MAX_ASSET_CACHE_ENTRIES);
    expect(afterCache.entries[`${newestSha}:mock`]?.remoteAssetId).toBe("remote-newest");
    expect(afterCache.entries[`${expiredSha}:mock`]).toBeUndefined();

    // 3) order-contracts.json 超过 MAX_ORDER_CONTRACT_SNAPSHOTS 时自动裁剪保留最新
    const contractsFile = libtvOrderContractsPath(projectRoot);
    const seededContracts: Record<string, unknown> = {};
    for (let i = 0; i < MAX_ORDER_CONTRACT_SNAPSHOTS + 10; i += 1) {
      seededContracts[`k-${i}`] = {
        orderHash: `h-${i}`,
        updatedAt: new Date(nowMs - (MAX_ORDER_CONTRACT_SNAPSHOTS + 20 - i) * 1000).toISOString(),
      };
    }
    await writeFile(contractsFile, `${JSON.stringify(seededContracts, null, 2)}\n`, "utf8");
    await saveOrderContractSnapshot(projectRoot, "k-newest", "hash-newest", { step: 4 });
    const afterContracts = JSON.parse(await readFile(contractsFile, "utf8")) as Record<string, unknown>;
    expect(Object.keys(afterContracts).length).toBeLessThanOrEqual(MAX_ORDER_CONTRACT_SNAPSHOTS);
    expect(afterContracts["k-newest"]).toBeDefined();
    expect(afterContracts["k-0"]).toBeUndefined();
  });

  it("重复损坏只保留最近 3 份 .corrupt-*.bak；阻断原型键污染与符号链接读写", async () => {
    const projectRoot = await makeTempDir("avw-u079-bak-proto-");
    const cacheFile = libtvAssetCachePath(projectRoot);
    await mkdir(path.dirname(cacheFile), { recursive: true });

    // 连续 5 次不同内容损坏写入 -> 仅保留最多 MAX_CORRUPT_BACKUPS (3) 份 .corrupt-*.bak
    for (let i = 0; i < 5; i += 1) {
      await writeFile(cacheFile, `{corrupt-payload-${i}`, "utf8");
      await expect(
        recordUploadedAssetCache(projectRoot, {
          localSha256: "3".repeat(64),
          platform: "mock",
          remoteAssetId: `r-${i}`,
        }),
      ).rejects.toBeInstanceOf(CorruptAssetCacheError);
    }
    const bakFiles = (await readdir(path.dirname(cacheFile))).filter((n) => n.includes(".corrupt-") && n.endsWith(".bak"));
    expect(bakFiles.length).toBeLessThanOrEqual(MAX_CORRUPT_BACKUPS);

    // 原型键防护：saveOrderContractSnapshot 拒绝 __proto__/constructor/prototype；查询不命中原型链属性
    for (const badKey of ["__proto__", "prototype", "constructor", "   "]) {
      await expect(saveOrderContractSnapshot(projectRoot, badKey, "h", {})).rejects.toThrow();
    }
    await rm(cacheFile, { force: true });
    expect(await lookupAssetCacheEntry(projectRoot, "constructor", "")).toBeNull();
    expect(await lookupAssetCacheEntry(projectRoot, "toString", "")).toBeNull();

    // 符号链接阻断：asset-cache.json 或 order-contracts.json 指向项目外文件时读写全部拒绝
    const outsideDir = await makeTempDir("avw-u079-outside-");
    const outsideSecret = path.join(outsideDir, "outside.json");
    await writeFile(outsideSecret, JSON.stringify({ version: 1, entries: {}, updatedAt: new Date().toISOString() }), "utf8");

    const linkedCache = await tryCreateSymlink(outsideSecret, cacheFile, "file");
    if (linkedCache) {
      await expect(lookupAssetCacheEntry(projectRoot, "a".repeat(64), "mock")).rejects.toThrow(/符号链接|安全拦截/u);
      await expect(
        recordUploadedAssetCache(projectRoot, {
          localSha256: "a".repeat(64),
          platform: "mock",
          remoteAssetId: "r-link",
        }),
      ).rejects.toThrow(/符号链接|安全拦截/u);
    }

    const contractsFile = libtvOrderContractsPath(projectRoot);
    const linkedContracts = await tryCreateSymlink(outsideSecret, contractsFile, "file");
    if (linkedContracts) {
      await expect(saveOrderContractSnapshot(projectRoot, "k-safe", "h-safe", {})).rejects.toThrow(/符号链接|安全拦截/u);
    }
  });
});
