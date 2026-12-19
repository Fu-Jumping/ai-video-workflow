// 纯 Node 图片头解析与多格式（JPEG / WebP VP8L / WebP VP8）像素解码器（无外部依赖、零外网、零 .exec 调用）。
import { inflateSync } from "node:zlib";

export interface DecodedRgbaImage {
  width: number;
  height: number;
  channels: 3 | 4;
  pixels: Buffer;
}

export type SupportedPublishImageFormat = "png" | "jpeg" | "webp" | "unknown";

export interface ParsedImageDimensions {
  width: number;
  height: number;
  format: SupportedPublishImageFormat;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DECODE_DIMENSION = 8192;
const MAX_DECODE_PIXELS = 8192 * 8192;

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/** 从 PNG / JPEG / WebP 文件头精确解析像素宽高。 */
export function parseMultiFormatDimensions(bytes: Buffer): ParsedImageDimensions {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const ihdrLength = bytes.readUInt32BE(8);
    const ihdrTag = bytes.subarray(12, 16).toString("ascii");
    if (ihdrTag !== "IHDR" || ihdrLength !== 13) {
      return { width: 0, height: 0, format: "unknown" };
    }
    return {
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      format: "png",
    };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 4 > bytes.length) break;
      const len = bytes.readUInt16BE(offset + 2);
      if (len < 2 || offset + 2 + len > bytes.length) break;
      if (((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) && len >= 7) {
        return {
          height: bytes.readUInt16BE(offset + 5),
          width: bytes.readUInt16BE(offset + 7),
          format: "jpeg",
        };
      }
      offset += 2 + len;
    }
    return { width: 0, height: 0, format: "jpeg" };
  }
  if (
    bytes.length >= 24
    && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const chunkId = bytes.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = bytes.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (chunkId === "VP8X" && dataStart + 10 <= bytes.length) {
        const w = 1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
        const h = 1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
        return { width: w, height: h, format: "webp" };
      }
      if (chunkId === "VP8 " && dataStart + 10 <= bytes.length) {
        if (bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
          const w = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
          const h = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
          return { width: w, height: h, format: "webp" };
        }
      }
      if (chunkId === "VP8L" && dataStart + 5 <= bytes.length && bytes[dataStart] === 0x2f) {
        const b0 = bytes[dataStart + 1]!;
        const b1 = bytes[dataStart + 2]!;
        const b2 = bytes[dataStart + 3]!;
        const b3 = bytes[dataStart + 4]!;
        const w = 1 + (b0 | ((b1 & 0x3f) << 8));
        const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
        return { width: w, height: h, format: "webp" };
      }
      offset = dataStart + chunkSize + (chunkSize & 1);
    }
    return { width: 0, height: 0, format: "webp" };
  }
  return { width: 0, height: 0, format: "unknown" };
}

/* ============================================================================
 * 1. Baseline / Extended Sequential JPEG 解码（SOF0 / SOF1）
 * ============================================================================ */

const JPEG_ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

interface JpegHuffmanTable {
  maxCode: Int32Array;
  valPtr: Int32Array;
  minCode: Int32Array;
  values: Uint8Array;
}

function buildJpegHuffman(bits: Uint8Array, values: Uint8Array): JpegHuffmanTable {
  const maxCode = new Int32Array(17).fill(-1);
  const minCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let i = 1; i <= 16; i += 1) {
    const count = bits[i - 1] ?? 0;
    if (count > 0) {
      valPtr[i] = k;
      minCode[i] = code;
      code += count - 1;
      maxCode[i] = code;
      code += 1;
      k += count;
    }
    code <<= 1;
  }
  return { maxCode, valPtr, minCode, values };
}

class JpegBitReader {
  private bitBuf = 0;
  private bitLen = 0;
  constructor(private readonly data: Buffer, public pos: number) {}

  nextBit(): number {
    if (this.bitLen === 0) {
      if (this.pos >= this.data.length) {
        throw new Error("JPEG 比特流意外结束。");
      }
      let b = this.data[this.pos++]!;
      if (b === 0xff) {
        while (this.pos < this.data.length && this.data[this.pos] === 0xff) {
          this.pos += 1;
        }
        const marker = this.pos < this.data.length ? this.data[this.pos]! : 0;
        if (marker === 0x00) {
          this.pos += 1;
        } else if (marker >= 0xd0 && marker <= 0xd7) {
          this.pos += 1;
          b = this.pos < this.data.length ? this.data[this.pos++]! : 0;
        } else if (marker === 0xd9) {
          b = 0;
        } else {
          this.pos += 1;
        }
      }
      this.bitBuf = b;
      this.bitLen = 8;
    }
    this.bitLen -= 1;
    return (this.bitBuf >> this.bitLen) & 1;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      val = (val << 1) | this.nextBit();
    }
    return val;
  }

  decodeHuffman(table: JpegHuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      code = (code << 1) | this.nextBit();
      if (code <= table.maxCode[len]!) {
        const idx = table.valPtr[len]! + (code - table.minCode[len]!);
        return table.values[idx] ?? 0;
      }
    }
    throw new Error("JPEG 霍夫曼编码超出合法长度。");
  }

  receiveExtend(n: number): number {
    if (n === 0) return 0;
    const val = this.readBits(n);
    const threshold = 1 << (n - 1);
    return val < threshold ? val - (1 << n) + 1 : val;
  }

  alignRestart(): void {
    this.bitBuf = 0;
    this.bitLen = 0;
    if (this.pos + 1 < this.data.length && this.data[this.pos] === 0xff) {
      const m = this.data[this.pos + 1]!;
      if (m >= 0xd0 && m <= 0xd7) {
        this.pos += 2;
      }
    }
  }
}

