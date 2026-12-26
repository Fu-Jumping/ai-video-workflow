// 纯 Node 图片容器校验、尺寸解析、PNG/JPEG/WebP 像素编解码、SHA-256 精确去重与 dHash 相似比对（零原生依赖）。
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { decodePngPixels } from "../publish/cover-crop.js";
import {
  decodeJpegPixels,
  decodeWebpPixels,
  MAX_DECODE_DIMENSION,
  MAX_DECODE_PIXELS,
  parseMultiFormatDimensions,
} from "../publish/image-codecs.js";
import type { ReferenceItemRecord } from "./types.js";

export type SupportedImageFormat = "png" | "jpeg" | "webp";

export interface InspectedImage {
  format: SupportedImageFormat;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  dHash: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UNSUPPORTED_VALID_JPEG_VARIANT_RE = /渐进式 JPEG|多扫描基线 JPEG/u;
const UNSUPPORTED_VALID_WEBP_VARIANT_RE = /动画 WebP/u;

export function detectImageContainer(bytes: Buffer): SupportedImageFormat | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "png";
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (bytes.length >= 16 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  return null;
}

export function detectVideoContainer(bytes: Buffer): "mp4" | null {
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const boxSize = bytes.readUInt32BE(0);
    if (boxSize === 0 || boxSize === 1 || boxSize >= 12) {
      return "mp4";
    }
  }
  return null;
}

function validatePngChunkStructure(bytes: Buffer): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
} {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("PNG 文件结构不完整或签名无效。");
  }
  let offset = 8;
  let ihdrSeen = false;
  let iendSeen = false;
  let idatBytes = 0;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filter = 0;
  let interlace = 0;

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error("PNG 数据块截断损坏。");
    }
    const data = bytes.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === "IHDR") {
      if (ihdrSeen) {
        throw new Error("PNG 包含重复的 IHDR 块。");
      }
      if (length !== 13) {
        throw new Error("PNG IHDR 块长度异常。");
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      compression = data[10]!;
      filter = data[11]!;
      interlace = data[12]!;
      ihdrSeen = true;
    } else if (type === "IDAT") {
      idatBytes += length;
    } else if (type === "IEND") {
      iendSeen = true;
      break;
    }
  }

  if (!ihdrSeen || !iendSeen || idatBytes <= 0) {
    throw new Error("PNG 文件缺少完整的 IHDR/IDAT/IEND 数据块。");
  }
  if (
    width <= 0
    || height <= 0
    || width > MAX_DECODE_DIMENSION
    || height > MAX_DECODE_DIMENSION
    || width * height > MAX_DECODE_PIXELS
  ) {
    throw new Error(`PNG 尺寸超出安全解码上限（${width}x${height}）。`);
  }
  return { width, height, bitDepth, colorType, compression, filter, interlace };
}

