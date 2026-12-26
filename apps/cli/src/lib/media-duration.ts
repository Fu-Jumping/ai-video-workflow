import fs from "node:fs";

/**
 * 媒体时长探测（纯 Node，无外部依赖）。
 *
 * 粗剪顺序表的「成片起止」需要每段视频的真实时长；素材记录里没有时长字段，
 * 这里直接读容器头：MP4（含 MOV/M4V）遍历 box 找 moov/mvhd，WAV 遍历 chunk 用
 * fmt 的字节率与 data 大小推算。只读文件头附近字节，不整读大文件。
 * 解析不了（缺块、损坏、非容器格式）一律返回 undefined，由调用方显示「未知」。
 */

const BOX_HEADER_SIZE = 8;
const LARGE_SIZE_SUFFIX = 1;
const MAX_CONTAINER_ITERATIONS = 4096;
/** 单段媒体合理时长上限（30 天），同时保证换算剪映微秒时不溢出 Number.MAX_SAFE_INTEGER。 */
const MAX_MEDIA_DURATION_SECONDS = 86_400 * 30;
/** ISO/IEC 14496-12 §8.2.2.2：mvhd v0/v1 未定长（全 1）哨兵值。 */
const MP4_V0_UNKNOWN_DURATION = 0xffffffff;
const MP4_V1_UNKNOWN_DURATION = 0xffffffffffffffffn;

function isSafeMediaDurationSeconds(seconds: number): boolean {
  return (
    Number.isFinite(seconds) &&
    seconds > 0 &&
    seconds <= MAX_MEDIA_DURATION_SECONDS &&
    Number.isSafeInteger(Math.round(seconds * 1_000_000))
  );
}

interface IterationBudget {
  remaining: number;
}

function consumeIteration(budget: IterationBudget): boolean {
  if (budget.remaining <= 0) return false;
  budget.remaining -= 1;
  return true;
}

interface BoxHeader {
  type: string;
  /** box 总大小（含头）；0 表示直到文件尾（仅顶层合法）。 */
  totalSize: number;
  bodyStart: number;
  bodySize: number;
}

function readBoxHeader(fd: number, offset: number, fileEnd: number): BoxHeader | null {
  if (offset + BOX_HEADER_SIZE > fileEnd) return null;
  const header = Buffer.alloc(BOX_HEADER_SIZE);
  if (fs.readSync(fd, header, 0, BOX_HEADER_SIZE, offset) < BOX_HEADER_SIZE) return null;
  let totalSize = header.readUInt32BE(0);
  const type = header.toString("latin1", 4, 8);
  let bodyStart = offset + BOX_HEADER_SIZE;
  if (totalSize === LARGE_SIZE_SUFFIX) {
    if (bodyStart + 8 > fileEnd) return null;
    const large = Buffer.alloc(8);
    if (fs.readSync(fd, large, 0, 8, bodyStart) < 8) return null;
    const high = BigInt(large.readUInt32BE(0));
    const low = BigInt(large.readUInt32BE(4));
    const size64 = (high << 32n) | low;
    if (size64 > BigInt(fileEnd - offset)) return null;
    const sizeNumber = Number(size64);
    if (!Number.isSafeInteger(sizeNumber)) return null;
    totalSize = sizeNumber;
    bodyStart += 8;
  } else if (totalSize === 0) {
    totalSize = fileEnd - offset;
  } else if (totalSize > fileEnd - offset) {
    return null;
  }
  if (totalSize < bodyStart - offset) return null;
  return { type, totalSize, bodyStart, bodySize: offset + totalSize - bodyStart };
}

function findBoxBody(
  fd: number,
  containerStart: number,
  containerEnd: number,
  wantedType: string,
  maxBytes = 64,
  budget: IterationBudget = { remaining: MAX_CONTAINER_ITERATIONS }
): Buffer | null {
  let offset = containerStart;
  while (offset < containerEnd) {
    if (!consumeIteration(budget)) return null;
    const header = readBoxHeader(fd, offset, containerEnd);
    if (!header || header.totalSize <= 0) return null;
    if (header.type === wantedType) {
      const body = Buffer.alloc(Math.min(header.bodySize, maxBytes));
      const read = fs.readSync(fd, body, 0, body.length, header.bodyStart);
      return body.subarray(0, read);
    }
    offset += header.totalSize;
  }
  return null;
}