const COS_TABLE = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u += 1) {
    const cu = u === 0 ? 1 / Math.SQRT2 : 1;
    for (let x = 0; x < 8; x += 1) {
      table[u * 8 + x] = cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

function idct8x8(block: Int32Array, out: Uint8Array, stride: number, outOffset: number): void {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y += 1) {
    for (let u = 0; u < 8; u += 1) {
      let sum = 0;
      for (let x = 0; x < 8; x += 1) {
        sum += block[y * 8 + x]! * COS_TABLE[x * 8 + u]!;
      }
      tmp[y * 8 + u] = sum;
    }
  }
  for (let x = 0; x < 8; x += 1) {
    for (let y = 0; y < 8; y += 1) {
      let sum = 0;
      for (let v = 0; v < 8; v += 1) {
        sum += tmp[v * 8 + x]! * COS_TABLE[v * 8 + y]!;
      }
      out[outOffset + y * stride + x] = clampByte(sum * 0.25 + 128);
    }
  }
}

export function decodeJpegPixels(bytes: Buffer): DecodedRgbaImage {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("不是有效的 JPEG 文件头。");
  }
  const quantTables: Array<Uint16Array | undefined> = [];
  const dcTables: Array<JpegHuffmanTable | undefined> = [];
  const acTables: Array<JpegHuffmanTable | undefined> = [];
  let width = 0;
  let height = 0;
  let precision = 8;
  let restartInterval = 0;
  const components: Array<{ id: number; h: number; v: number; qId: number; blocks?: Uint8Array }> = [];
  let offset = 2;
  let sosOffset = -1;
  const scanComps: Array<{ compIdx: number; dcId: number; acId: number }> = [];

  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.length) break;
    const len = bytes.readUInt16BE(offset + 2);
    const segStart = offset + 4;
    const segEnd = offset + 2 + len;
    if (len < 2 || segEnd > bytes.length) {
      throw new Error("JPEG 分段长度越界。");
    }

    if (marker === 0xdb) {
      let p = segStart;
      while (p < segEnd) {
        const info = bytes[p++]!;
        const pQ = info >> 4;
        const id = info & 0x0f;
        const table = new Uint16Array(64);
        for (let i = 0; i < 64; i += 1) {
          if (pQ === 0) {
            table[JPEG_ZIGZAG[i]!] = bytes[p++]!;
          } else {
            table[JPEG_ZIGZAG[i]!] = bytes.readUInt16BE(p);
            p += 2;
          }
        }
        quantTables[id] = table;
      }
    } else if (marker === 0xc4) {
      let p = segStart;
      while (p < segEnd) {
        const info = bytes[p++]!;
        const tc = info >> 4;
        const th = info & 0x0f;
        const bits = bytes.subarray(p, p + 16);
        p += 16;
        let count = 0;
        for (let i = 0; i < 16; i += 1) count += bits[i]!;
        const vals = bytes.subarray(p, p + count);
        p += count;
        const table = buildJpegHuffman(bits, vals);
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      if (len < 8) {
        throw new Error("JPEG SOF 分段长度不足。");
      }
      precision = bytes[segStart]!;
      height = bytes.readUInt16BE(segStart + 1);
      width = bytes.readUInt16BE(segStart + 3);
      const numComps = bytes[segStart + 5]!;
      if (segStart + 6 + numComps * 3 > segEnd) {
        throw new Error("JPEG SOF 分量表越界。");
      }
      for (let i = 0; i < numComps; i += 1) {
        const base = segStart + 6 + i * 3;
        const id = bytes[base]!;
        const hv = bytes[base + 1]!;
        const qId = bytes[base + 2]!;
        const h = hv >> 4;
        const v = hv & 0x0f;
        if (h <= 0 || h > 4 || v <= 0 || v > 4) {
          throw new Error("JPEG 采样因子非法。");
        }
        components.push({ id, h, v, qId });
      }
    } else if (marker === 0xc2) {
      throw new Error("当前离线纯节点解码暂不支持渐进式 JPEG（SOF2），请在界面预览裁切或另存为基线 JPEG/PNG。");
    } else if (marker === 0xdd) {
      restartInterval = bytes.readUInt16BE(segStart);
    } else if (marker === 0xda) {
      const ns = bytes[segStart]!;
      for (let i = 0; i < ns; i += 1) {
        const cId = bytes[segStart + 1 + i * 2]!;
        const tbl = bytes[segStart + 2 + i * 2]!;
        const compIdx = components.findIndex((c) => c.id === cId);
        if (compIdx < 0) throw new Error("JPEG SOS 分量编号不匹配。");
        scanComps.push({ compIdx, dcId: tbl >> 4, acId: tbl & 0x0f });
      }
      sosOffset = segEnd;
      break;
    }

    offset = segEnd;
  }

  if (
    sosOffset < 0 ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_DECODE_DIMENSION ||
    height > MAX_DECODE_DIMENSION ||
    width * height > MAX_DECODE_PIXELS ||
    precision !== 8 ||
    (components.length !== 1 && components.length !== 3)
  ) {
    throw new Error("JPEG 图像缺少有效基线帧头、尺寸超限或色彩分量不受支持。");
  }

  let maxH = 1;
  let maxV = 1;
  for (const comp of components) {
    maxH = Math.max(maxH, comp.h);
    maxV = Math.max(maxV, comp.v);
  }
  const mcuW = maxH * 8;
  const mcuH = maxV * 8;
  const mcuCols = Math.ceil(width / mcuW);
  const mcuRows = Math.ceil(height / mcuH);

  for (const comp of components) {
    comp.blocks = new Uint8Array(mcuCols * comp.h * 8 * mcuRows * comp.v * 8);
  }

  const reader = new JpegBitReader(bytes, sosOffset);
  const prevDc = new Int32Array(components.length);
  const coeffs = new Int32Array(64);
  let mcuDone = 0;

  for (let mr = 0; mr < mcuRows; mr += 1) {
    for (let mc = 0; mc < mcuCols; mc += 1) {
      if (restartInterval > 0 && mcuDone > 0 && mcuDone % restartInterval === 0) {
        prevDc.fill(0);
        reader.alignRestart();
      }
      for (const sc of scanComps) {
        const comp = components[sc.compIdx]!;
        const qTable = quantTables[comp.qId];
        const dcTable = dcTables[sc.dcId];
        const acTable = acTables[sc.acId];
        if (!qTable || !dcTable || !acTable || !comp.blocks) {
          throw new Error("JPEG 缺少量化表或霍夫曼表。");
        }
        const stride = mcuCols * comp.h * 8;
        for (let bv = 0; bv < comp.v; bv += 1) {
          for (let bh = 0; bh < comp.h; bh += 1) {
            coeffs.fill(0);
            const dcLen = reader.decodeHuffman(dcTable);
            const dcDiff = reader.receiveExtend(dcLen);
            prevDc[sc.compIdx] = prevDc[sc.compIdx]! + dcDiff;
            coeffs[0] = prevDc[sc.compIdx]! * qTable[0]!;

            let k = 1;
            while (k < 64) {
              const rs = reader.decodeHuffman(acTable);
              if (rs === 0) break;
              const run = rs >> 4;
              const size = rs & 0x0f;
              if (size === 0) {
                if (run === 15) {
                  k += 16;
                  continue;
                }
                break;
              }
              k += run;
              if (k >= 64) break;
              const val = reader.receiveExtend(size);
              const zzIdx = JPEG_ZIGZAG[k]!;
              coeffs[zzIdx] = val * qTable[zzIdx]!;
              k += 1;
            }

            const bx = (mc * comp.h + bh) * 8;
            const by = (mr * comp.v + bv) * 8;
            idct8x8(coeffs, comp.blocks, stride, by * stride + bx);
          }
        }
      }
      mcuDone += 1;
    }
  }

  const pixels = Buffer.alloc(width * height * 3);
  if (components.length === 1) {
    const c0 = components[0]!;
    const stride = mcuCols * c0.h * 8;
    const plane = c0.blocks!;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = plane[y * stride + x]!;
        const dst = (y * width + x) * 3;
        pixels[dst] = v;
        pixels[dst + 1] = v;
        pixels[dst + 2] = v;
      }
    }
    return { width, height, channels: 3, pixels };
  }

  const cy = components[0]!;
  const cb = components[1]!;
  const cr = components[2]!;
  const syStride = mcuCols * cy.h * 8;
  const sbStride = mcuCols * cb.h * 8;
  const srStride = mcuCols * cr.h * 8;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const yx = Math.floor((x * cy.h) / maxH);
      const yy = Math.floor((y * cy.v) / maxV);
      const bx = Math.floor((x * cb.h) / maxH);
      const by = Math.floor((y * cb.v) / maxV);
      const rx = Math.floor((x * cr.h) / maxH);
      const ry = Math.floor((y * cr.v) / maxV);

      const Y = cy.blocks![yy * syStride + yx]!;
      const Cb = cb.blocks![by * sbStride + bx]! - 128;
      const Cr = cr.blocks![ry * srStride + rx]! - 128;
      const dst = (y * width + x) * 3;
      pixels[dst] = clampByte(Y + 1.402 * Cr);
      pixels[dst + 1] = clampByte(Y - 0.344136 * Cb - 0.714136 * Cr);
      pixels[dst + 2] = clampByte(Y + 1.772 * Cb);
    }
  }

  return { width, height, channels: 3, pixels };
}

/* ============================================================================
 * 2. WebP 解码（VP8L 无损 + VP8 关键帧 + VP8X/ALPH 容器）
 * ============================================================================ */

class Vp8lBitReader {
  private bitPos = 0;
  constructor(private readonly data: Buffer) {}

  readBits(n: number): number {
    if (n === 0) return 0;
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      const byteIdx = this.bitPos >> 3;
      if (byteIdx >= this.data.length) throw new Error("VP8L 比特流意外截断。");
      const bit = (this.data[byteIdx]! >> (this.bitPos & 7)) & 1;
      val |= bit << i;
      this.bitPos += 1;
    }
    return val;
  }

  peekBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      const pos = this.bitPos + i;
      const byteIdx = pos >> 3;
      if (byteIdx >= this.data.length) break;
      const bit = (this.data[byteIdx]! >> (pos & 7)) & 1;
      val |= bit << i;
    }
    return val;
  }

  skipBits(n: number): void {
    this.bitPos += n;
  }
}

interface Vp8lHuffTree {
  singleSymbol?: number;
  codes: Map<number, number>;
  maxLen: number;
  byLen: Array<Map<number, number>>;
}

function buildVp8lHuffmanFromLengths(codeLengths: Int32Array): Vp8lHuffTree {
  const nonZero: number[] = [];
  let maxLen = 0;
  for (let s = 0; s < codeLengths.length; s += 1) {
    const l = codeLengths[s]!;
    if (l > 0) {
      nonZero.push(s);
      if (l > maxLen) maxLen = l;
    }
  }
  if (nonZero.length <= 1) {
    return {
      singleSymbol: nonZero[0] ?? 0,
      codes: new Map(),
      maxLen: 0,
      byLen: [],
    };
  }
  const blCount = new Int32Array(maxLen + 1);
  for (const s of nonZero) {
    blCount[codeLengths[s]!] += 1;
  }
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits += 1) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const byLen: Array<Map<number, number>> = Array.from({ length: maxLen + 1 }, () => new Map());
  for (let s = 0; s < codeLengths.length; s += 1) {
    const len = codeLengths[s]!;
    if (len > 0) {
      const c = nextCode[len]!;
      nextCode[len] += 1;
      byLen[len]!.set(c, s);
    }
  }
  return { codes: new Map(), maxLen, byLen };
}

function readVp8lSymbol(reader: Vp8lBitReader, tree: Vp8lHuffTree): number {
  if (tree.singleSymbol !== undefined) return tree.singleSymbol;
  let code = 0;
  for (let len = 1; len <= tree.maxLen; len += 1) {
    code = (code << 1) | reader.readBits(1);
    const sym = tree.byLen[len]!.get(code);
    if (sym !== undefined) return sym;
  }
  throw new Error("VP8L 霍夫曼符号解析失败。");
}