/** 解码标准 8-bit 非交错 PNG（Gray/RGB/Palette+tRNS/GA/RGBA）为连续 RGBA 像素缓冲。 */
export function decodePngToRgba(bytes: Buffer): { width: number; height: number; rgba: Buffer } {
  if (detectImageContainer(bytes) !== "png") {
    throw new Error("只能对合法 PNG 进行像素解码。");
  }
  const decoded = decodePngPixels(bytes);
  if (decoded.channels === 4) {
    return { width: decoded.width, height: decoded.height, rgba: decoded.pixels };
  }
  const pixelCount = decoded.width * decoded.height;
  const rgba = Buffer.alloc(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const src = i * 3;
    const dst = i * 4;
    rgba[dst] = decoded.pixels[src]!;
    rgba[dst + 1] = decoded.pixels[src + 1]!;
    rgba[dst + 2] = decoded.pixels[src + 2]!;
    rgba[dst + 3] = 255;
  }
  return { width: decoded.width, height: decoded.height, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

/** 编码标准 8-bit RGBA 像素为合法 PNG（用于非破坏局部裁切产物）。 */
export function encodeRgbaToPng(rgba: Buffer, width: number, height: number): Buffer {
  const signature = PNG_SIGNATURE;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([signature, makeChunk("IHDR", ihdr), makeChunk("IDAT", deflateSync(raw)), makeChunk("IEND", Buffer.alloc(0))]);
}

/** 从 RGB/RGBA 像素计算 64-bit dHash（9x8 灰度水平梯度）。 */
export function computePixelDHash(pixels: Buffer, width: number, height: number, channels: 3 | 4): string {
  const gridW = 9;
  const gridH = 8;
  const luma: number[] = [];
  for (let gy = 0; gy < gridH; gy += 1) {
    const sy = Math.min(height - 1, Math.floor((gy * height) / gridH));
    for (let gx = 0; gx < gridW; gx += 1) {
      const sx = Math.min(width - 1, Math.floor((gx * width) / gridW));
      const idx = (sy * width + sx) * channels;
      const lum = Math.round(0.299 * pixels[idx]! + 0.587 * pixels[idx + 1]! + 0.114 * pixels[idx + 2]!);
      luma.push(lum);
    }
  }
  let hashBits = "";
  for (let gy = 0; gy < gridH; gy += 1) {
    for (let gx = 0; gx < gridW - 1; gx += 1) {
      const left = luma[gy * gridW + gx]!;
      const right = luma[gy * gridW + gx + 1]!;
      hashBits += left > right ? "1" : "0";
    }
  }
  let hex = "";
  for (let i = 0; i < 64; i += 4) {
    hex += Number.parseInt(hashBits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

/** 从 RGBA 像素计算 64-bit dHash（9x8 灰度水平梯度）。 */
export function computeRgbaDHash(rgba: Buffer, width: number, height: number): string {
  return computePixelDHash(rgba, width, height, 4);
}

/** 仅对合法但纯节点暂不解码的特殊变体（16 位/隔行 PNG、渐进式 JPEG、动画 WebP）退化为稳定内容哈希。 */
function fallbackStructuralDHash(bytes: Buffer): string {
  const digest = createHash("sha256").update(bytes).digest();
  return digest.subarray(0, 8).toString("hex");
}

export function inspectImageBuffer(bytes: Buffer): InspectedImage {
  const format = detectImageContainer(bytes);
  if (format === null) {
    throw new Error("参考图必须是有效的 PNG、JPEG 或 WEBP 图片文件。");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const dims = parseMultiFormatDimensions(bytes);
  if (
    dims.format !== format
    || dims.width <= 0
    || dims.height <= 0
    || dims.width > MAX_DECODE_DIMENSION
    || dims.height > MAX_DECODE_DIMENSION
    || dims.width * dims.height > MAX_DECODE_PIXELS
  ) {
    throw new Error(`图片文件未能解析出有效尺寸或尺寸超出安全上限（${format}）。`);
  }

  if (format === "png") {
    const info = validatePngChunkStructure(bytes);
    if (info.compression !== 0 || info.filter !== 0 || ![0, 2, 3, 4, 6].includes(info.colorType)) {
      throw new Error(`不支持或损坏的 PNG 编码参数（colorType=${info.colorType}）。`);
    }
    if (info.bitDepth === 8 && info.interlace === 0) {
      // 标准 8 位非隔行 PNG 严格解码像素，绝不吞掉损坏/截断异常。
      const decoded = decodePngPixels(bytes);
      const dHash = computePixelDHash(decoded.pixels, decoded.width, decoded.height, decoded.channels);
      return { format, mime: "image/png", width: decoded.width, height: decoded.height, bytes: bytes.length, sha256, dHash };
    }
    // 16 位或隔行 PNG 在通过完整块结构校验后退化为结构哈希，仍可在裁切阶段走浏览器画布提供 PNG 像素。
    return {
      format,
      mime: "image/png",
      width: info.width,
      height: info.height,
      bytes: bytes.length,
      sha256,
      dHash: fallbackStructuralDHash(bytes),
    };
  }

  if (format === "jpeg") {
    try {
      const decoded = decodeJpegPixels(bytes);
      const dHash = computePixelDHash(decoded.pixels, decoded.width, decoded.height, decoded.channels);
      return { format, mime: "image/jpeg", width: decoded.width, height: decoded.height, bytes: bytes.length, sha256, dHash };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (UNSUPPORTED_VALID_JPEG_VARIANT_RE.test(msg)) {
        return {
          format,
          mime: "image/jpeg",
          width: dims.width,
          height: dims.height,
          bytes: bytes.length,
          sha256,
          dHash: fallbackStructuralDHash(bytes),
        };
      }
      throw error;
    }
  }

  try {
    const decoded = decodeWebpPixels(bytes);
    const dHash = computePixelDHash(decoded.pixels, decoded.width, decoded.height, decoded.channels);
    return { format, mime: "image/webp", width: decoded.width, height: decoded.height, bytes: bytes.length, sha256, dHash };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (UNSUPPORTED_VALID_WEBP_VARIANT_RE.test(msg)) {
      return {
        format,
        mime: "image/webp",
        width: dims.width,
        height: dims.height,
        bytes: bytes.length,
        sha256,
        dHash: fallbackStructuralDHash(bytes),
      };
    }
    throw error;
  }
}

export function dHashHammingDistance(a: string, b: string): number {
  if (a.length !== b.length || a.length === 0) return 64;
  let dist = 0;
  for (let i = 0; i < a.length; i += 1) {
    const na = Number.parseInt(a[i]!, 16);
    const nb = Number.parseInt(b[i]!, 16);
    if (Number.isNaN(na) || Number.isNaN(nb)) return 64;
    let xor = na ^ nb;
    while (xor > 0) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

export interface SimilarReferenceHit {
  id: string;
  fileName: string;
  relativePath: string;
  distance: number;
}

export function findSimilarReferences(
  dHash: string,
  existingItems: readonly ReferenceItemRecord[],
  maxDistance = 4,
): SimilarReferenceHit[] {
  const hits: SimilarReferenceHit[] = [];
  for (const item of existingItems) {
    if (item.mediaKind !== "image") continue;
    const distance = dHashHammingDistance(dHash, item.dHash);
    if (distance <= maxDistance) {
      hits.push({
        id: item.id,
        fileName: item.fileName,
        relativePath: item.relativePath,
        distance,
      });
    }
  }
  return hits.sort((x, y) => x.distance - y.distance);
}