/** mp4/mov/m4v：顶层找 moov，其内找 mvhd；返回 duration/timescale 秒。 */
export function mp4DurationSeconds(filePath: string): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const fileEnd = fs.fstatSync(fd).size;
    const budget: IterationBudget = { remaining: MAX_CONTAINER_ITERATIONS };
    let offset = 0;
    while (offset < fileEnd) {
      if (!consumeIteration(budget)) return undefined;
      const header = readBoxHeader(fd, offset, fileEnd);
      if (!header || header.totalSize <= 0) return undefined;
      if (header.type === "moov") {
        const mvhd = findBoxBody(fd, header.bodyStart, header.bodyStart + header.bodySize, "mvhd", 64, budget);
        if (!mvhd || mvhd.length < 20) return undefined;
        const version = mvhd[0]!;
        if (version !== 0 && version !== 1) return undefined;
        if (version === 1) {
          if (mvhd.length < 32) return undefined;
          const timescale = mvhd.readUInt32BE(20);
          const rawDuration = mvhd.readBigUInt64BE(24);
          if (timescale <= 0 || rawDuration === 0n || rawDuration === MP4_V1_UNKNOWN_DURATION) return undefined;
          const scaleBig = BigInt(timescale);
          const wholeSeconds = rawDuration / scaleBig;
          if (wholeSeconds > BigInt(MAX_MEDIA_DURATION_SECONDS)) return undefined;
          const remTicks = rawDuration % scaleBig;
          const seconds = Number(wholeSeconds) + Number(remTicks) / timescale;
          return isSafeMediaDurationSeconds(seconds) ? seconds : undefined;
        }
        const timescale = mvhd.readUInt32BE(12);
        const duration = mvhd.readUInt32BE(16);
        if (timescale <= 0 || duration <= 0 || duration === MP4_V0_UNKNOWN_DURATION) return undefined;
        const seconds = duration / timescale;
        return isSafeMediaDurationSeconds(seconds) ? seconds : undefined;
      }
      offset += header.totalSize;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * mp4/mov/m4v：moov 下各 trak 的 tkhd 里读轨道宽高（16.16 定点）。
 * 取第一个宽高非零的轨道（视频轨；音频轨宽高为零）。剪映草稿的视频素材
 * 记录 width/height 元数据，生成草稿时如实填写、探测不到就不写该字段。
 */
export function mp4VideoTrackSize(filePath: string): { width: number; height: number } | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const fileEnd = fs.fstatSync(fd).size;
    const budget: IterationBudget = { remaining: MAX_CONTAINER_ITERATIONS };
    let offset = 0;
    while (offset < fileEnd) {
      if (!consumeIteration(budget)) return undefined;
      const header = readBoxHeader(fd, offset, fileEnd);
      if (!header || header.totalSize <= 0) return undefined;
      if (header.type === "moov") {
        const moovEnd = header.bodyStart + header.bodySize;
        let trakOffset = header.bodyStart;
        while (trakOffset < moovEnd) {
          if (!consumeIteration(budget)) return undefined;
          const trak = readBoxHeader(fd, trakOffset, moovEnd);
          if (!trak || trak.totalSize <= 0) return undefined;
          if (trak.type === "trak") {
            // tkhd：version0 时 width/height 在 76/80（16.16 定点），version1 在 88/92。
            const tkhd = findBoxBody(fd, trak.bodyStart, trak.bodyStart + trak.bodySize, "tkhd", 96, budget);
            if (tkhd && tkhd.length >= 84) {
              const version = tkhd[0]!;
              if (version !== 0 && version !== 1) {
                trakOffset += trak.totalSize;
                continue;
              }
              const widthOffset = version === 1 ? 88 : 76;
              if (tkhd.length >= widthOffset + 8) {
                const width = tkhd.readUInt32BE(widthOffset) / 65536;
                const height = tkhd.readUInt32BE(widthOffset + 4) / 65536;
                if (width > 0 && height > 0) return { width, height };
              }
            }
          }
          trakOffset += trak.totalSize;
        }
        return undefined;
      }
      offset += header.totalSize;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** WAV：fmt 块取平均字节率，data 块取字节数，相除得秒。 */
export function wavDurationSeconds(filePath: string): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const riffHeader = Buffer.alloc(12);
    if (fs.readSync(fd, riffHeader, 0, 12, 0) < 12) return undefined;
    if (riffHeader.toString("latin1", 0, 4) !== "RIFF" || riffHeader.toString("latin1", 8, 12) !== "WAVE") {
      return undefined;
    }
    const fileEnd = fs.fstatSync(fd).size;
    const budget: IterationBudget = { remaining: MAX_CONTAINER_ITERATIONS };
    let offset = 12;
    let byteRate: number | undefined;
    let dataSize: number | undefined;
    while (offset + 8 <= fileEnd) {
      if (!consumeIteration(budget)) return undefined;
      const chunkHeader = Buffer.alloc(8);
      if (fs.readSync(fd, chunkHeader, 0, 8, offset) < 8) break;
      const chunkId = chunkHeader.toString("latin1", 0, 4);
      const chunkSize = chunkHeader.readUInt32LE(4);
      if (chunkId === "fmt ") {
        const fmt = Buffer.alloc(Math.min(chunkSize, 20));
        const read = fs.readSync(fd, fmt, 0, fmt.length, offset + 8);
        if (read >= 16) byteRate = fmt.readUInt32LE(8);
        if (dataSize !== undefined) break;
      } else if (chunkId === "data") {
        const remaining = Math.max(0, fileEnd - (offset + 8));
        if (chunkSize > remaining) return undefined;
        dataSize = chunkSize;
        if (byteRate !== undefined) break;
      }
      const nextOffset = offset + 8 + chunkSize + (chunkSize % 2);
      if (nextOffset <= offset) break;
      offset = nextOffset;
    }
    if (!byteRate || !dataSize || byteRate <= 0) return undefined;
    const seconds = dataSize / byteRate;
    return isSafeMediaDurationSeconds(seconds) ? seconds : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

const EBML_MAGIC_ID = "1a45dfa3";
const EBML_SEGMENT_ID = "18538067";
const EBML_INFO_ID = "1549a966";
const EBML_TIMESTAMP_SCALE_ID = "2ad7b1";
const EBML_DURATION_ID = "4489";
const EBML_MAX_ELEMENTS = 4096;

interface EbmlHeader {
  idHex: string;
  bodyStart: number;
  size: number | null;
}

function readEbmlVint(fd: number, offset: number, fileEnd: number, keepMarker: boolean): { length: number; raw: Buffer; value: bigint; unknown: boolean } | null {
  if (offset >= fileEnd) return null;
  const firstBuf = Buffer.alloc(1);
  if (fs.readSync(fd, firstBuf, 0, 1, offset) < 1) return null;
  const first = firstBuf[0]!;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > fileEnd) return null;
  const raw = Buffer.alloc(length);
  if (fs.readSync(fd, raw, 0, length, offset) < length) return null;
  if (keepMarker) {
    let value = 0n;
    for (let i = 0; i < length; i += 1) {
      value = (value << 8n) | BigInt(raw[i]!);
    }
    return { length, raw, value, unknown: false };
  }
  const firstMasked = raw[0]! & (mask - 1);
  let value = BigInt(firstMasked);
  let allOnes = firstMasked === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = raw[i]!;
    if (byte !== 0xff) allOnes = false;
    value = (value << 8n) | BigInt(byte);
  }
  return { length, raw, value, unknown: allOnes };
}