const VP8L_CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function readVp8lHuffmanCode(reader: Vp8lBitReader, alphabetSize: number): Vp8lHuffTree {
  const isSimple = reader.readBits(1);
  if (isSimple === 1) {
    const numSymbols = reader.readBits(1) + 1;
    const isFirst8Bits = reader.readBits(1);
    const sym0 = reader.readBits(isFirst8Bits ? 8 : 1);
    if (numSymbols === 1) {
      return { singleSymbol: sym0, codes: new Map(), maxLen: 0, byLen: [] };
    }
    const sym1 = reader.readBits(8);
    const lengths = new Int32Array(Math.max(alphabetSize, Math.max(sym0, sym1) + 1));
    lengths[sym0] = 1;
    lengths[sym1] = 1;
    return buildVp8lHuffmanFromLengths(lengths);
  }

  const numCodeLengthCodes = reader.readBits(4) + 4;
  const codeLenCodeLengths = new Int32Array(19);
  for (let i = 0; i < numCodeLengthCodes; i += 1) {
    codeLenCodeLengths[VP8L_CODE_LENGTH_ORDER[i]!] = reader.readBits(3);
  }
  const codeLenTree = buildVp8lHuffmanFromLengths(codeLenCodeLengths);

  let maxSymbol = alphabetSize;
  const useMaxSymbol = reader.readBits(1);
  if (useMaxSymbol === 1) {
    const lengthNbits = 2 + 2 * reader.readBits(3);
    maxSymbol = 2 + reader.readBits(lengthNbits);
  }

  const codeLengths = new Int32Array(alphabetSize);
  let prevCodeLen = 8;
  let symIdx = 0;
  let count = 0;
  while (symIdx < alphabetSize && count < maxSymbol) {
    const code = readVp8lSymbol(reader, codeLenTree);
    count += 1;
    if (code < 16) {
      codeLengths[symIdx++] = code;
      if (code !== 0) prevCodeLen = code;
    } else {
      let repeat = 0;
      let repeatVal = 0;
      if (code === 16) {
        repeat = 3 + reader.readBits(2);
        repeatVal = prevCodeLen;
      } else if (code === 17) {
        repeat = 3 + reader.readBits(3);
      } else {
        repeat = 11 + reader.readBits(7);
      }
      for (let r = 0; r < repeat && symIdx < alphabetSize; r += 1) {
        codeLengths[symIdx++] = repeatVal;
      }
    }
  }
  return buildVp8lHuffmanFromLengths(codeLengths);
}

const VP8L_DIST_MAP: Array<[number, number]> = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2], [-1, 2],
  [2, 1], [-2, 1], [2, 2], [-2, 2], [0, 3], [3, 0], [1, 3], [-1, 3],
  [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2], [-3, 2], [0, 4], [4, 0],
  [1, 4], [-1, 4], [4, 1], [-4, 1], [3, 3], [-3, 3], [2, 4], [-2, 4],
  [4, 2], [-4, 2], [0, 5], [5, 0], [1, 5], [-1, 5], [5, 1], [-5, 1],
  [3, 4], [-3, 4], [4, 3], [-4, 3], [2, 5], [-2, 5], [5, 2], [-5, 2],
  [0, 6], [6, 0], [1, 6], [-1, 6], [6, 1], [-6, 1], [4, 4], [-4, 4],
  [3, 5], [-3, 5], [5, 3], [-5, 3], [2, 6], [-2, 6], [6, 2], [-6, 2],
  [0, 7], [7, 0], [1, 7], [-1, 7], [7, 1], [-7, 1], [4, 5], [-4, 5],
  [5, 4], [-5, 4], [3, 6], [-3, 6], [6, 3], [-6, 3], [2, 7], [-2, 7],
  [7, 2], [-7, 2], [0, 8], [8, 0], [1, 8], [-1, 8], [8, 1], [-8, 1],
  [4, 6], [-4, 6], [6, 4], [-6, 4], [5, 5], [-5, 5], [3, 7], [-3, 7],
  [7, 3], [-7, 3], [2, 8], [-2, 8], [8, 2], [-8, 2], [4, 7], [-4, 7],
  [7, 4], [-7, 4], [5, 6], [-5, 6], [6, 5], [-6, 5], [3, 8], [-3, 8],
  [8, 3], [-8, 3], [4, 8], [-4, 8], [8, 4], [-8, 4], [5, 7], [-5, 7],
];

function decodeVp8lLzPrefix(reader: Vp8lBitReader, prefixCode: number): number {
  if (prefixCode < 4) return prefixCode + 1;
  const extraBits = (prefixCode - 2) >> 1;
  const offset = (2 + (prefixCode & 1)) << extraBits;
  return offset + reader.readBits(extraBits) + 1;
}

function addArgbBytes(a: number, b: number): number {
  return (a + b) & 0xff;
}

