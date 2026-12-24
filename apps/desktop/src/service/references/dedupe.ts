// 纯 Node 图片容器校验、尺寸解析、PNG 像素编解码、SHA-256 精确去重与 dHash 相似比对（零原生依赖）。
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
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

export function detectImageContainer(bytes: Buffer): SupportedImageFormat | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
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
    return "mp4";
  }
  return null;
}

function parsePngDimensions(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.subarray(12, 16).toString("ascii") !== "IHDR") {
    throw new Error("PNG 文件缺少有效 IHDR 头信息。");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width <= 0 || height <= 0) throw new Error("PNG 图片宽高必须大于 0。");
  return { width, height };
}

function parseJpegDimensions(bytes: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const segLen = bytes.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > bytes.length) break;
    // SOF0 / SOF1 / SOF2 / SOF3
    if (marker >= 0xc0 && marker <= 0xc3 && segLen >= 7) {
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += 2 + segLen;
  }
  throw new Error("JPEG 文件未能解析出有效尺寸。");
}

function parseWebpDimensions(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 30) throw new Error("WEBP 文件过短。");
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { width, height };
  }
  if (chunk === "VP8 ") {
    const width = bytes.readUInt16LE(26) & 0x3fff;
    const height = bytes.readUInt16LE(28) & 0x3fff;
    if (width > 0 && height > 0) return { width, height };
  }
  if (chunk === "VP8L") {
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return { width, height };
  }
  throw new Error("WEBP 文件未能解析出有效尺寸。");
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 解码标准 8-bit 非交错 PNG（Gray/RGB/GA/RGBA）为连续 RGBA 像素缓冲。 */
export function decodePngToRgba(bytes: Buffer): { width: number; height: number; rgba: Buffer } {
  if (detectImageContainer(bytes) !== "png") {
    throw new Error("只能对合法 PNG 进行像素解码。");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (type === "IHDR" && chunkData.length >= 13) {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      interlace = chunkData[12]!;
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) {
    throw new Error(`不支持的 PNG 编码格式（bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}）。`);
  }
  const MAX_PNG_DIMENSION = 8192;
  const MAX_PNG_PIXELS = 67_108_864;
  if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width * height > MAX_PNG_PIXELS) {
    throw new Error(`PNG 尺寸超出安全解码上限（${width}x${height}）。`);
  }

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const expectedLen = height * (1 + stride);
  const inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedLen });
  if (inflated.length < expectedLen) {
    throw new Error("PNG IDAT 解压数据长度不足。");
  }

  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[y * (1 + stride)]!;
    const srcRowOffset = y * (1 + stride) + 1;
    const dstRowOffset = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[srcRowOffset + x]!;
      const left = x >= channels ? recon[dstRowOffset + x - channels]! : 0;
      const up = y > 0 ? recon[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? recon[(y - 1) * stride + x - channels]! : 0;
      let val = rawByte;
      if (filterType === 1) val = (rawByte + left) & 0xff;
      else if (filterType === 2) val = (rawByte + up) & 0xff;
      else if (filterType === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      recon[dstRowOffset + x] = val;
    }
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const src = i * channels;
    const dst = i * 4;
    if (channels === 1) {
      const g = recon[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    } else if (channels === 2) {
      const g = recon[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = recon[src + 1]!;
    } else if (channels === 3) {
      rgba[dst] = recon[src]!;
      rgba[dst + 1] = recon[src + 1]!;
      rgba[dst + 2] = recon[src + 2]!;
      rgba[dst + 3] = 255;
    } else {
      rgba[dst] = recon[src]!;
      rgba[dst + 1] = recon[src + 1]!;
      rgba[dst + 2] = recon[src + 2]!;
      rgba[dst + 3] = recon[src + 3]!;
    }
  }
  return { width, height, rgba };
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
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

/** 从 RGBA 像素计算 64-bit dHash（9x8 灰度水平梯度）。 */
export function computeRgbaDHash(rgba: Buffer, width: number, height: number): string {
  const gridW = 9;
  const gridH = 8;
  const luma: number[] = [];
  for (let gy = 0; gy < gridH; gy += 1) {
    const sy = Math.min(height - 1, Math.floor((gy * height) / gridH));
    for (let gx = 0; gx < gridW; gx += 1) {
      const sx = Math.min(width - 1, Math.floor((gx * width) / gridW));
      const idx = (sy * width + sx) * 4;
      const lum = Math.round(0.299 * rgba[idx]! + 0.587 * rgba[idx + 1]! + 0.114 * rgba[idx + 2]!);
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

/** 非 PNG（JPEG/WEBP）无原生像素解码时退化为稳定内容采样哈希（依然 16 hex 位，供相似度比对结构一致）。 */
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
  if (format === "png") {
    const { width, height } = parsePngDimensions(bytes);
    let dHash: string;
    try {
      const decoded = decodePngToRgba(bytes);
      dHash = computeRgbaDHash(decoded.rgba, decoded.width, decoded.height);
    } catch {
      dHash = fallbackStructuralDHash(bytes);
    }
    return { format, mime: "image/png", width, height, bytes: bytes.length, sha256, dHash };
  }
  if (format === "jpeg") {
    const { width, height } = parseJpegDimensions(bytes);
    return { format, mime: "image/jpeg", width, height, bytes: bytes.length, sha256, dHash: fallbackStructuralDHash(bytes) };
  }
  const { width, height } = parseWebpDimensions(bytes);
  return { format, mime: "image/webp", width, height, bytes: bytes.length, sha256, dHash: fallbackStructuralDHash(bytes) };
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