function readEbmlElementHeader(fd: number, offset: number, containerEnd: number): EbmlHeader | null {
  const id = readEbmlVint(fd, offset, containerEnd, true);
  if (!id || id.length > 4) return null;
  const sizePos = offset + id.length;
  const sz = readEbmlVint(fd, sizePos, containerEnd, false);
  if (!sz) return null;
  const bodyStart = sizePos + sz.length;
  if (sz.unknown) {
    return { idHex: id.raw.toString("hex"), bodyStart, size: null };
  }
  const remaining = BigInt(containerEnd - bodyStart);
  if (sz.value > remaining || sz.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { idHex: id.raw.toString("hex"), bodyStart, size: Number(sz.value) };
}

/** WebM/MKV（EBML/Matroska）：解析 Segment → Info → TimestampScale 与 Duration，返回秒。 */
export function webmDurationSeconds(filePath: string): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const fileEnd = fs.fstatSync(fd).size;
    if (fileEnd < 8) return undefined;
    const magic = Buffer.alloc(4);
    if (fs.readSync(fd, magic, 0, 4, 0) < 4 || magic.toString("hex") !== EBML_MAGIC_ID) {
      return undefined;
    }

    let offset = 0;
    let segmentBodyStart = -1;
    let segmentEnd = -1;
    for (let i = 0; i < EBML_MAX_ELEMENTS && offset < fileEnd; i += 1) {
      const header = readEbmlElementHeader(fd, offset, fileEnd);
      if (!header) return undefined;
      if (header.idHex === EBML_SEGMENT_ID) {
        segmentBodyStart = header.bodyStart;
        segmentEnd = header.size === null ? fileEnd : header.bodyStart + header.size;
        break;
      }
      if (header.size === null) return undefined;
      const nextOffset = header.bodyStart + header.size;
      if (nextOffset <= offset) return undefined;
      offset = nextOffset;
    }
    if (segmentBodyStart < 0 || segmentEnd <= segmentBodyStart) return undefined;

    let infoBodyStart = -1;
    let infoEnd = -1;
    let segOffset = segmentBodyStart;
    for (let i = 0; i < EBML_MAX_ELEMENTS && segOffset < segmentEnd; i += 1) {
      const child = readEbmlElementHeader(fd, segOffset, segmentEnd);
      if (!child) return undefined;
      if (child.idHex === EBML_INFO_ID) {
        if (child.size === null) return undefined;
        infoBodyStart = child.bodyStart;
        infoEnd = child.bodyStart + child.size;
        break;
      }
      if (child.size === null) return undefined;
      const nextOffset = child.bodyStart + child.size;
      if (nextOffset <= segOffset) return undefined;
      segOffset = nextOffset;
    }
    if (infoBodyStart < 0 || infoEnd <= infoBodyStart) return undefined;

    let timestampScale = 1_000_000;
    let duration: number | undefined;
    let infoOffset = infoBodyStart;
    for (let i = 0; i < EBML_MAX_ELEMENTS && infoOffset < infoEnd; i += 1) {
      const prop = readEbmlElementHeader(fd, infoOffset, infoEnd);
      if (!prop || prop.size === null) return undefined;
      const nextOffset = prop.bodyStart + prop.size;
      if (nextOffset <= infoOffset) return undefined;
      if (prop.idHex === EBML_TIMESTAMP_SCALE_ID && prop.size >= 1 && prop.size <= 8) {
        const buf = Buffer.alloc(prop.size);
        if (fs.readSync(fd, buf, 0, prop.size, prop.bodyStart) === prop.size) {
          let scale = 0n;
          for (let j = 0; j < prop.size; j += 1) {
            scale = (scale << 8n) | BigInt(buf[j]!);
          }
          const scaleNum = Number(scale);
          if (Number.isSafeInteger(scaleNum) && scaleNum > 0) {
            timestampScale = scaleNum;
          } else {
            return undefined;
          }
        }
      } else if (prop.idHex === EBML_DURATION_ID && (prop.size === 4 || prop.size === 8)) {
        const buf = Buffer.alloc(prop.size);
        if (fs.readSync(fd, buf, 0, prop.size, prop.bodyStart) === prop.size) {
          const raw = prop.size === 4 ? buf.readFloatBE(0) : buf.readDoubleBE(0);
          if (Number.isFinite(raw) && raw > 0) {
            duration = raw;
          }
        }
      }
      infoOffset = nextOffset;
    }
    if (duration === undefined || timestampScale <= 0) return undefined;
    const seconds = (duration * timestampScale) / 1_000_000_000;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** 按扩展名分发；不认识的容器返回 undefined（调用方显示「未知」）。 */
export function mediaDurationSeconds(filePath: string): number | undefined {
  if (/\.(mp4|mov|m4v)$/iu.test(filePath)) return mp4DurationSeconds(filePath);
  if (/\.wav$/iu.test(filePath)) return wavDurationSeconds(filePath);
  if (/\.(webm|mkv)$/iu.test(filePath)) return webmDurationSeconds(filePath);
  return undefined;
}