function clampAddSubFull(a: number, b: number, c: number): number {
  const v = a + b - c;
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clampAddSubHalf(a: number, b: number): number {
  const v = a + Math.trunc((a - b) / 2);
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function avg2(a: number, b: number): number {
  return (a + b) >> 1;
}

function selectPred(l: number, t: number, tl: number): number {
  const pa = (t >>> 24) - (tl >>> 24);
  const pb = (l >>> 24) - (tl >>> 24);
  const pA = Math.abs(pa) + Math.abs(((t >> 16) & 0xff) - ((tl >> 16) & 0xff)) + Math.abs(((t >> 8) & 0xff) - ((tl >> 8) & 0xff)) + Math.abs((t & 0xff) - (tl & 0xff));
  const pB = Math.abs(pb) + Math.abs(((l >> 16) & 0xff) - ((tl >> 16) & 0xff)) + Math.abs(((l >> 8) & 0xff) - ((tl >> 8) & 0xff)) + Math.abs((l & 0xff) - (tl & 0xff));
  return pA <= pB ? l : t;
}

function applyPredictor(mode: number, l: number, t: number, tl: number, tr: number): number {
  const aL = (l >>> 24) & 0xff;
  const rL = (l >>> 16) & 0xff;
  const gL = (l >>> 8) & 0xff;
  const bL = l & 0xff;
  const aT = (t >>> 24) & 0xff;
  const rT = (t >>> 16) & 0xff;
  const gT = (t >>> 8) & 0xff;
  const bT = t & 0xff;
  const aTL = (tl >>> 24) & 0xff;
  const rTL = (tl >>> 16) & 0xff;
  const gTL = (tl >>> 8) & 0xff;
  const bTL = tl & 0xff;
  const aTR = (tr >>> 24) & 0xff;
  const rTR = (tr >>> 16) & 0xff;
  const gTR = (tr >>> 8) & 0xff;
  const bTR = tr & 0xff;

  let A = 0;
  let R = 0;
  let G = 0;
  let B = 0;

  switch (mode) {
    case 0:
      return 0xff000000;
    case 1:
      return l;
    case 2:
      return t;
    case 3:
      return tr;
    case 4:
      return tl;
    case 5:
      A = avg2(avg2(aL, aTR), aT);
      R = avg2(avg2(rL, rTR), rT);
      G = avg2(avg2(gL, gTR), gT);
      B = avg2(avg2(bL, bTR), bT);
      break;
    case 6:
      A = avg2(aL, aTL);
      R = avg2(rL, rTL);
      G = avg2(gL, gTL);
      B = avg2(bL, bTL);
      break;
    case 7:
      A = avg2(aL, aT);
      R = avg2(rL, rT);
      G = avg2(gL, gT);
      B = avg2(bL, bT);
      break;
    case 8:
      A = avg2(aTL, aT);
      R = avg2(rTL, rT);
      G = avg2(gTL, gT);
      B = avg2(bTL, bT);
      break;
    case 9:
      A = avg2(aT, aTR);
      R = avg2(rT, rTR);
      G = avg2(gT, gTR);
      B = avg2(bT, bTR);
      break;
    case 10:
      A = avg2(avg2(aL, aTL), avg2(aT, aTR));
      R = avg2(avg2(rL, rTL), avg2(rT, rTR));
      G = avg2(avg2(gL, gTL), avg2(gT, gTR));
      B = avg2(avg2(bL, bTL), avg2(bT, bTR));
      break;
    case 11:
      return selectPred(l, t, tl);
    case 12:
      A = clampAddSubFull(aL, aT, aTL);
      R = clampAddSubFull(rL, rT, rTL);
      G = clampAddSubFull(gL, gT, gTL);
      B = clampAddSubFull(bL, bT, bTL);
      break;
    case 13: {
      const la = avg2(aL, aT);
      const lr = avg2(rL, rT);
      const lg = avg2(gL, gT);
      const lb = avg2(bL, bT);
      A = clampAddSubHalf(la, aTL);
      R = clampAddSubHalf(lr, rTL);
      G = clampAddSubHalf(lg, gTL);
      B = clampAddSubHalf(lb, bTL);
      break;
    }
    default:
      return 0xff000000;
  }
  return ((A & 0xff) << 24) | ((R & 0xff) << 16) | ((G & 0xff) << 8) | (B & 0xff);
}

interface Vp8lTransform {
  type: number;
  bits?: number;
  xSize?: number;
  data?: Uint32Array;
  colorMapSize?: number;
}

function decodeVp8lImageData(reader: Vp8lBitReader, width: number, height: number, isMain: boolean): Uint32Array {
  const transforms: Vp8lTransform[] = [];
  let effectiveW = width;

  if (isMain) {
    while (reader.readBits(1) === 1) {
      const type = reader.readBits(2);
      if (type === 0 || type === 1) {
        const bits = reader.readBits(3) + 2;
        const blockW = Math.ceil(effectiveW / (1 << bits));
        const blockH = Math.ceil(height / (1 << bits));
        const data = decodeVp8lImageData(reader, blockW, blockH, false);
        transforms.push({ type, bits, xSize: blockW, data });
      } else if (type === 2) {
        transforms.push({ type });
      } else {
        const colorMapSize = reader.readBits(8) + 1;
        const data = decodeVp8lImageData(reader, colorMapSize, 1, false);
        for (let i = 1; i < colorMapSize; i += 1) {
          const prev = data[i - 1]!;
          const cur = data[i]!;
          const a = addArgbBytes((prev >>> 24) & 0xff, (cur >>> 24) & 0xff);
          const r = addArgbBytes((prev >>> 16) & 0xff, (cur >>> 16) & 0xff);
          const g = addArgbBytes((prev >>> 8) & 0xff, (cur >>> 8) & 0xff);
          const b = addArgbBytes(prev & 0xff, cur & 0xff);
          data[i] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
        }
        const widthBits = colorMapSize <= 2 ? 3 : colorMapSize <= 4 ? 2 : colorMapSize <= 16 ? 1 : 0;
        transforms.push({ type, bits: widthBits, colorMapSize, data });
        effectiveW = Math.ceil(effectiveW / (1 << widthBits));
      }
    }
  }

  const useColorCache = reader.readBits(1);
  const colorCacheBits = useColorCache === 1 ? reader.readBits(4) : 0;
  const colorCacheSize = colorCacheBits > 0 ? 1 << colorCacheBits : 0;
  const colorCache = colorCacheSize > 0 ? new Uint32Array(colorCacheSize) : null;

  let huffMetaBits = 0;
  let huffMetaX = 1;
  let huffMetaData: Uint32Array | null = null;
  let numHuffGroups = 1;
  if (isMain && reader.readBits(1) === 1) {
    huffMetaBits = reader.readBits(3) + 2;
    huffMetaX = Math.ceil(effectiveW / (1 << huffMetaBits));
    const huffMetaY = Math.ceil(height / (1 << huffMetaBits));
    huffMetaData = decodeVp8lImageData(reader, huffMetaX, huffMetaY, false);
    for (let i = 0; i < huffMetaData.length; i += 1) {
      const metaGroup = (huffMetaData[i]! >>> 8) & 0xffff;
      if (metaGroup + 1 > numHuffGroups) numHuffGroups = metaGroup + 1;
    }
  }

  const groups: Array<[Vp8lHuffTree, Vp8lHuffTree, Vp8lHuffTree, Vp8lHuffTree, Vp8lHuffTree]> = [];
  for (let i = 0; i < numHuffGroups; i += 1) {
    const tGreen = readVp8lHuffmanCode(reader, 256 + 24 + colorCacheSize);
    const tRed = readVp8lHuffmanCode(reader, 256);
    const tBlue = readVp8lHuffmanCode(reader, 256);
    const tAlpha = readVp8lHuffmanCode(reader, 256);
    const tDist = readVp8lHuffmanCode(reader, 40);
    groups.push([tGreen, tRed, tBlue, tAlpha, tDist]);
  }

  const totalPixels = effectiveW * height;
  const argb = new Uint32Array(totalPixels);
  let idx = 0;
  while (idx < totalPixels) {
    const x = idx % effectiveW;
    const y = Math.floor(idx / effectiveW);
    const groupId = huffMetaData !== null
      ? ((huffMetaData[Math.floor(y >> huffMetaBits) * huffMetaX + Math.floor(x >> huffMetaBits)]! >>> 8) & 0xffff)
      : 0;
    const [tGreen, tRed, tBlue, tAlpha, tDist] = groups[groupId]!;
    const sym = readVp8lSymbol(reader, tGreen);

    if (sym < 256) {
      const red = readVp8lSymbol(reader, tRed);
      const blue = readVp8lSymbol(reader, tBlue);
      const alpha = readVp8lSymbol(reader, tAlpha);
      const px = ((alpha << 24) | (red << 16) | (sym << 8) | blue) >>> 0;
      argb[idx++] = px;
      if (colorCache) {
        const hash = (Math.imul(px, 0x1e35a7bd) >>> (32 - colorCacheBits));
        colorCache[hash] = px;
      }
    } else if (sym < 256 + 24) {
      const length = decodeVp8lLzPrefix(reader, sym - 256);
      const distCode = readVp8lSymbol(reader, tDist);
      const distPrefix = decodeVp8lLzPrefix(reader, distCode);
      let distance = 1;
      if (distPrefix <= 120) {
        const [dx, dy] = VP8L_DIST_MAP[distPrefix - 1]!;
        distance = Math.max(1, dx + dy * effectiveW);
      } else {
        distance = distPrefix - 120;
      }
      for (let k = 0; k < length && idx < totalPixels; k += 1) {
        const px = idx >= distance ? argb[idx - distance]! : 0;
        argb[idx++] = px;
        if (colorCache) {
          const hash = (Math.imul(px, 0x1e35a7bd) >>> (32 - colorCacheBits));
          colorCache[hash] = px;
        }
      }
    } else {
      const px = colorCache ? colorCache[sym - (256 + 24)]! : 0;
      argb[idx++] = px;
    }
  }

  // 按逆序还原全部变换
  let current = argb;
  let curW = effectiveW;
  for (let tIdx = transforms.length - 1; tIdx >= 0; tIdx -= 1) {
    const tr = transforms[tIdx]!;
    if (tr.type === 3 && tr.data !== undefined) {
      const widthBits = tr.bits ?? 0;
      const mask = (1 << widthBits) - 1;
      const out = new Uint32Array(width * height);
      const bitsPerPx = 8 >> widthBits;
      const pxMask = (1 << bitsPerPx) - 1;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const packed = current[y * curW + (x >> widthBits)]!;
          const paletteIdx = ((packed >> 8) & 0xff) >> ((x & mask) * bitsPerPx) & pxMask;
          out[y * width + x] = paletteIdx < tr.data.length ? tr.data[paletteIdx]! : 0;
        }
      }
      current = out;
      curW = width;
    } else if (tr.type === 2) {
      for (let i = 0; i < current.length; i += 1) {
        const px = current[i]!;
        const g = (px >>> 8) & 0xff;
        const r = addArgbBytes((px >>> 16) & 0xff, g);
        const b = addArgbBytes(px & 0xff, g);
        current[i] = ((px & 0xff00ff00) | (r << 16) | b) >>> 0;
      }
    } else if (tr.type === 1 && tr.data !== undefined && tr.bits !== undefined && tr.xSize !== undefined) {
      const signedByte = (v: number) => ((v & 0xff) << 24) >> 24;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < curW; x += 1) {
          const ct = tr.data[(y >> tr.bits) * tr.xSize + (x >> tr.bits)]!;
          const greenToRed = signedByte(ct & 0xff);
          const greenToBlue = signedByte((ct >>> 8) & 0xff);
          const redToBlue = signedByte((ct >>> 16) & 0xff);
          const px = current[y * curW + x]!;
          const g = signedByte((px >>> 8) & 0xff);
          let r = (px >>> 16) & 0xff;
          let b = px & 0xff;
          r = (r + ((greenToRed * g) >> 5)) & 0xff;
          b = (b + ((greenToBlue * g) >> 5) + ((redToBlue * signedByte(r)) >> 5)) & 0xff;
          current[y * curW + x] = ((px & 0xff00ff00) | (r << 16) | b) >>> 0;
        }
      }
    } else if (tr.type === 0 && tr.data !== undefined && tr.bits !== undefined && tr.xSize !== undefined) {
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < curW; x += 1) {
          const i = y * curW + x;
          let pred = 0;
          if (x === 0 && y === 0) {
            pred = 0xff000000;
          } else if (y === 0) {
            pred = current[i - 1]!;
          } else if (x === 0) {
            pred = current[i - curW]!;
          } else {
            const mode = (tr.data[(y >> tr.bits) * tr.xSize + (x >> tr.bits)]! >>> 8) & 0xff;
            const trPx = x + 1 < curW ? current[i - curW + 1]! : current[i - curW]!;
            pred = applyPredictor(mode, current[i - 1]!, current[i - curW]!, current[i - curW - 1]!, trPx);
          }
          const res = current[i]!;
          const a = addArgbBytes((res >>> 24) & 0xff, (pred >>> 24) & 0xff);
          const r = addArgbBytes((res >>> 16) & 0xff, (pred >>> 16) & 0xff);
          const g = addArgbBytes((res >>> 8) & 0xff, (pred >>> 8) & 0xff);
          const b = addArgbBytes(res & 0xff, pred & 0xff);
          current[i] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
        }
      }
    }
  }

  return current;
}

