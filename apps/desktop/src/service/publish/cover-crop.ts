// Step 7 封面真实像素安全裁切与专生主封面服务（纯 Node PNG/JPEG/WebP 解码与像素裁切；零外网；绝不把安全框辅助线烧入导出图）。
import { mkdir, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

import { STEP_DIR_BY_NUMBER } from "cranefilm/lib/constants";

import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { isBase64WithinMaxBytes, verifyNoSymlinkInsideRoot } from "../references/safe-media-ref.js";
import {
  decodeJpegPixels,
  decodeWebpPixels,
  MAX_DECODE_DIMENSION,
  MAX_DECODE_PIXELS,
  parseMultiFormatDimensions,
} from "./image-codecs.js";
import { COVER_ASSETS_DIR_NAME, PUBLISH_DIR_NAME } from "./store.js";
import { getSafeZoneGuides, type CoverRatio, type SafeZoneGuide } from "./types.js";

export type { SafeZoneGuide };
export { getSafeZoneGuides };

export class CoverCropError extends Error {
  readonly code: "cover-source-missing" | "cover-crop-path-escaped" | "cover-crop-invalid-image" | "cover-crop-failed";

  constructor(
    code: "cover-source-missing" | "cover-crop-path-escaped" | "cover-crop-invalid-image" | "cover-crop-failed",
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

export interface ImageDimensions {
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp" | "unknown";
}

export interface DecodedPng {
  width: number;
  height: number;
  channels: 3 | 4;
  pixels: Buffer;
}

export function ratioNumericValue(ratio: CoverRatio): number {
  switch (ratio) {
    case "16:9":
      return 16 / 9;
    case "3:4":
      return 3 / 4;
    case "4:3":
      return 4 / 3;
    case "6:7":
      return 6 / 7;
  }
}

export const MAX_COVER_SOURCE_BYTES = 32 * 1024 * 1024;
const HEADER_PROBE_INITIAL_BYTES = 65_536;
const HEADER_PROBE_JPEG_RETRY_BYTES = 262_144;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 从本地 PNG / JPEG / WebP 头精确解析像素宽高。 */
export function parseImageDimensions(bytes: Buffer): ImageDimensions {
  return parseMultiFormatDimensions(bytes);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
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

/** 解码标准非隔行 8 位 PNG（支持灰度、RGB、调色板、灰度+Alpha、RGBA）。 */
export function decodePngPixels(bytes: Buffer): DecodedPng {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new CoverCropError("cover-crop-invalid-image", "主封面文件不是有效的 PNG 图片。");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let ihdrSeen = false;
  let iendSeen = false;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new CoverCropError("cover-crop-invalid-image", "PNG 数据块截断损坏，无法解析像素。");
    }
    const data = bytes.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === "IHDR") {
      if (ihdrSeen) {
        throw new CoverCropError("cover-crop-invalid-image", "PNG 包含重复的 IHDR 块，图片可能已损坏。");
      }
      if (length !== 13) {
        throw new CoverCropError("cover-crop-invalid-image", "PNG IHDR 块长度异常。");
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (
        width <= 0
        || height <= 0
        || width > MAX_DECODE_DIMENSION
        || height > MAX_DECODE_DIMENSION
        || width * height > MAX_DECODE_PIXELS
      ) {
        throw new CoverCropError("cover-crop-invalid-image", "PNG 尺寸超出可处理范围。");
      }
      if (bitDepth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new CoverCropError("cover-crop-invalid-image", "当前仅支持标准非隔行 8 位 PNG 图片。");
      }
      if (![0, 2, 3, 4, 6].includes(colorType)) {
        throw new CoverCropError("cover-crop-invalid-image", `不支持的 PNG 色彩类型（${colorType}）。`);
      }
      ihdrSeen = true;
    } else if (type === "PLTE") {
      plte = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      iendSeen = true;
      break;
    }
  }

  if (!ihdrSeen || !iendSeen || idatChunks.length === 0) {
    throw new CoverCropError("cover-crop-invalid-image", "PNG 结构不完整（缺少 IHDR/IDAT/IEND）。");
  }
  if (colorType === 3 && plte === null) {
    throw new CoverCropError("cover-crop-invalid-image", "索引色 PNG 缺少 PLTE 调色板。");
  }

  const srcBpp = colorType === 0 || colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 2 ? 3 : 4;
  const stride = width * srcBpp;
  const expectedBytes = height * (1 + stride);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedBytes });
  } catch {
    throw new CoverCropError("cover-crop-invalid-image", "PNG 像素流解压失败或超出预期大小，图片可能已损坏。");
  }
  if (inflated.length < expectedBytes) {
    throw new CoverCropError("cover-crop-invalid-image", "PNG 解压后像素长度不足，图片可能已截断。");
  }

  // 使用双行滚动缓冲逐行反滤波并直接写入输出像素，避免同时持有整帧 unfiltered 与 pixels 两份大缓冲。
  const outChannels: 3 | 4 = colorType === 4 || colorType === 6 || (colorType === 3 && trns !== null) ? 4 : 3;
  const pixels = Buffer.alloc(width * height * outChannels);
  let prevRow = Buffer.alloc(stride);
  let currRow = Buffer.alloc(stride);

  for (let y = 0; y < height; y += 1) {
    const rowIn = y * (1 + stride);
    const filterType = inflated[rowIn]!;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[rowIn + 1 + x]!;
      const left = x >= srcBpp ? currRow[x - srcBpp]! : 0;
      const up = y > 0 ? prevRow[x]! : 0;
      const upLeft = y > 0 && x >= srcBpp ? prevRow[x - srcBpp]! : 0;
      let val: number;
      switch (filterType) {
        case 0:
          val = rawByte;
          break;
        case 1:
          val = (rawByte + left) & 0xff;
          break;
        case 2:
          val = (rawByte + up) & 0xff;
          break;
        case 3:
          val = (rawByte + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new CoverCropError("cover-crop-invalid-image", `无效 PNG 扫描行滤波器（${filterType}）。`);
      }
      currRow[x] = val;
    }

    const rowPixelBase = y * width * outChannels;
    for (let px = 0; px < width; px += 1) {
      const s = px * srcBpp;
      const d = rowPixelBase + px * outChannels;
      if (colorType === 2) {
        pixels[d] = currRow[s]!;
        pixels[d + 1] = currRow[s + 1]!;
        pixels[d + 2] = currRow[s + 2]!;
      } else if (colorType === 6) {
        pixels[d] = currRow[s]!;
        pixels[d + 1] = currRow[s + 1]!;
        pixels[d + 2] = currRow[s + 2]!;
        pixels[d + 3] = currRow[s + 3]!;
      } else if (colorType === 0) {
        const v = currRow[s]!;
        pixels[d] = v;
        pixels[d + 1] = v;
        pixels[d + 2] = v;
      } else if (colorType === 4) {
        const v = currRow[s]!;
        pixels[d] = v;
        pixels[d + 1] = v;
        pixels[d + 2] = v;
        pixels[d + 3] = currRow[s + 1]!;
      } else {
        const idx = currRow[s]!;
        if (idx * 3 + 2 >= plte!.length) {
          throw new CoverCropError("cover-crop-invalid-image", "PNG 调色板索引越界。");
        }
        pixels[d] = plte![idx * 3]!;
        pixels[d + 1] = plte![idx * 3 + 1]!;
        pixels[d + 2] = plte![idx * 3 + 2]!;
        if (outChannels === 4) {
          pixels[d + 3] = trns !== null && idx < trns.length ? trns[idx]! : 255;
        }
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  return { width, height, channels: outChannels, pixels };
}

/** 从解码后的源图按像素矩形裁切（并支持可选目标宽高缩放），不绘制任何辅助线。 */
export function cropDecodedPng(params: {
  source: DecodedPng;
  x: number;
  y: number;
  width: number;
  height: number;
  outputWidth?: number;
  outputHeight?: number;
}): Buffer {
  const { source, x, y, width, height } = params;
  if (
    !Number.isFinite(source.width)
    || !Number.isFinite(source.height)
    || source.width <= 0
    || source.height <= 0
    || !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
    || (params.outputWidth !== undefined && (!Number.isFinite(params.outputWidth) || params.outputWidth <= 0))
    || (params.outputHeight !== undefined && (!Number.isFinite(params.outputHeight) || params.outputHeight <= 0))
  ) {
    throw new CoverCropError("cover-crop-failed", "裁切参数不合法。");
  }
  const sx0 = Math.max(0, Math.min(source.width - 1, Math.floor(x)));
  const sy0 = Math.max(0, Math.min(source.height - 1, Math.floor(y)));
  const sw = Math.max(1, Math.min(source.width - sx0, Math.round(width)));
  const sh = Math.max(1, Math.min(source.height - sy0, Math.round(height)));
  const outW = Math.max(1, Math.min(MAX_DECODE_DIMENSION, Math.round(params.outputWidth ?? sw)));
  const outH = Math.max(1, Math.min(MAX_DECODE_DIMENSION, Math.round(params.outputHeight ?? sh)));
  if (outW * outH > MAX_DECODE_PIXELS) {
    throw new CoverCropError("cover-crop-invalid-image", "裁切输出尺寸超出安全像素上限。");
  }
  const ch = source.channels;
  const rowSize = 1 + outW * ch;
  const raw = Buffer.alloc(rowSize * outH);

  for (let dy = 0; dy < outH; dy += 1) {
    const rowStart = dy * rowSize;
    raw[rowStart] = 0; // None filter
    const fy = outH > 1 && sh > 1 ? (dy / (outH - 1)) * (sh - 1) : 0;
    const y0 = sy0 + Math.min(sh - 1, Math.floor(fy));
    const y1 = Math.min(source.height - 1, y0 + 1);
    const wy = fy - Math.floor(fy);

    for (let dx = 0; dx < outW; dx += 1) {
      const dstOffset = rowStart + 1 + dx * ch;
      if (outW === sw && outH === sh) {
        const srcOffset = ((sy0 + dy) * source.width + (sx0 + dx)) * ch;
        for (let c = 0; c < ch; c += 1) {
          raw[dstOffset + c] = source.pixels[srcOffset + c]!;
        }
      } else {
        const fx = outW > 1 && sw > 1 ? (dx / (outW - 1)) * (sw - 1) : 0;
        const x0 = sx0 + Math.min(sw - 1, Math.floor(fx));
        const x1 = Math.min(source.width - 1, x0 + 1);
        const wx = fx - Math.floor(fx);
        const i00 = (y0 * source.width + x0) * ch;
        const i10 = (y0 * source.width + x1) * ch;
        const i01 = (y1 * source.width + x0) * ch;
        const i11 = (y1 * source.width + x1) * ch;
        for (let c = 0; c < ch; c += 1) {
          const v =
            (source.pixels[i00 + c]! * (1 - wx) + source.pixels[i10 + c]! * wx) * (1 - wy) +
            (source.pixels[i01 + c]! * (1 - wx) + source.pixels[i11 + c]! * wx) * wy;
          raw[dstOffset + c] = Math.max(0, Math.min(255, Math.round(v)));
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(outW, 0);
  ihdr.writeUInt32BE(outH, 4);
  ihdr[8] = 8;
  ihdr[9] = ch === 4 ? 6 : 2;
  const idat = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 构造干净无辅助线、指定尺寸的离线渐变 PNG（用于专生主封面与测试底图，绝不写入防挡安全线）。 */
export function renderCleanCoverPng(width: number, height: number, palette: [number, number, number] = [30, 42, 68]): Buffer {
  const w = Math.max(1, Math.min(3840, Math.round(width)));
  const h = Math.max(1, Math.min(3840, Math.round(height)));
  const rowSize = 1 + w * 3;
  const raw = Buffer.alloc(rowSize * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    const t = h > 1 ? y / (h - 1) : 0;
    const r = Math.min(255, Math.round(palette[0] + t * 28));
    const g = Math.min(255, Math.round(palette[1] + t * 34));
    const b = Math.min(255, Math.round(palette[2] + t * 44));
    for (let x = 0; x < w; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface CoverCropExportResult {
  exportedRelPath: string;
  exportedWidth: number;
  exportedHeight: number;
  lowResolutionWarning: boolean;
  lowResolutionMessage: string | null;
  safeZoneGuidesOverlayOnly: SafeZoneGuide[];
}

function isRelativeInside(base: string, target: string): boolean {
  const normBase = process.platform === "win32" ? base.toLowerCase() : base;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const rel = path.relative(normBase, normTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 以真实磁盘 realpath 校验路径彻底包含在 allowedRoot 内部，防止软链接与上级目录逃逸。 */
async function insideBaseWithRealpath(allowedRoot: string, targetPath: string): Promise<string | null> {
  try {
    const realRoot = await realpath(allowedRoot);
    const realTarget = await realpath(targetPath);
    return isRelativeInside(realRoot, realTarget) ? realTarget : null;
  } catch {
    return null;
  }
}

export interface CoverCandidateImage {
  relPath: string;
  label: string;
  group: "封面素材" | "设定原图" | "关键帧" | "参考素材";
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp";
}

function decodePublishImagePixels(bytes: Buffer, format: ImageDimensions["format"]): DecodedPng {
  if (format === "png") {
    return decodePngPixels(bytes);
  }
  if (format === "jpeg") {
    try {
      return decodeJpegPixels(bytes);
    } catch (error: unknown) {
      throw new CoverCropError(
        "cover-crop-invalid-image",
        `JPEG 主封面解码失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (format === "webp") {
    try {
      return decodeWebpPixels(bytes);
    } catch (error: unknown) {
      throw new CoverCropError(
        "cover-crop-invalid-image",
        `WebP 主封面解码失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new CoverCropError("cover-crop-invalid-image", "当前仅支持裁切 PNG、JPEG、WebP 主封面（不支持未知或损坏文件）。");
}

/** 计算并按源图真实像素裁切导出干净封面（< 720px 低分辨率预警；损坏/越界/非标图报结构化错误）。 */
export async function exportCroppedCover(params: {
  projectRoot: string;
  sourceRelPath?: string | null;
  ratio: CoverRatio;
  crop: { x: number; y: number; width: number; height: number };
  /** 仅当界面画布已针对特殊格式（如渐进式 JPEG）完成纯像素裁切时可传入纯净 PNG 数据。 */
  croppedPngBase64?: string;
}): Promise<CoverCropExportResult> {
  const { projectRoot, sourceRelPath, ratio, crop } = params;
  if (!sourceRelPath || sourceRelPath.trim().length === 0) {
    throw new CoverCropError("cover-source-missing", "请先生成或选择一张 PNG / JPEG / WebP 主封面底图，再执行裁切导出。");
  }

  const normalizedRel = sourceRelPath.replace(/\\/gu, "/").trim();
  if (
    path.isAbsolute(normalizedRel)
    || /^[a-zA-Z]:/u.test(normalizedRel)
    || normalizedRel.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("."))
  ) {
    throw new CoverCropError("cover-crop-path-escaped", "主封面路径不合法、包含隐藏段或越出项目目录，已拒绝读取。");
  }

  const candidateAbs = path.resolve(projectRoot, normalizedRel);
  if (!isRelativeInside(path.resolve(projectRoot), candidateAbs)) {
    throw new CoverCropError("cover-crop-path-escaped", "主封面路径越出项目目录，已拒绝读取。");
  }

  const symlinkCheck = await verifyNoSymlinkInsideRoot(projectRoot, candidateAbs, { expect: "file" });
  if (!symlinkCheck.ok) {
    if (symlinkCheck.reason === "missing") {
      throw new CoverCropError("cover-source-missing", "找不到所选主封面文件，请重新生成或选择主封面。");
    }
    throw new CoverCropError("cover-crop-path-escaped", "主封面路径包含软链接或越出项目目录，出于安全限制已拦截。");
  }
  const realSource = symlinkCheck.realPath;
  if (!realSource) {
    throw new CoverCropError("cover-source-missing", "找不到所选主封面文件，请重新生成或选择主封面。");
  }

  const sourceStat = await stat(realSource).catch(() => null);
  if (!sourceStat || !sourceStat.isFile()) {
    throw new CoverCropError("cover-source-missing", "无法读取主封面文件，请确认文件存在且可读。");
  }
  if (sourceStat.size <= 0 || sourceStat.size > MAX_COVER_SOURCE_BYTES) {
    throw new CoverCropError("cover-crop-invalid-image", "主封面文件为空或超过 32MB 大小上限。");
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(realSource);
  } catch {
    throw new CoverCropError("cover-source-missing", "无法读取主封面文件，请确认文件存在且可读。");
  }
  if (bytes.length <= 0 || bytes.length > MAX_COVER_SOURCE_BYTES) {
    throw new CoverCropError("cover-crop-invalid-image", "主封面文件为空或超过 32MB 大小上限。");
  }

  const dims = parseImageDimensions(bytes);
  if (dims.format === "unknown" || dims.width <= 0 || dims.height <= 0) {
    throw new CoverCropError("cover-crop-invalid-image", "当前仅支持裁切有效 PNG / JPEG / WebP 主封面（文件头损坏或格式不受支持）。");
  }

  let croppedPng: Buffer;
  let targetW = 0;
  let targetH = 0;
  let srcWidth = dims.width;
  let srcHeight = dims.height;

  if (typeof params.croppedPngBase64 === "string" && params.croppedPngBase64.trim().length > 0) {
    if (!isBase64WithinMaxBytes(params.croppedPngBase64, 32 * 1024 * 1024)) {
      throw new CoverCropError("cover-crop-invalid-image", "传入的裁切 PNG 数据超过 32MB 大小上限。");
    }
    const supplied = Buffer.from(params.croppedPngBase64, "base64");
    if (supplied.length <= 0 || supplied.length > 32 * 1024 * 1024) {
      throw new CoverCropError("cover-crop-invalid-image", "传入的裁切 PNG 数据为空或超过 32MB 大小上限。");
    }
    const decodedSupplied = decodePngPixels(supplied);
    targetW = decodedSupplied.width;
    targetH = decodedSupplied.height;
    const expectedRatio = ratioNumericValue(ratio);
    if (
      targetW <= 0
      || targetH <= 0
      || Math.abs(targetW - targetH * expectedRatio) > Math.max(2, targetW * 0.03)
    ) {
      throw new CoverCropError(
        "cover-crop-invalid-image",
        `传入的裁切 PNG 尺寸（${targetW}x${targetH}）与目标比例 ${ratio} 不匹配。`,
      );
    }
    croppedPng = cropDecodedPng({
      source: decodedSupplied,
      x: 0,
      y: 0,
      width: targetW,
      height: targetH,
    });
  } else {
    if (
      !Number.isFinite(crop.x)
      || !Number.isFinite(crop.y)
      || !Number.isFinite(crop.width)
      || !Number.isFinite(crop.height)
      || crop.x < 0
      || crop.y < 0
      || crop.width <= 0
      || crop.height <= 0
    ) {
      throw new CoverCropError("cover-crop-failed", "裁切参数不合法。");
    }
    const decoded = decodePublishImagePixels(bytes, dims.format);
    srcWidth = decoded.width;
    srcHeight = decoded.height;

    const ratioNum = ratioNumericValue(ratio);
    const clampedX = Math.max(0, Math.min(0.95, crop.x));
    const clampedY = Math.max(0, Math.min(0.95, crop.y));
    const clampedW = Math.max(0.05, Math.min(1 - clampedX, crop.width));
    const clampedH = Math.max(0.05, Math.min(1 - clampedY, crop.height));

    const boxX0 = Math.floor(decoded.width * clampedX);
    const boxY0 = Math.floor(decoded.height * clampedY);
    const boxW = Math.max(1, Math.min(decoded.width - boxX0, Math.round(decoded.width * clampedW)));
    const boxH = Math.max(1, Math.min(decoded.height - boxY0, Math.round(decoded.height * clampedH)));

    targetW = boxW;
    targetH = Math.max(1, Math.round(targetW / ratioNum));
    if (targetH > boxH) {
      targetH = boxH;
      targetW = Math.max(1, Math.round(targetH * ratioNum));
    }
    const cropX0 = boxX0 + Math.floor((boxW - targetW) / 2);
    const cropY0 = boxY0 + Math.floor((boxH - targetH) / 2);

    croppedPng = cropDecodedPng({
      source: decoded,
      x: cropX0,
      y: cropY0,
      width: targetW,
      height: targetH,
    });
  }

  const lowRes = srcWidth < 720 || srcHeight < 720 || targetW < 720 || targetH < 720;
  const lowResolutionMessage = lowRes
    ? `当前裁切输出分辨率偏低（${targetW}x${targetH}，建议短边或宽度达到 720px 以上），平台压缩后可能变糊。`
    : null;

  const publishDir = path.join(projectRoot, PUBLISH_DIR_NAME);
  const coverRoot = path.join(publishDir, COVER_ASSETS_DIR_NAME);
  const preCheckCover = await verifyNoSymlinkInsideRoot(projectRoot, coverRoot, { allowMissing: true, expect: "dir" });
  if (!preCheckCover.ok) {
    throw new CoverCropError("cover-crop-path-escaped", "封面素材目录包含符号链接或越界，已中止写入。");
  }
  await mkdir(coverRoot, { recursive: true });
  const realCoverRoot = await insideBaseWithRealpath(projectRoot, coverRoot);
  if (realCoverRoot === null) {
    throw new CoverCropError("cover-crop-path-escaped", "封面素材目录指向项目根外，已中止写入。");
  }

  const fileName = `cover-${ratio.replace(":", "x")}.png`;
  const targetAbs = path.join(realCoverRoot, fileName);

  await withProjectWriteLock(projectRoot, async () => {
    await atomicWriteFile(targetAbs, croppedPng, {
      allowedRoot: realCoverRoot,
      mediaKind: "png",
    });
  });

  const exportedRelPath = path.posix.join(PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME, fileName);
  return {
    exportedRelPath,
    exportedWidth: targetW,
    exportedHeight: targetH,
    lowResolutionWarning: lowRes,
    lowResolutionMessage,
    safeZoneGuidesOverlayOnly: getSafeZoneGuides(ratio),
  };
}

/** 一键生成离线确定性横版（16:9）或竖版（3:4）主封面底图（零真实模型外部调用）。 */
export async function generateDedicatedMasterCover(params: {
  projectRoot: string;
  orientation: "16:9" | "3:4";
}): Promise<{
  masterCoverRelPath: string;
  width: number;
  height: number;
  activeRatio: "16:9" | "3:4";
}> {
  const { projectRoot, orientation } = params;
  const width = orientation === "16:9" ? 1920 : 1080;
  const height = orientation === "16:9" ? 1080 : 1440;
  const fileName = orientation === "16:9" ? "master-16x9.png" : "master-3x4.png";
  const publishDir = path.join(projectRoot, PUBLISH_DIR_NAME);
  const coverRoot = path.join(publishDir, COVER_ASSETS_DIR_NAME);
  const preCheckCover = await verifyNoSymlinkInsideRoot(projectRoot, coverRoot, { allowMissing: true, expect: "dir" });
  if (!preCheckCover.ok) {
    throw new CoverCropError("cover-crop-path-escaped", "封面素材目录包含符号链接或越界，已中止生成。");
  }
  await mkdir(coverRoot, { recursive: true });
  const realCoverRoot = await insideBaseWithRealpath(projectRoot, coverRoot);
  if (realCoverRoot === null) {
    throw new CoverCropError("cover-crop-path-escaped", "封面素材目录指向项目根外，已中止生成。");
  }

  const targetAbs = path.join(realCoverRoot, fileName);
  const png = renderCleanCoverPng(width, height, orientation === "16:9" ? [24, 52, 82] : [58, 36, 76]);

  await withProjectWriteLock(projectRoot, async () => {
    await atomicWriteFile(targetAbs, png, {
      allowedRoot: realCoverRoot,
      mediaKind: "png",
    });
  });

  return {
    masterCoverRelPath: path.posix.join(PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME, fileName),
    width,
    height,
    activeRatio: orientation,
  };
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

async function readHeaderSliceDimensions(filePath: string): Promise<ImageDimensions | null> {
  const readPrefix = async (maxBytes: number): Promise<Buffer | null> => {
    const fh = await open(filePath, "r").catch(() => null);
    if (!fh) return null;
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead);
    } catch {
      return null;
    } finally {
      await fh.close().catch(() => undefined);
    }
  };
  const initial = await readPrefix(HEADER_PROBE_INITIAL_BYTES);
  if (!initial || initial.length === 0) return null;
  let dims = parseImageDimensions(initial);
  if (dims.format === "jpeg" && (dims.width <= 0 || dims.height <= 0) && initial.length === HEADER_PROBE_INITIAL_BYTES) {
    const extended = await readPrefix(HEADER_PROBE_JPEG_RETRY_BYTES);
    if (extended && extended.length > 0) {
      dims = parseImageDimensions(extended);
    }
  }
  return dims;
}

async function collectCandidateImagesInDir(
  projectRoot: string,
  dirAbs: string,
  group: CoverCandidateImage["group"],
  seen: Set<string>,
  out: CoverCandidateImage[],
  limit = 60,
): Promise<void> {
  if (out.length >= limit) return;
  const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (entry.name.startsWith(".") || entry.name === "backups" || entry.name === "已迁移") continue;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      await collectCandidateImagesInDir(projectRoot, full, group, seen, out, limit);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    // 跳过已导出的 cover-16x9.png 等成片衍生图作为默认“源底图”，保留 master-* 与原图。
    if (group === "封面素材" && /^cover-(?:16x9|3x4|4x3|6x7)\.png$/iu.test(entry.name)) continue;
    const relPath = path.relative(projectRoot, full).replace(/\\/gu, "/");
    if (seen.has(relPath)) continue;
    const dims = await readHeaderSliceDimensions(full);
    if (!dims || dims.format === "unknown" || dims.width <= 0 || dims.height <= 0) continue;
    seen.add(relPath);
    out.push({
      relPath,
      label: entry.name,
      group,
      width: dims.width,
      height: dims.height,
      format: dims.format,
    });
  }
}

/** 扫描项目内可用作封面裁切底图的本地图片（07_发布物料/封面素材、02_世界设定、04_关键帧生成；绝不读取成片顺序文件）。 */
export async function listCoverCandidateImages(projectRoot: string): Promise<CoverCandidateImage[]> {
  const seen = new Set<string>();
  const out: CoverCandidateImage[] = [];
  const roots: Array<{ dir: string; group: CoverCandidateImage["group"] }> = [
    { dir: path.join(projectRoot, PUBLISH_DIR_NAME, COVER_ASSETS_DIR_NAME), group: "封面素材" },
    { dir: path.join(projectRoot, STEP_DIR_BY_NUMBER[2]), group: "设定原图" },
    { dir: path.join(projectRoot, STEP_DIR_BY_NUMBER[4]), group: "关键帧" },
  ];
  for (const item of roots) {
    await collectCandidateImagesInDir(projectRoot, item.dir, item.group, seen, out);
  }
  return out;
}