function decodeVp8lPayload(payload: Buffer): DecodedRgbaImage {
  if (payload.length < 5 || payload[0] !== 0x2f) {
    throw new Error("无效的 WebP VP8L 签名。");
  }
  const b0 = payload[1]!;
  const b1 = payload[2]!;
  const b2 = payload[3]!;
  const b3 = payload[4]!;
  const width = 1 + (b0 | ((b1 & 0x3f) << 8));
  const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
  if (width <= 0 || height <= 0 || width > MAX_DECODE_DIMENSION || height > MAX_DECODE_DIMENSION || width * height > MAX_DECODE_PIXELS) {
    throw new Error("WebP VP8L 尺寸超出可处理范围。");
  }
  const hasAlpha = (b3 & 0x10) !== 0;
  const reader = new Vp8lBitReader(payload.subarray(5));
  const argb = decodeVp8lImageData(reader, width, height, true);
  const channels: 3 | 4 = hasAlpha ? 4 : 3;
  const pixels = Buffer.alloc(width * height * channels);
  for (let i = 0; i < width * height; i += 1) {
    const px = argb[i]!;
    const d = i * channels;
    pixels[d] = (px >>> 16) & 0xff;
    pixels[d + 1] = (px >>> 8) & 0xff;
    pixels[d + 2] = px & 0xff;
    if (channels === 4) pixels[d + 3] = (px >>> 24) & 0xff;
  }
  return { width, height, channels, pixels };
}

/* ============================================================================
 * 3. WebP 有损关键帧 VP8（RFC 6386）最小核心解码器
 * ============================================================================ */

class Vp8BoolDecoder {
  private range = 255;
  private bottom = 0;
  private bitCount = 0;
  private offset = 0;
  constructor(private readonly buf: Buffer, startOffset = 0) {
    this.offset = startOffset;
    if (this.offset + 1 < this.buf.length) {
      this.bottom = ((this.buf[this.offset]! << 8) | this.buf[this.offset + 1]!) >>> 0;
      this.offset += 2;
    } else if (this.offset < this.buf.length) {
      this.bottom = (this.buf[this.offset]! << 8) >>> 0;
      this.offset += 1;
    }
  }

  readBool(prob = 128): number {
    const split = 1 + (((this.range - 1) * prob) >> 8);
    const bigSplit = split << 8;
    let retval = 0;
    if (this.bottom >= bigSplit) {
      retval = 1;
      this.range -= split;
      this.bottom -= bigSplit;
    } else {
      this.range = split;
    }
    while (this.range < 128) {
      this.range <<= 1;
      this.bottom = (this.bottom << 1) & 0xffff;
      this.bitCount += 1;
      if (this.bitCount === 8) {
        this.bitCount = 0;
        if (this.offset < this.buf.length) {
          this.bottom |= this.buf[this.offset++]!;
        }
      }
    }
    return retval;
  }

  readLiteral(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      v = (v << 1) | this.readBool(128);
    }
    return v;
  }

  readSignedLiteral(n: number): number {
    const v = this.readLiteral(n);
    return this.readBool(128) ? -v : v;
  }
}

const VP8_DC_QLOOKUP = [
  4, 5, 6, 7, 8, 9, 10, 10, 11, 12, 13, 14, 15, 16, 17, 17, 18, 19, 20, 20, 21, 21, 22, 22, 23, 23, 24, 25, 25, 26,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 46, 47, 48, 49, 50, 51, 52, 53,
  54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 76, 77, 78, 79, 80, 81,
  82, 83, 84, 85, 86, 87, 88, 89, 91, 93, 95, 96, 98, 100, 101, 102, 104, 106, 108, 110, 112, 114, 116, 118, 122, 124,
  126, 128, 130, 132, 134, 136, 138, 140, 143, 145, 148, 151, 154, 157,
];

const VP8_AC_QLOOKUP = [
  4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 60, 62, 64, 66, 68,
  70, 72, 74, 76, 78, 80, 82, 84, 86, 88, 90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 119, 122,
  125, 128, 131, 134, 137, 140, 143, 146, 149, 152, 155, 158, 161, 164, 167, 170, 173, 177, 181, 185, 189, 193, 197,
  201, 205, 209, 213, 217, 221, 225, 229, 234, 239, 245, 249, 254, 259, 264, 269, 274, 279, 284,
];

const VP8_DEFAULT_COEFF_PROBS: number[][][][] = (() => {
  // RFC 6386 Section 13.4 default_coef_probs[4][8][3][11]
  const raw = [
    128,128,128,255,128,128,128,128,128,128,128,128,128,128,255,128,128,128,128,128,128,128,255,255,255,255,255,255,255,255,255,255,255,
    253,136,254,255,228,219,128,128,128,128,128,189,129,242,255,227,213,255,219,128,128,128,106,126,227,252,214,209,255,255,128,128,128,
    253,240,254,255,247,218,128,128,128,128,128,239,213,253,255,250,224,255,255,128,128,128,155,159,243,255,227,215,255,255,128,128,128,
    254,244,254,255,253,221,128,128,128,128,128,246,232,254,255,253,212,255,255,128,128,128,209,180,245,255,232,216,255,255,128,128,128,
    254,251,254,255,254,225,128,128,128,128,128,249,241,254,255,253,217,255,255,128,128,128,224,191,246,255,238,216,255,255,128,128,128,
    255,253,254,255,254,233,128,128,128,128,128,252,248,254,255,254,227,255,255,128,128,128,238,211,250,255,245,227,255,255,128,128,128,
    255,254,255,255,254,240,128,128,128,128,128,254,250,255,255,254,234,255,255,128,128,128,244,226,251,255,249,233,255,255,128,128,128,
    255,254,255,255,254,245,128,128,128,128,128,254,252,255,255,254,240,255,255,128,128,128,247,232,252,255,250,238,255,255,128,128,128,
    // plane 1 (Y2)
    134,183,252,255,253,237,236,128,128,128,128,158,180,250,255,249,226,255,255,128,128,128, 72,119,235,255,234,209,255,255,128,128,128,
    236,146,250,255,240,224,255,255,128,128,128,223,137,247,255,241,210,255,255,128,128,128,175,112,239,255,228,219,255,255,128,128,128,
    248,221,253,255,246,227,255,255,128,128,128,244,210,252,255,248,224,255,255,128,128,128,195,157,244,255,235,220,255,255,128,128,128,
    253,240,254,255,248,233,255,255,128,128,128,251,236,254,255,249,226,255,255,128,128,128,232,199,249,255,242,226,255,255,128,128,128,
    255,248,254,255,251,238,255,255,128,128,128,254,246,254,255,252,232,255,255,128,128,128,246,228,252,255,248,234,255,255,128,128,128,
    255,252,255,255,253,243,255,255,128,128,128,255,250,255,255,254,238,255,255,128,128,128,250,238,253,255,251,238,255,255,128,128,128,
    255,254,255,255,254,246,255,255,128,128,128,255,252,255,255,254,242,255,255,128,128,128,253,244,254,255,252,242,255,255,128,128,128,
    255,254,255,255,254,249,255,255,128,128,128,255,253,255,255,254,246,255,255,128,128,128,254,248,254,255,253,246,255,255,128,128,128,
    // plane 2 (Chroma)
    125,131,242,255,242,213,255,255,128,128,128,108,113,225,255,227,203,255,255,128,128,128, 70,115,213,255,210,192,255,255,128,128,128,
    218,125,244,255,233,216,255,255,128,128,128,179,113,234,255,228,205,255,255,128,128,128,136,112,218,255,216,198,255,255,128,128,128,
    243,205,251,255,244,221,255,255,128,128,128,229,185,248,255,240,217,255,255,128,128,128,185,152,237,255,227,208,255,255,128,128,128,
    251,232,253,255,249,227,255,255,128,128,128,245,219,252,255,246,220,255,255,128,128,128,220,185,244,255,236,216,255,255,128,128,128,
    254,244,254,255,252,233,255,255,128,128,128,251,237,253,255,250,227,255,255,128,128,128,236,213,249,255,244,224,255,255,128,128,128,
    255,250,255,255,253,240,255,255,128,128,128,253,246,254,255,252,236,255,255,128,128,128,244,230,251,255,248,233,255,255,128,128,128,
    255,253,255,255,254,245,255,255,128,128,128,254,250,255,255,254,242,255,255,128,128,128,249,240,253,255,251,240,255,255,128,128,128,
    255,254,255,255,254,249,255,255,128,128,128,255,252,255,255,254,247,255,255,128,128,128,252,245,254,255,252,245,255,255,128,128,128,
    // plane 3 (Y without Y2)
    195,129,246,255,227,209,255,255,128,128,128,139,115,233,255,214,200,255,255,128,128,128, 72,115,215,255,193,187,255,255,128,128,128,
    237,154,250,255,240,223,255,255,128,128,128,200,127,242,255,229,205,255,255,128,128,128,129,117,225,255,204,193,255,255,128,128,128,
    248,219,253,255,247,226,255,255,128,128,128,235,194,250,255,241,217,255,255,128,128,128,174,151,238,255,224,205,255,255,128,128,128,
    252,237,254,255,250,231,255,255,128,128,128,246,222,253,255,247,221,255,255,128,128,128,210,183,245,255,234,213,255,255,128,128,128,
    254,246,254,255,252,236,255,255,128,128,128,251,238,254,255,251,229,255,255,128,128,128,231,210,249,255,242,223,255,255,128,128,128,
    255,251,255,255,253,242,255,255,128,128,128,253,246,254,255,253,237,255,255,128,128,128,241,227,251,255,247,232,255,255,128,128,128,
    255,253,255,255,254,246,255,255,128,128,128,254,250,255,255,254,243,255,255,128,128,128,248,238,253,255,250,239,255,255,128,128,128,
    255,254,255,255,254,250,255,255,128,128,128,255,252,255,255,254,247,255,255,128,128,128,251,244,254,255,252,245,255,255,128,128,128,
  ];
  const out: number[][][][] = [];
  let p = 0;
  for (let i = 0; i < 4; i += 1) {
    const bandArr: number[][][] = [];
    for (let j = 0; j < 8; j += 1) {
      const ctxArr: number[][] = [];
      for (let k = 0; k < 3; k += 1) {
        ctxArr.push(raw.slice(p, p + 11));
        p += 11;
      }
      bandArr.push(ctxArr);
    }
    out.push(bandArr);
  }
  return out;
})();

const VP8_COEFF_BANDS = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7];
const VP8_ZIGZAG = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15];
const VP8_KF_Y_MODE_PROBS = [145, 156, 163, 128];
const VP8_KF_UV_MODE_PROBS = [142, 114, 183];

function vp8ReadTree(d: Vp8BoolDecoder, probs: number[], tree: number[], start = 0): number {
  let i = start;
  while (true) {
    const bit = d.readBool(probs[i >> 1]!);
    const next = tree[i + bit]!;
    if (next <= 0) return -next;
    i = next;
  }
}

const VP8_YMODES_TREE = [-4, 2, 4, 6, -0, -1, -2, -3]; // 4=B_PRED,0=DC,1=V,2=H,3=TM
const VP8_UVMODES_TREE = [-0, 2, -1, 4, -2, -3]; // 0=DC,1=V,2=H,3=TM

function vp8Idct4x4(coeffs: Int32Array, plane: Uint8Array, stride: number, off: number): void {
  const c1 = 20091;
  const c2 = 35468;
  const tmp = new Int32Array(16);
  for (let i = 0; i < 4; i += 1) {
    const a1 = coeffs[i]! + coeffs[i + 8]!;
    const b1 = coeffs[i]! - coeffs[i + 8]!;
    const t1 = (coeffs[i + 4]! * c2) >> 16;
    const t2 = coeffs[i + 12]! + ((coeffs[i + 12]! * c1) >> 16);
    const c = t1 - t2;
    const t3 = coeffs[i + 4]! + ((coeffs[i + 4]! * c1) >> 16);
    const t4 = (coeffs[i + 12]! * c2) >> 16;
    const d1 = t3 + t4;
    tmp[i] = a1 + d1;
    tmp[i + 12] = a1 - d1;
    tmp[i + 4] = b1 + c;
    tmp[i + 8] = b1 - c;
  }
  for (let i = 0; i < 4; i += 1) {
    const r = i * 4;
    const a1 = tmp[r]! + tmp[r + 2]!;
    const b1 = tmp[r]! - tmp[r + 2]!;
    const t1 = (tmp[r + 1]! * c2) >> 16;
    const t2 = tmp[r + 3]! + ((tmp[r + 3]! * c1) >> 16);
    const c = t1 - t2;
    const t3 = tmp[r + 1]! + ((tmp[r + 1]! * c1) >> 16);
    const t4 = (tmp[r + 3]! * c2) >> 16;
    const d1 = t3 + t4;
    const p = off + i * stride;
    plane[p] = clampByte(plane[p]! + ((a1 + d1 + 4) >> 3));
    plane[p + 3] = clampByte(plane[p + 3]! + ((a1 - d1 + 4) >> 3));
    plane[p + 1] = clampByte(plane[p + 1]! + ((b1 + c + 4) >> 3));
    plane[p + 2] = clampByte(plane[p + 2]! + ((b1 - c + 4) >> 3));
  }
}

function vp8Iwht4x4(input: Int32Array, outDc: Int32Array): void {
  const tmp = new Int32Array(16);
  for (let i = 0; i < 4; i += 1) {
    const a1 = input[i]! + input[i + 12]!;
    const b1 = input[i + 4]! + input[i + 8]!;
    const c1 = input[i + 4]! - input[i + 8]!;
    const d1 = input[i]! - input[i + 12]!;
    tmp[i] = a1 + b1;
    tmp[i + 4] = c1 + d1;
    tmp[i + 8] = a1 - b1;
    tmp[i + 12] = d1 - c1;
  }
  for (let i = 0; i < 4; i += 1) {
    const r = i * 4;
    const a1 = tmp[r]! + tmp[r + 3]!;
    const b1 = tmp[r + 1]! + tmp[r + 2]!;
    const c1 = tmp[r + 1]! - tmp[r + 2]!;
    const d1 = tmp[r]! - tmp[r + 3]!;
    const a2 = a1 + b1;
    const b2 = c1 + d1;
    const c2 = a1 - b1;
    const d2 = d1 - c1;
    outDc[r] = (a2 + 3) >> 3;
    outDc[r + 1] = (b2 + 3) >> 3;
    outDc[r + 2] = (c2 + 3) >> 3;
    outDc[r + 3] = (d2 + 3) >> 3;
  }
}

function vp8PredictBlock(
  plane: Uint8Array,
  stride: number,
  x: number,
  y: number,
  size: number,
  mode: number,
): void {
  const hasTop = y > 0;
  const hasLeft = x > 0;
  if (mode === 0) {
    // DC
    let sum = size;
    let shift = size === 16 ? 5 : size === 8 ? 4 : 3;
    if (hasTop && hasLeft) {
      for (let i = 0; i < size; i += 1) sum += plane[(y - 1) * stride + x + i]! + plane[(y + i) * stride + x - 1]!;
    } else if (hasTop) {
      shift -= 1;
      sum >>= 1;
      for (let i = 0; i < size; i += 1) sum += plane[(y - 1) * stride + x + i]!;
    } else if (hasLeft) {
      shift -= 1;
      sum >>= 1;
      for (let i = 0; i < size; i += 1) sum += plane[(y + i) * stride + x - 1]!;
    } else {
      sum = 128 << shift;
    }
    const dc = clampByte(sum >> shift);
    for (let r = 0; r < size; r += 1) {
      plane.fill(dc, (y + r) * stride + x, (y + r) * stride + x + size);
    }
  } else if (mode === 1) {
    // V
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        plane[(y + r) * stride + x + c] = hasTop ? plane[(y - 1) * stride + x + c]! : 127;
      }
    }
  } else if (mode === 2) {
    // H
    for (let r = 0; r < size; r += 1) {
      const v = hasLeft ? plane[(y + r) * stride + x - 1]! : 129;
      plane.fill(v, (y + r) * stride + x, (y + r) * stride + x + size);
    }
  } else {
    // TM
    const tl = hasTop && hasLeft ? plane[(y - 1) * stride + x - 1]! : hasTop ? 129 : hasLeft ? 127 : 128;
    for (let r = 0; r < size; r += 1) {
      const l = hasLeft ? plane[(y + r) * stride + x - 1]! : 129;
      for (let c = 0; c < size; c += 1) {
        const t = hasTop ? plane[(y - 1) * stride + x + c]! : 127;
        plane[(y + r) * stride + x + c] = clampByte(l + t - tl);
      }
    }
  }
}

function vp8DecodeTokens(
  d: Vp8BoolDecoder,
  probs: number[][][],
  startCoeff: number,
  dcQ: number,
  acQ: number,
  initCtx: number,
  coeffs: Int32Array,
): number {
  coeffs.fill(0);
  let i = startCoeff;
  let ctx = initCtx;
  let skipEob = false;
  while (i < 16) {
    const band = VP8_COEFF_BANDS[i]!;
    const p = probs[band]![ctx]!;
    if (!skipEob && d.readBool(p[0]!) === 0) break;
    if (d.readBool(p[1]!) === 0) {
      skipEob = true;
      ctx = 0;
      i += 1;
      continue;
    }
    skipEob = false;
    let absVal = 1;
    if (d.readBool(p[2]!) === 0) {
      ctx = 1;
    } else {
      ctx = 2;
      if (d.readBool(p[3]!) === 0) {
        absVal = d.readBool(p[4]!) === 0 ? 2 : 3 + d.readBool(p[5]!);
      } else {
        const cat = d.readBool(p[6]!) === 0 ? d.readBool(p[7]!) : 2 + d.readBool(p[8]!);
        const catBase = [5, 7, 11, 19, 35, 67][cat] ?? 67;
        const catExtraBits = cat + 1;
        let extra = 0;
        const catProbs = [159, 165, 173, 181, 195, 224];
        for (let b = 0; b < catExtraBits; b += 1) {
          extra = (extra << 1) | d.readBool(catProbs[Math.min(b, catProbs.length - 1)]!);
        }
        absVal = catBase + extra;
      }
    }
    const sign = d.readBool(128);
    const signed = sign ? -absVal : absVal;
    const q = i === 0 ? dcQ : acQ;
    coeffs[VP8_ZIGZAG[i]!] = signed * q;
    i += 1;
  }
  return i > startCoeff ? 1 : 0;
}

const VP8_B_MODES_PROBS = [
  148, 128, 134, 152, 136, 140, 148, 158, 140,
];
const VP8_B_MODES_TREE = [-0, 2, -1, 4, -2, 6, -3, 8, -4, 10, -5, 12, -6, 14, -7, 16, -8, -9];

function vp8PredictB4x4(plane: Uint8Array, stride: number, x: number, y: number, mode: number): void {
  if (mode <= 3) {
    // 0=B_DC_PRED, 1=B_TM_PRED, 2=B_VE_PRED, 3=B_HE_PRED
    vp8PredictBlock(plane, stride, x, y, 4, mode === 0 ? 0 : mode === 1 ? 3 : mode === 2 ? 1 : 2);
    return;
  }
  const hasTop = y > 0;
  const hasLeft = x > 0;
  const A = hasTop ? [0, 1, 2, 3].map((i) => plane[(y - 1) * stride + x + i]!) : [127, 127, 127, 127];
  const L = hasLeft ? [0, 1, 2, 3].map((i) => plane[(y + i) * stride + x - 1]!) : [129, 129, 129, 129];
  const P = hasTop && hasLeft ? plane[(y - 1) * stride + x - 1]! : 128;
  const E = (c: number) => plane[(y - 1) * stride + Math.min(stride - 1, x + c)] ?? A[3]!;
  // For directional modes 4..9 use nearest neighbor / simple average fallback per RFC 6386
  const topExt = [A[0]!, A[1]!, A[2]!, A[3]!, hasTop ? E(4) : 127, hasTop ? E(5) : 127, hasTop ? E(6) : 127, hasTop ? E(7) : 127];
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      let v = 128;
      if (mode === 4) {
        // B_LD_PRED
        const idx = r + c;
        v = (topExt[idx]! + 2 * topExt[idx + 1]! + topExt[idx + 2]! + 2) >> 2;
      } else if (mode === 5) {
        // B_RD_PRED
        const d = c - r;
        v = d > 0 ? (d === 1 ? (P + 2 * A[0]! + A[1]! + 2) >> 2 : (A[d - 2]! + 2 * A[d - 1]! + A[d]! + 2) >> 2)
          : d === 0 ? (L[0]! + 2 * P + A[0]! + 2) >> 2
            : (r - c === 1 ? (L[1]! + 2 * L[0]! + P + 2) >> 2 : (L[r - c]! + 2 * L[r - c - 1]! + L[r - c - 2]! + 2) >> 2);
      } else if (mode === 6) {
        // B_VR_PRED
        const z = 2 * c - r;
        v = z >= 0 ? ((z & 1) === 0 ? (A[z >> 1]! + A[(z >> 1) + 1]! + 1) >> 1 : A[c - (r >> 1)]!) : L[Math.min(3, r - 2 * c)]!;
      } else if (mode === 7) {
        // B_VL_PRED
        v = (topExt[c + (r >> 1)]! + topExt[c + (r >> 1) + 1]! + 1) >> 1;
      } else if (mode === 8) {
        // B_HD_PRED
        v = L[Math.min(3, r)]!;
      } else {
        // B_HU_PRED
        v = L[Math.min(3, r + (c >> 1))]!;
      }
      plane[(y + r) * stride + x + c] = clampByte(v);
    }
  }
}

function decodeVp8LossyPayload(payload: Buffer): DecodedRgbaImage {
  if (payload.length < 10) throw new Error("VP8 数据长度不足。");
  const tag = payload[0]! | (payload[1]! << 8) | (payload[2]! << 16);
  const frameType = tag & 1;
  if (frameType !== 0) throw new Error("仅支持解码 VP8 关键帧。");
  const firstPartitionLen = tag >> 5;
  if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
    throw new Error("无效的 VP8 关键帧起始码。");
  }
  const width = payload.readUInt16LE(6) & 0x3fff;
  const height = payload.readUInt16LE(8) & 0x3fff;
  if (width <= 0 || height <= 0 || width > MAX_DECODE_DIMENSION || height > MAX_DECODE_DIMENSION || width * height > MAX_DECODE_PIXELS) {
    throw new Error("WebP VP8 尺寸超出可处理范围。");
  }

  const hdr = new Vp8BoolDecoder(payload, 10);
  hdr.readBool(128); // color_space
  hdr.readBool(128); // clamping_type

  const segmentationEnabled = hdr.readBool(128);
  const segQuant = new Int32Array(4);
  if (segmentationEnabled) {
    const updateMap = hdr.readBool(128);
    const updateData = hdr.readBool(128);
    if (updateData) {
      hdr.readBool(128); // abs delta
      for (let i = 0; i < 4; i += 1) segQuant[i] = hdr.readBool(128) ? hdr.readSignedLiteral(7) : 0;
      for (let i = 0; i < 4; i += 1) if (hdr.readBool(128)) hdr.readSignedLiteral(6);
    }
    if (updateMap) {
      for (let i = 0; i < 3; i += 1) if (hdr.readBool(128)) hdr.readLiteral(8);
    }
  }

  hdr.readBool(128); // filter_type
  hdr.readLiteral(6); // loop_filter_level
  hdr.readLiteral(3); // sharpness_level
  if (hdr.readBool(128)) {
    if (hdr.readBool(128)) {
      for (let i = 0; i < 4; i += 1) if (hdr.readBool(128)) hdr.readSignedLiteral(6);
      for (let i = 0; i < 4; i += 1) if (hdr.readBool(128)) hdr.readSignedLiteral(6);
    }
  }

  const log2Partitions = hdr.readLiteral(2);
  const numTokenPartitions = 1 << log2Partitions;
  const yAcQi = hdr.readLiteral(7);
  const yDcDelta = hdr.readBool(128) ? hdr.readSignedLiteral(4) : 0;
  const y2DcDelta = hdr.readBool(128) ? hdr.readSignedLiteral(4) : 0;
  const y2AcDelta = hdr.readBool(128) ? hdr.readSignedLiteral(4) : 0;
  const uvDcDelta = hdr.readBool(128) ? hdr.readSignedLiteral(4) : 0;
  const uvAcDelta = hdr.readBool(128) ? hdr.readSignedLiteral(4) : 0;
  hdr.readBool(128); // refresh_entropy_probs

  const probs = structuredClone(VP8_DEFAULT_COEFF_PROBS);
  const updateProbs = [
    [255,255,255,255,255,255,255,255,255,255,255],
    [255,255,255,255,255,255,255,255,255,255,255],
  ];
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 8; j += 1) {
      for (let k = 0; k < 3; k += 1) {
        for (let l = 0; l < 11; l += 1) {
          const p = updateProbs[0]![l] ?? 252;
          if (hdr.readBool(p)) probs[i]![j]![k]![l] = hdr.readLiteral(8);
        }
      }
    }
  }

  const mbNoSkipCoeff = hdr.readBool(128);
  const probSkipFalse = mbNoSkipCoeff ? hdr.readLiteral(8) : 0;

  const partStart = 10 + firstPartitionLen;
  const partitions: Vp8BoolDecoder[] = [];
  if (numTokenPartitions === 1) {
    partitions.push(new Vp8BoolDecoder(payload, partStart));
  } else {
    let cur = partStart + 3 * (numTokenPartitions - 1);
    for (let p = 0; p < numTokenPartitions - 1; p += 1) {
      const sz = payload[partStart + p * 3]! | (payload[partStart + p * 3 + 1]! << 8) | (payload[partStart + p * 3 + 2]! << 16);
      partitions.push(new Vp8BoolDecoder(payload, cur));
      cur += sz;
    }
    partitions.push(new Vp8BoolDecoder(payload, cur));
  }

  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const yStride = mbW * 16;
  const uvStride = mbW * 8;
  const yPlane = new Uint8Array(yStride * mbH * 16);
  const uPlane = new Uint8Array(uvStride * mbH * 8);
  const vPlane = new Uint8Array(uvStride * mbH * 8);

  const yDcQ = VP8_DC_QLOOKUP[Math.max(0, Math.min(127, yAcQi + yDcDelta))]!;
  const yAcQ = VP8_AC_QLOOKUP[Math.max(0, Math.min(127, yAcQi))]!;
  const y2DcQ = VP8_DC_QLOOKUP[Math.max(0, Math.min(127, yAcQi + y2DcDelta))]! * 2;
  const y2AcQ = Math.max(8, (VP8_AC_QLOOKUP[Math.max(0, Math.min(127, yAcQi + y2AcDelta))]! * 155) / 100) | 0;
  const uvDcQ = VP8_DC_QLOOKUP[Math.max(0, Math.min(127, yAcQi + uvDcDelta))]!;
  const uvAcQ = VP8_AC_QLOOKUP[Math.max(0, Math.min(127, yAcQi + uvAcDelta))]!;

  const coeffs = new Int32Array(16);
  const y2Out = new Int32Array(16);

  for (let my = 0; my < mbH; my += 1) {
    const tok = partitions[my % numTokenPartitions]!;
    for (let mx = 0; mx < mbW; mx += 1) {
      if (segmentationEnabled && hdr.readBool(128)) {
        hdr.readBool(128);
      }
      const skipCoeff = mbNoSkipCoeff ? hdr.readBool(probSkipFalse) === 1 : false;
      const yMode = vp8ReadTree(hdr, VP8_KF_Y_MODE_PROBS, VP8_YMODES_TREE);
      const bModes = new Uint8Array(16);
      if (yMode === 4) {
        for (let bi = 0; bi < 16; bi += 1) {
          bModes[bi] = vp8ReadTree(hdr, VP8_B_MODES_PROBS, VP8_B_MODES_TREE);
        }
      }
      const uvMode = vp8ReadTree(hdr, VP8_KF_UV_MODE_PROBS, VP8_UVMODES_TREE);

      const pxX = mx * 16;
      const pxY = my * 16;

      if (yMode !== 4) {
        vp8PredictBlock(yPlane, yStride, pxX, pxY, 16, yMode);
      }
      vp8PredictBlock(uPlane, uvStride, mx * 8, my * 8, 8, uvMode);
      vp8PredictBlock(vPlane, uvStride, mx * 8, my * 8, 8, uvMode);

      if (!skipCoeff) {
        if (yMode !== 4) {
          vp8DecodeTokens(tok, probs[1]!, 0, y2DcQ, y2AcQ, 0, coeffs);
          vp8Iwht4x4(coeffs, y2Out);
          for (let bi = 0; bi < 16; bi += 1) {
            const bx = pxX + (bi & 3) * 4;
            const by = pxY + (bi >> 2) * 4;
            vp8DecodeTokens(tok, probs[0]!, 1, yDcQ, yAcQ, 0, coeffs);
            coeffs[0] = y2Out[bi]!;
            vp8Idct4x4(coeffs, yPlane, yStride, by * yStride + bx);
          }
        } else {
          for (let bi = 0; bi < 16; bi += 1) {
            const bx = pxX + (bi & 3) * 4;
            const by = pxY + (bi >> 2) * 4;
            vp8PredictB4x4(yPlane, yStride, bx, by, bModes[bi]!);
            vp8DecodeTokens(tok, probs[3]!, 0, yDcQ, yAcQ, 0, coeffs);
            vp8Idct4x4(coeffs, yPlane, yStride, by * yStride + bx);
          }
        }

        for (let ci = 0; ci < 4; ci += 1) {
          const cx = mx * 8 + (ci & 1) * 4;
          const cy = my * 8 + (ci >> 1) * 4;
          vp8DecodeTokens(tok, probs[2]!, 0, uvDcQ, uvAcQ, 0, coeffs);
          vp8Idct4x4(coeffs, uPlane, uvStride, cy * uvStride + cx);
        }
        for (let ci = 0; ci < 4; ci += 1) {
          const cx = mx * 8 + (ci & 1) * 4;
          const cy = my * 8 + (ci >> 1) * 4;
          vp8DecodeTokens(tok, probs[2]!, 0, uvDcQ, uvAcQ, 0, coeffs);
          vp8Idct4x4(coeffs, vPlane, uvStride, cy * uvStride + cx);
        }
      } else if (yMode === 4) {
        for (let bi = 0; bi < 16; bi += 1) {
          vp8PredictB4x4(yPlane, yStride, pxX + (bi & 3) * 4, pxY + (bi >> 2) * 4, bModes[bi]!);
        }
      }
    }
  }

  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const Y = yPlane[y * yStride + x]!;
      const U = uPlane[(y >> 1) * uvStride + (x >> 1)]!;
      const V = vPlane[(y >> 1) * uvStride + (x >> 1)]!;
      const dst = (y * width + x) * 3;
      const c = Y - 16;
      const d = U - 128;
      const e = V - 128;
      pixels[dst] = clampByte((298 * c + 409 * e + 128) >> 8);
      pixels[dst + 1] = clampByte((298 * c - 100 * d - 208 * e + 128) >> 8);
      pixels[dst + 2] = clampByte((298 * c + 516 * d + 128) >> 8);
    }
  }
  return { width, height, channels: 3, pixels };
}

function decodeWebpAlphaPlane(alphChunk: Buffer, width: number, height: number): Uint8Array | null {
  if (alphChunk.length < 1) return null;
  const flags = alphChunk[0]!;
  const compression = flags & 0x03;
  const raw = alphChunk.subarray(1);
  if (compression === 0 && raw.length >= width * height) {
    return new Uint8Array(raw.subarray(0, width * height));
  }
  if (compression === 1) {
    const reader = new Vp8lBitReader(raw);
    const argb = decodeVp8lImageData(reader, width, height, true);
    const out = new Uint8Array(width * height);
    for (let i = 0; i < out.length; i += 1) out[i] = (argb[i]! >>> 8) & 0xff;
    return out;
  }
  return null;
}

export function decodeWebpPixels(bytes: Buffer): DecodedRgbaImage {
  if (
    bytes.length < 24
    || bytes.subarray(0, 4).toString("ascii") !== "RIFF"
    || bytes.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    throw new Error("不是有效的 WebP 文件头。");
  }

  let alphData: Buffer | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(bytes.length, dataStart + chunkSize);
    const payload = bytes.subarray(dataStart, dataEnd);

    if (chunkId === "ALPH") {
      alphData = payload;
    } else if (chunkId === "VP8L") {
      return decodeVp8lPayload(payload);
    } else if (chunkId === "VP8 ") {
      const rgb = decodeVp8LossyPayload(payload);
      if (alphData !== null) {
        const alphaPlane = decodeWebpAlphaPlane(alphData, rgb.width, rgb.height);
        if (alphaPlane !== null) {
          const rgba = Buffer.alloc(rgb.width * rgb.height * 4);
          for (let i = 0; i < rgb.width * rgb.height; i += 1) {
            rgba[i * 4] = rgb.pixels[i * 3]!;
            rgba[i * 4 + 1] = rgb.pixels[i * 3 + 1]!;
            rgba[i * 4 + 2] = rgb.pixels[i * 3 + 2]!;
            rgba[i * 4 + 3] = alphaPlane[i]!;
          }
          return { width: rgb.width, height: rgb.height, channels: 4, pixels: rgba };
        }
      }
      return rgb;
    }
    offset = dataStart + chunkSize + (chunkSize & 1);
  }

  throw new Error("WebP 文件未包含可解码的 VP8 或 VP8L 图像帧。");
}

// 防止 unused import warning（留作无损压缩/校验扩展一致）
export { inflateSync };
