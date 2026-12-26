// Step 6 多轨音频：纯 Node 魔数签名校验与时长探测（.mp3 / .wav / .m4a / .aac / .ogg / .flac）
// + 可选 FFmpeg stderr 时长探测兜底（严格 spawn shell: false + 安全环境变量白名单，绝不调用 exec）。
import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import { buildSafeChildEnv } from "../extensions/dreamina-cli-runner.js";
import {
  resolveFfmpegExecutable,
  terminateChildProcessTree,
  validateFfmpegExecutablePathSyntax,
} from "./ffmpeg-runner.js";

export type AudioFormat = "mp3" | "wav" | "m4a" | "aac" | "ogg" | "flac";

export const AUDIO_MIME_TYPES: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
};

export const SUPPORTED_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(AUDIO_MIME_TYPES));

export interface AudioProbeResult {
  valid: boolean;
  format: AudioFormat | null;
  mimeType: string | null;
  durationSeconds: number | null;
  sampleRate: number | null;
  channels: number | null;
  bitrateKbps: number | null;
  probeSource: "pure-node" | "ffmpeg-fallback" | "none";
}

export type AudioFfmpegProbeExecutor = (
  executablePath: string,
  args: string[],
  options: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ stderr: string; exitCode: number | null }>;

export interface ProbeAudioFileOptions {
  ffmpegPath?: string | null;
  allowFfmpegFallback?: boolean;
  ffmpegExecutor?: AudioFfmpegProbeExecutor;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const FULL_READ_THRESHOLD_BYTES = 4 * 1024 * 1024;
const HEADER_SAMPLE_BYTES = 128 * 1024;
const OGG_TAIL_SAMPLE_BYTES = 64 * 1024;
const DEFAULT_FFMPEG_PROBE_TIMEOUT_MS = 5_000;
const MAX_FFMPEG_STDERR_BYTES = 64 * 1024;

const MPEG_V1_L1_BITRATES = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448];
const MPEG_V1_L2_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const MPEG_V1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG_V2_L1_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256];
const MPEG_V2_L23_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

const MPEG_SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

function emptyInvalidResult(): AudioProbeResult {
  return {
    valid: false,
    format: null,
    mimeType: null,
    durationSeconds: null,
    sampleRate: null,
    channels: null,
    bitrateKbps: null,
    probeSource: "none",
  };
}

function roundSeconds(seconds: number | null): number | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Number(seconds.toFixed(6));
}

export function normalizeAudioExtension(extOrPath: string): string {
  const trimmed = extOrPath.trim().toLowerCase();
  if (trimmed.startsWith(".") && !trimmed.includes("/") && !trimmed.includes("\\")) {
    return trimmed;
  }
  return path.extname(trimmed).toLowerCase();
}

export function audioFormatForExtension(extOrPath: string): AudioFormat | null {
  const ext = normalizeAudioExtension(extOrPath);
  switch (ext) {
    case ".mp3":
      return "mp3";
    case ".wav":
      return "wav";
    case ".m4a":
      return "m4a";
    case ".aac":
      return "aac";
    case ".ogg":
      return "ogg";
    case ".flac":
      return "flac";
    default:
      return null;
  }
}

export function audioMimeTypeForExtension(extOrPath: string): string | null {
  const ext = normalizeAudioExtension(extOrPath);
  return AUDIO_MIME_TYPES[ext] ?? null;
}

/** 校验并解析 ID3v2 标签头长度（含可选 10 字节 footer）；非 ID3v2 返回 null。 */
function parseId3v2Length(buf: Buffer): number | null {
  if (buf.length < 10) return null;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return null; // "ID3"
  const major = buf[3]!;
  const minor = buf[4]!;
  if (major === 0xff || minor === 0xff) return null;
  const s0 = buf[6]!;
  const s1 = buf[7]!;
  const s2 = buf[8]!;
  const s3 = buf[9]!;
  if ((s0 & 0x80) !== 0 || (s1 & 0x80) !== 0 || (s2 & 0x80) !== 0 || (s3 & 0x80) !== 0) {
    return null;
  }
  const tagBodySize = (s0 << 21) | (s1 << 14) | (s2 << 7) | s3;
  const hasFooter = (buf[5]! & 0x10) !== 0;
  return 10 + tagBodySize + (hasFooter ? 10 : 0);
}

interface MpegFrameHeader {
  versionBits: number; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  layerBits: number; // 3 = L1, 2 = L2, 1 = L3
  bitrateKbps: number;
  sampleRate: number;
  padding: number;
  channels: number;
  samplesPerFrame: number;
  frameLength: number;
}

function parseMpegFrameHeader(buf: Buffer, offset: number): MpegFrameHeader | null {
  if (offset < 0 || offset + 4 > buf.length) return null;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  const b3 = buf[offset + 3]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) return null;

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  if (bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return null;

  let bitrateKbps = 0;
  if (versionBits === 3) {
    if (layerBits === 3) bitrateKbps = MPEG_V1_L1_BITRATES[bitrateIdx]!;
    else if (layerBits === 2) bitrateKbps = MPEG_V1_L2_BITRATES[bitrateIdx]!;
    else bitrateKbps = MPEG_V1_L3_BITRATES[bitrateIdx]!;
  } else if (layerBits === 3) {
    bitrateKbps = MPEG_V2_L1_BITRATES[bitrateIdx]!;
  } else {
    bitrateKbps = MPEG_V2_L23_BITRATES[bitrateIdx]!;
  }
  if (bitrateKbps <= 0) return null;

  const sampleRate = MPEG_SAMPLE_RATES[versionBits]?.[sampleRateIdx] ?? 0;
  if (sampleRate <= 0) return null;

  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;
  const channels = channelMode === 3 ? 1 : 2;
  const samplesPerFrame = layerBits === 3 ? 384 : layerBits === 2 ? 1152 : versionBits === 3 ? 1152 : 576;

  let frameLength: number;
  if (layerBits === 3) {
    frameLength = (Math.floor((12 * bitrateKbps * 1000) / sampleRate) + padding) * 4;
  } else if (layerBits === 2) {
    frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
  } else {
    const coeff = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
  }
  if (frameLength < 4) return null;

  return {
    versionBits,
    layerBits,
    bitrateKbps,
    sampleRate,
    padding,
    channels,
    samplesPerFrame,
    frameLength,
  };
}

interface AdtsFrameHeader {
  sampleRate: number;
  channels: number;
  frameLength: number;
  samplesInFrame: number;
  headerSize: number;
}

function parseAdtsFrameHeader(buf: Buffer, offset: number): AdtsFrameHeader | null {
  if (offset < 0 || offset + 7 > buf.length) return null;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  const b3 = buf[offset + 3]!;
  const b4 = buf[offset + 4]!;
  const b5 = buf[offset + 5]!;
  const b6 = buf[offset + 6]!;

  // 12-bit sync 0xFFF + 2-bit layer MUST be 00 (distinguishes ADTS AAC from MPEG Layer I/II/III).
  if (b0 !== 0xff || (b1 & 0xf6) !== 0xf0) return null;
  const protectionAbsent = b1 & 0x01;
  const headerSize = protectionAbsent === 1 ? 7 : 9;
  const sfIdx = (b2 >> 2) & 0x0f;
  if (sfIdx >= ADTS_SAMPLE_RATES.length) return null;
  const sampleRate = ADTS_SAMPLE_RATES[sfIdx]!;
  const channelConfig = ((b2 & 0x01) << 2) | ((b3 >> 6) & 0x03);
  const channels = channelConfig === 7 ? 8 : channelConfig > 0 ? channelConfig : 2;
  const frameLength = ((b3 & 0x03) << 11) | (b4 << 3) | ((b5 >> 5) & 0x07);
  if (frameLength < headerSize) return null;
  const numRawBlocks = (b6 & 0x03) + 1;

  return {
    sampleRate,
    channels,
    frameLength,
    samplesInFrame: numRawBlocks * 1024,
    headerSize,
  };
}

function hasValidIsoBmffFtyp(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf.subarray(4, 8).toString("latin1") !== "ftyp") return false;
  const size = buf.readUInt32BE(0);
  return size === 1 || size >= 12;
}

/** 纯 Node 魔数签名校验：核验文件头是否与声明音频扩展名匹配。 */
export function hasValidAudioMagic(buffer: Buffer, extWithDot: string, totalByteSize = buffer.length): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const ext = normalizeAudioExtension(extWithDot);
  switch (ext) {
    case ".wav":
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("latin1") === "RIFF" &&
        buffer.subarray(8, 12).toString("latin1") === "WAVE"
      );
    case ".flac":
      return buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "fLaC";
    case ".ogg":
      return buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "OggS";
    case ".m4a":
    case ".mp4":
      return hasValidIsoBmffFtyp(buffer);
    case ".mp3": {
      const id3Len = parseId3v2Length(buffer);
      if (id3Len !== null) {
        if (buffer.length <= id3Len) return totalByteSize >= id3Len + 4;
        const scanEnd = Math.min(buffer.length, id3Len + 16_384);
        for (let i = id3Len; i + 4 <= scanEnd; i += 1) {
          if (parseMpegFrameHeader(buffer, i) !== null) return true;
        }
        return false;
      }
      return parseMpegFrameHeader(buffer, 0) !== null;
    }
    case ".aac": {
      if (parseAdtsFrameHeader(buffer, 0) !== null) return true;
      const id3Len = parseId3v2Length(buffer);
      if (id3Len !== null) {
        if (buffer.length < id3Len + 7) return totalByteSize >= id3Len + 7;
        return parseAdtsFrameHeader(buffer, id3Len) !== null;
      }
      return false;
    }
    default:
      return false;
  }
}

export function detectAudioFormatFromBuffer(buffer: Buffer, extHint?: string): AudioFormat | null {
  if (extHint !== undefined) {
    const format = audioFormatForExtension(extHint);
    if (format !== null && hasValidAudioMagic(buffer, `.${format}`)) {
      return format;
    }
    return null;
  }
  const candidates: AudioFormat[] = ["wav", "flac", "ogg", "m4a", "aac", "mp3"];
  for (const candidate of candidates) {
    if (hasValidAudioMagic(buffer, `.${candidate}`)) return candidate;
  }
  return null;
}

const MAX_CONTAINER_CHUNK_ITERATIONS = 10_000;

function probeWavBuffer(buf: Buffer, totalByteSize = buf.length): AudioProbeResult {
  if (!hasValidAudioMagic(buf, ".wav")) return emptyInvalidResult();
  let offset = 12;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let byteRate: number | null = null;
  let dataSize: number | null = null;
  let iterations = 0;

  while (offset + 8 <= buf.length && iterations < MAX_CONTAINER_CHUNK_ITERATIONS) {
    iterations += 1;
    const chunkId = buf.toString("latin1", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
      const parsedChannels = buf.readUInt16LE(bodyStart + 2);
      const parsedRate = buf.readUInt32LE(bodyStart + 4);
      const parsedByteRate = buf.readUInt32LE(bodyStart + 8);
      if (parsedChannels > 0) channels = parsedChannels;
      if (parsedRate > 0) sampleRate = parsedRate;
      if (parsedByteRate > 0) byteRate = parsedByteRate;
    } else if (chunkId === "data") {
      const availableData = Math.max(0, totalByteSize - bodyStart);
      dataSize = chunkSize === 0xffffffff ? availableData : Math.min(chunkSize, availableData);
      if (byteRate !== null) break;
    }

    const padded = chunkSize + (chunkSize % 2);
    const nextOffset = bodyStart + padded;
    if (nextOffset <= offset || nextOffset > buf.length) break;
    offset = nextOffset;
  }

  const durationSeconds = byteRate !== null && byteRate > 0 && dataSize !== null && dataSize > 0
    ? roundSeconds(dataSize / byteRate)
    : null;
  const bitrateKbps = byteRate !== null && byteRate > 0 ? Math.round((byteRate * 8) / 1000) : null;

  return {
    valid: true,
    format: "wav",
    mimeType: AUDIO_MIME_TYPES[".wav"]!,
    durationSeconds,
    sampleRate,
    channels,
    bitrateKbps,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function probeFlacBuffer(buf: Buffer): AudioProbeResult {
  if (!hasValidAudioMagic(buf, ".flac")) return emptyInvalidResult();
  let offset = 4;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let durationSeconds: number | null = null;

  while (offset + 4 <= buf.length) {
    const headerByte = buf[offset]!;
    const isLast = (headerByte & 0x80) !== 0;
    const blockType = headerByte & 0x7f;
    const blockLen = (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!;
    const bodyStart = offset + 4;

    if (blockType === 0 && blockLen >= 34 && bodyStart + 34 <= buf.length) {
      const parsedRate = (buf[bodyStart + 10]! << 12) | (buf[bodyStart + 11]! << 4) | (buf[bodyStart + 12]! >>> 4);
      const parsedChannels = ((buf[bodyStart + 12]! >>> 1) & 0x07) + 1;
      const high4 = BigInt(buf[bodyStart + 13]! & 0x0f);
      const low32 = BigInt(buf.readUInt32BE(bodyStart + 14));
      const totalSamples = Number((high4 << 32n) | low32);
      if (parsedRate > 0) sampleRate = parsedRate;
      if (parsedChannels > 0) channels = parsedChannels;
      if (parsedRate > 0 && totalSamples > 0) {
        durationSeconds = roundSeconds(totalSamples / parsedRate);
      }
      break;
    }

    if (isLast) break;
    const nextOffset = bodyStart + blockLen;
    if (nextOffset <= offset || nextOffset > buf.length) break;
    offset = nextOffset;
  }

  return {
    valid: true,
    format: "flac",
    mimeType: AUDIO_MIME_TYPES[".flac"]!,
    durationSeconds,
    sampleRate,
    channels,
    bitrateKbps: null,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function parseOggHeaderInfo(headBuf: Buffer): {
  sampleRate: number | null;
  channels: number | null;
  preSkip: number;
  serial: number | null;
  bitrateKbps: number | null;
} {
  if (headBuf.length < 27 || headBuf.subarray(0, 4).toString("latin1") !== "OggS") {
    return { sampleRate: null, channels: null, preSkip: 0, serial: null, bitrateKbps: null };
  }
  const serial = headBuf.readUInt32LE(14);
  const segCount = headBuf[26]!;
  const segTableEnd = 27 + segCount;
  if (segTableEnd > headBuf.length) {
    return { sampleRate: null, channels: null, preSkip: 0, serial, bitrateKbps: null };
  }
  let payloadLen = 0;
  for (let i = 0; i < segCount; i += 1) {
    payloadLen += headBuf[27 + i]!;
  }
  const payloadEnd = Math.min(headBuf.length, segTableEnd + payloadLen);
  const payload = headBuf.subarray(segTableEnd, payloadEnd);

  // Vorbis identification header: 0x01 + "vorbis"
  if (payload.length >= 28 && payload[0] === 0x01 && payload.subarray(1, 7).toString("latin1") === "vorbis") {
    const channels = payload[11]!;
    const sampleRate = payload.readUInt32LE(12);
    const bitrateNominal = payload.readInt32LE(20);
    return {
      sampleRate: sampleRate > 0 ? sampleRate : null,
      channels: channels > 0 ? channels : null,
      preSkip: 0,
      serial,
      bitrateKbps: bitrateNominal > 0 ? Math.round(bitrateNominal / 1000) : null,
    };
  }

  // Opus identification header: "OpusHead" (granule position always at 48 kHz per RFC 7845)
  if (payload.length >= 19 && payload.subarray(0, 8).toString("latin1") === "OpusHead") {
    const channels = payload[9]!;
    const preSkip = payload.readUInt16LE(10);
    return {
      sampleRate: 48000,
      channels: channels > 0 ? channels : null,
      preSkip,
      serial,
      bitrateKbps: null,
    };
  }

  return { sampleRate: null, channels: null, preSkip: 0, serial, bitrateKbps: null };
}

function findLastOggGranulePosition(tailBuf: Buffer, expectedSerial: number | null): bigint | null {
  for (let i = tailBuf.length - 27; i >= 0; i -= 1) {
    if (
      tailBuf[i] === 0x4f &&
      tailBuf[i + 1] === 0x67 &&
      tailBuf[i + 2] === 0x67 &&
      tailBuf[i + 3] === 0x53 &&
      tailBuf[i + 4] === 0x00
    ) {
      const serial = tailBuf.readUInt32LE(i + 14);
      if (expectedSerial !== null && serial !== expectedSerial) continue;
      const granule = tailBuf.readBigInt64LE(i + 6);
      if (granule > 0n) return granule;
    }
  }
  return null;
}

function probeOggBuffers(headBuf: Buffer, tailBuf: Buffer): AudioProbeResult {
  if (!hasValidAudioMagic(headBuf, ".ogg")) return emptyInvalidResult();
  const info = parseOggHeaderInfo(headBuf);
  const lastGranule = findLastOggGranulePosition(tailBuf, info.serial);
  let durationSeconds: number | null = null;
  if (lastGranule !== null && info.sampleRate !== null && info.sampleRate > 0) {
    const samples = Number(lastGranule) - info.preSkip;
    if (samples > 0) {
      durationSeconds = roundSeconds(samples / info.sampleRate);
    }
  }
  return {
    valid: true,
    format: "ogg",
    mimeType: AUDIO_MIME_TYPES[".ogg"]!,
    durationSeconds,
    sampleRate: info.sampleRate,
    channels: info.channels,
    bitrateKbps: info.bitrateKbps,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

interface IsoBoxInfo {
  type: string;
  totalSize: number;
  bodyStart: number;
  bodyEnd: number;
}

function readIsoBoxFromBuffer(buf: Buffer, offset: number, limit: number): IsoBoxInfo | null {
  if (offset + 8 > limit) return null;
  let totalSize = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  let bodyStart = offset + 8;
  if (totalSize === 1) {
    if (offset + 16 > limit) return null;
    const size64 = buf.readBigUInt64BE(offset + 8);
    if (size64 > BigInt(limit - offset)) return null;
    totalSize = Number(size64);
    bodyStart = offset + 16;
  } else if (totalSize === 0) {
    totalSize = limit - offset;
  } else if (totalSize < 8 || offset + totalSize > limit) {
    return null;
  }
  if (totalSize < bodyStart - offset) return null;
  return { type, totalSize, bodyStart, bodyEnd: offset + totalSize };
}

function parseMvhdDuration(body: Buffer): number | null {
  if (body.length < 20) return null;
  const version = body[0]!;
  if (version === 1) {
    if (body.length < 32) return null;
    const timescale = body.readUInt32BE(20);
    const rawDuration = body.readBigUInt64BE(24);
    if (rawDuration === 0xffffffffffffffffn) return null;
    const duration = Number(rawDuration);
    return timescale > 0 && Number.isFinite(duration) && duration > 0 ? roundSeconds(duration / timescale) : null;
  }
  const timescale = body.readUInt32BE(12);
  const duration = body.readUInt32BE(16);
  if (duration === 0xffffffff) return null;
  return timescale > 0 && duration > 0 ? roundSeconds(duration / timescale) : null;
}

function parseMp4AudioSampleDetails(moovBuf: Buffer, start: number, end: number): { sampleRate: number | null; channels: number | null } {
  let sampleRate: number | null = null;
  let channels: number | null = null;
  const walk = (from: number, to: number, depth: number): void => {
    if (depth > 8 || (sampleRate !== null && channels !== null)) return;
    let offset = from;
    while (offset + 8 <= to) {
      const box = readIsoBoxFromBuffer(moovBuf, offset, to);
      if (!box || box.totalSize <= 0) break;
      if (box.type === "trak" || box.type === "mdia" || box.type === "minf" || box.type === "stbl") {
        walk(box.bodyStart, box.bodyEnd, depth + 1);
      } else if (box.type === "stsd" && box.bodyStart + 8 <= box.bodyEnd) {
        walk(box.bodyStart + 8, box.bodyEnd, depth + 1);
      } else if ((box.type === "mp4a" || box.type === "alac" || box.type === "Opus") && box.bodyStart + 28 <= box.bodyEnd) {
        const ch = moovBuf.readUInt16BE(box.bodyStart + 16);
        const sr = moovBuf.readUInt16BE(box.bodyStart + 24);
        if (ch > 0) channels = ch;
        if (sr > 0) sampleRate = sr;
        return;
      }
      offset = box.bodyEnd;
    }
  };
  walk(start, end, 0);
  return { sampleRate, channels };
}

function probeM4aBuffer(buf: Buffer): AudioProbeResult {
  if (!hasValidAudioMagic(buf, ".m4a")) return emptyInvalidResult();
  let offset = 0;
  let durationSeconds: number | null = null;
  let sampleRate: number | null = null;
  let channels: number | null = null;

  while (offset + 8 <= buf.length) {
    const box = readIsoBoxFromBuffer(buf, offset, buf.length);
    if (!box || box.totalSize <= 0) break;
    if (box.type === "moov") {
      let childOffset = box.bodyStart;
      while (childOffset + 8 <= box.bodyEnd) {
        const child = readIsoBoxFromBuffer(buf, childOffset, box.bodyEnd);
        if (!child || child.totalSize <= 0) break;
        if (child.type === "mvhd") {
          durationSeconds = parseMvhdDuration(buf.subarray(child.bodyStart, child.bodyEnd));
          break;
        }
        childOffset = child.bodyEnd;
      }
      const details = parseMp4AudioSampleDetails(buf, box.bodyStart, box.bodyEnd);
      sampleRate = details.sampleRate;
      channels = details.channels;
      break;
    }
    offset = box.bodyEnd;
  }

  return {
    valid: true,
    format: "m4a",
    mimeType: AUDIO_MIME_TYPES[".m4a"]!,
    durationSeconds,
    sampleRate,
    channels,
    bitrateKbps: null,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function probeMp3Buffer(buf: Buffer, totalByteSize = buf.length): AudioProbeResult {
  if (!hasValidAudioMagic(buf, ".mp3", totalByteSize)) return emptyInvalidResult();

  const id3Len = parseId3v2Length(buf);
  const audioStart = id3Len !== null ? id3Len : 0;
  const hasId3v1Tail =
    totalByteSize === buf.length &&
    buf.length >= 128 &&
    buf.subarray(buf.length - 128, buf.length - 125).toString("latin1") === "TAG";
  const audioEnd = hasId3v1Tail ? buf.length - 128 : buf.length;

  let firstOffset = -1;
  let firstFrame: MpegFrameHeader | null = null;
  const scanLimit = Math.min(audioEnd, audioStart + 16_384);
  for (let i = audioStart; i + 4 <= scanLimit; i += 1) {
    const candidate = parseMpegFrameHeader(buf, i);
    if (candidate !== null) {
      // If buffer has room for a second frame, prefer sync offset that leads to another valid header (or EOF)
      const nextPos = i + candidate.frameLength;
      if (nextPos >= audioEnd || parseMpegFrameHeader(buf, nextPos) !== null || firstFrame === null) {
        firstOffset = i;
        firstFrame = candidate;
        if (nextPos >= audioEnd || parseMpegFrameHeader(buf, nextPos) !== null) break;
      }
    }
  }

  if (firstFrame === null || firstOffset < 0) {
    return {
      valid: true,
      format: "mp3",
      mimeType: AUDIO_MIME_TYPES[".mp3"]!,
      durationSeconds: null,
      sampleRate: null,
      channels: null,
      bitrateKbps: null,
      probeSource: "none",
    };
  }

  // Check Xing / Info VBR header inside first frame
  const sideInfoSize = firstFrame.versionBits === 3 ? (firstFrame.channels === 1 ? 17 : 32) : firstFrame.channels === 1 ? 9 : 17;
  const xingPos = firstOffset + 4 + sideInfoSize;
  if (xingPos + 12 <= buf.length) {
    const tag = buf.subarray(xingPos, xingPos + 4).toString("latin1");
    if (tag === "Xing" || tag === "Info") {
      const flags = buf.readUInt32BE(xingPos + 4);
      if ((flags & 0x01) !== 0) {
        const frameCount = buf.readUInt32BE(xingPos + 8);
        if (frameCount > 0) {
          return {
            valid: true,
            format: "mp3",
            mimeType: AUDIO_MIME_TYPES[".mp3"]!,
            durationSeconds: roundSeconds((frameCount * firstFrame.samplesPerFrame) / firstFrame.sampleRate),
            sampleRate: firstFrame.sampleRate,
            channels: firstFrame.channels,
            bitrateKbps: firstFrame.bitrateKbps,
            probeSource: "pure-node",
          };
        }
      }
    }
  }

  // Check VBRI header at offset + 4 + 32
  const vbriPos = firstOffset + 36;
  if (vbriPos + 18 <= buf.length && buf.subarray(vbriPos, vbriPos + 4).toString("latin1") === "VBRI") {
    const frameCount = buf.readUInt32BE(vbriPos + 14);
    if (frameCount > 0) {
      return {
        valid: true,
        format: "mp3",
        mimeType: AUDIO_MIME_TYPES[".mp3"]!,
        durationSeconds: roundSeconds((frameCount * firstFrame.samplesPerFrame) / firstFrame.sampleRate),
        sampleRate: firstFrame.sampleRate,
        channels: firstFrame.channels,
        bitrateKbps: firstFrame.bitrateKbps,
        probeSource: "pure-node",
      };
    }
  }

  // Full-buffer frame walk (accurate for both CBR and VBR without Xing header)
  if (totalByteSize === buf.length) {
    let cursor = firstOffset;
    let totalSamples = 0;
    let frameCount = 0;
    let bitrateSum = 0;
    const maxFrames = 300_000;
    while (cursor + 4 <= audioEnd && frameCount < maxFrames) {
      const frame = parseMpegFrameHeader(buf, cursor);
      if (frame === null) break;
      if (cursor + frame.frameLength > buf.length && frameCount > 0) break;
      totalSamples += frame.samplesPerFrame;
      bitrateSum += frame.bitrateKbps;
      frameCount += 1;
      cursor += frame.frameLength;
    }
    const hitMaxFrames = frameCount === maxFrames && cursor < audioEnd;
    if (!hitMaxFrames && frameCount >= 1 && (cursor >= audioEnd - firstFrame.frameLength || frameCount >= 2)) {
      return {
        valid: true,
        format: "mp3",
        mimeType: AUDIO_MIME_TYPES[".mp3"]!,
        durationSeconds: roundSeconds(totalSamples / firstFrame.sampleRate),
        sampleRate: firstFrame.sampleRate,
        channels: firstFrame.channels,
        bitrateKbps: Math.round(bitrateSum / frameCount),
        probeSource: "pure-node",
      };
    }
  }

  // Fallback CBR estimation from total audio byte size
  const estimatedAudioBytes = Math.max(0, totalByteSize - firstOffset - (hasId3v1Tail ? 128 : 0));
  const durationSeconds = estimatedAudioBytes > 0
    ? roundSeconds((estimatedAudioBytes * 8) / (firstFrame.bitrateKbps * 1000))
    : null;

  return {
    valid: true,
    format: "mp3",
    mimeType: AUDIO_MIME_TYPES[".mp3"]!,
    durationSeconds,
    sampleRate: firstFrame.sampleRate,
    channels: firstFrame.channels,
    bitrateKbps: firstFrame.bitrateKbps,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function probeAacBuffer(buf: Buffer, totalByteSize = buf.length): AudioProbeResult {
  if (!hasValidAudioMagic(buf, ".aac", totalByteSize)) return emptyInvalidResult();

  const id3Len = parseId3v2Length(buf);
  const startOffset = id3Len !== null ? id3Len : 0;
  const firstFrame = parseAdtsFrameHeader(buf, startOffset);
  if (firstFrame === null) {
    return {
      valid: true,
      format: "aac",
      mimeType: AUDIO_MIME_TYPES[".aac"]!,
      durationSeconds: null,
      sampleRate: null,
      channels: null,
      bitrateKbps: null,
      probeSource: "none",
    };
  }

  let cursor = startOffset;
  let totalSamples = 0;
  let totalFrameBytes = 0;
  let frameCount = 0;
  const maxFrames = 300_000;

  while (cursor + 7 <= buf.length && frameCount < maxFrames) {
    const frame = parseAdtsFrameHeader(buf, cursor);
    if (frame === null) break;
    if (cursor + frame.frameLength > buf.length && frameCount > 0) break;
    totalSamples += frame.samplesInFrame;
    totalFrameBytes += frame.frameLength;
    frameCount += 1;
    cursor += frame.frameLength;
  }

  const hitMaxFrames = frameCount === maxFrames && cursor < buf.length;
  let durationSeconds: number | null = null;
  let bitrateKbps: number | null = null;
  if (totalSamples > 0 && firstFrame.sampleRate > 0) {
    const sampledDuration = totalSamples / firstFrame.sampleRate;
    if (totalByteSize === buf.length && !hitMaxFrames) {
      durationSeconds = roundSeconds(sampledDuration);
    } else if (totalFrameBytes > 0) {
      const remainingTotalBytes = Math.max(totalFrameBytes, totalByteSize - startOffset);
      durationSeconds = roundSeconds(sampledDuration * (remainingTotalBytes / totalFrameBytes));
    }
    if (sampledDuration > 0 && totalFrameBytes > 0) {
      bitrateKbps = Math.round((totalFrameBytes * 8) / (sampledDuration * 1000));
    }
  }

  return {
    valid: true,
    format: "aac",
    mimeType: AUDIO_MIME_TYPES[".aac"]!,
    durationSeconds,
    sampleRate: firstFrame.sampleRate,
    channels: firstFrame.channels,
    bitrateKbps,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

/** 纯 Node 内存缓冲区魔数校验与时长探测。 */
export function probeAudioBuffer(buffer: Buffer, extWithDot: string, totalByteSize = buffer.length): AudioProbeResult {
  const format = audioFormatForExtension(extWithDot);
  if (format === null) return emptyInvalidResult();
  switch (format) {
    case "wav":
      return probeWavBuffer(buffer, totalByteSize);
    case "flac":
      return probeFlacBuffer(buffer);
    case "ogg":
      return probeOggBuffers(buffer, buffer);
    case "m4a":
      return probeM4aBuffer(buffer);
    case "mp3":
      return probeMp3Buffer(buffer, totalByteSize);
    case "aac":
      return probeAacBuffer(buffer, totalByteSize);
  }
}

function probeM4aLargeFileFd(fd: number, fileSize: number): AudioProbeResult {
  const head = Buffer.alloc(Math.min(16, fileSize));
  if (readSync(fd, head, 0, head.length, 0) < 12 || !hasValidAudioMagic(head, ".m4a")) {
    return emptyInvalidResult();
  }
  let offset = 0;
  let durationSeconds: number | null = null;
  let sampleRate: number | null = null;
  let channels: number | null = null;

  const headerBuf = Buffer.alloc(16);
  let iterations = 0;
  while (offset + 8 <= fileSize && iterations < MAX_CONTAINER_CHUNK_ITERATIONS) {
    iterations += 1;
    const read = readSync(fd, headerBuf, 0, Math.min(16, fileSize - offset), offset);
    if (read < 8) break;
    let totalSize = headerBuf.readUInt32BE(0);
    const type = headerBuf.toString("latin1", 4, 8);
    let bodyStart = offset + 8;
    if (totalSize === 1) {
      if (read < 16) break;
      const size64 = headerBuf.readBigUInt64BE(8);
      if (size64 < 16n || size64 > BigInt(fileSize - offset) || size64 > BigInt(Number.MAX_SAFE_INTEGER)) break;
      totalSize = Number(size64);
      bodyStart = offset + 16;
    } else if (totalSize === 0) {
      totalSize = fileSize - offset;
    } else if (totalSize < 8 || offset + totalSize > fileSize) {
      break;
    }
    const bodySize = offset + totalSize - bodyStart;
    if (bodySize < 0) break;
    if (type === "moov" && bodySize > 0 && bodySize <= 8 * 1024 * 1024) {
      const moovBody = Buffer.alloc(bodySize);
      const got = readSync(fd, moovBody, 0, bodySize, bodyStart);
      const sliced = moovBody.subarray(0, got);
      let childOffset = 0;
      while (childOffset + 8 <= sliced.length) {
        const child = readIsoBoxFromBuffer(sliced, childOffset, sliced.length);
        if (!child || child.totalSize <= 0) break;
        if (child.type === "mvhd") {
          durationSeconds = parseMvhdDuration(sliced.subarray(child.bodyStart, child.bodyEnd));
          break;
        }
        childOffset = child.bodyEnd;
      }
      const details = parseMp4AudioSampleDetails(sliced, 0, sliced.length);
      sampleRate = details.sampleRate;
      channels = details.channels;
      break;
    }
    offset += totalSize;
  }

  return {
    valid: true,
    format: "m4a",
    mimeType: AUDIO_MIME_TYPES[".m4a"]!,
    durationSeconds,
    sampleRate,
    channels,
    bitrateKbps: null,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function probeWavLargeFileFd(fd: number, fileSize: number): AudioProbeResult {
  const riff = Buffer.alloc(12);
  if (readSync(fd, riff, 0, 12, 0) < 12 || !hasValidAudioMagic(riff, ".wav")) {
    return emptyInvalidResult();
  }
  let offset = 12;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let byteRate: number | null = null;
  let dataSize: number | null = null;
  const chunkHeader = Buffer.alloc(8);
  let iterations = 0;

  while (offset + 8 <= fileSize && iterations < MAX_CONTAINER_CHUNK_ITERATIONS) {
    iterations += 1;
    if (readSync(fd, chunkHeader, 0, 8, offset) < 8) break;
    const chunkId = chunkHeader.toString("latin1", 0, 4);
    const chunkSize = chunkHeader.readUInt32LE(4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt ") {
      const fmt = Buffer.alloc(Math.min(chunkSize, 20));
      const got = readSync(fd, fmt, 0, fmt.length, bodyStart);
      if (got >= 16) {
        const ch = fmt.readUInt16LE(2);
        const sr = fmt.readUInt32LE(4);
        const br = fmt.readUInt32LE(8);
        if (ch > 0) channels = ch;
        if (sr > 0) sampleRate = sr;
        if (br > 0) byteRate = br;
      }
    } else if (chunkId === "data") {
      const availableData = Math.max(0, fileSize - bodyStart);
      dataSize = chunkSize === 0xffffffff ? availableData : Math.min(chunkSize, availableData);
      if (byteRate !== null) break;
    }
    const nextOffset = bodyStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  const durationSeconds = byteRate !== null && byteRate > 0 && dataSize !== null && dataSize > 0
    ? roundSeconds(dataSize / byteRate)
    : null;
  const bitrateKbps = byteRate !== null && byteRate > 0 ? Math.round((byteRate * 8) / 1000) : null;

  return {
    valid: true,
    format: "wav",
    mimeType: AUDIO_MIME_TYPES[".wav"]!,
    durationSeconds,
    sampleRate,
    channels,
    bitrateKbps,
    probeSource: durationSeconds !== null ? "pure-node" : "none",
  };
}

function probeMp3OrAacLargeFileFd(fd: number, fileSize: number, format: "mp3" | "aac"): AudioProbeResult {
  const sampleSize = Math.min(HEADER_SAMPLE_BYTES, fileSize);
  const headBuf = Buffer.alloc(sampleSize);
  const headRead = readSync(fd, headBuf, 0, sampleSize, 0);
  const headSlice = headBuf.subarray(0, headRead);

  const id3Len = parseId3v2Length(headSlice);
  const minFrameBytes = format === "mp3" ? 4 : 7;
  if (id3Len === null || id3Len + minFrameBytes <= headSlice.length) {
    return probeAudioBuffer(headSlice, `.${format}`, fileSize);
  }
  if (id3Len + minFrameBytes > fileSize) {
    return emptyInvalidResult();
  }
  const postSampleSize = Math.min(64 * 1024, fileSize - id3Len);
  const postBuf = Buffer.alloc(postSampleSize);
  const postRead = readSync(fd, postBuf, 0, postSampleSize, id3Len);
  const postSlice = postBuf.subarray(0, postRead);
  if (postSlice.length < minFrameBytes) {
    return emptyInvalidResult();
  }

  if (format === "mp3") {
    const scanEnd = Math.min(postSlice.length, 16_384);
    let syncOffset = -1;
    for (let i = 0; i + 4 <= scanEnd; i += 1) {
      if (parseMpegFrameHeader(postSlice, i) !== null) {
        syncOffset = i;
        break;
      }
    }
    if (syncOffset < 0) {
      return emptyInvalidResult();
    }
    return probeMp3Buffer(postSlice.subarray(syncOffset), fileSize - id3Len - syncOffset);
  }

  if (parseAdtsFrameHeader(postSlice, 0) === null) {
    return emptyInvalidResult();
  }
  return probeAacBuffer(postSlice, fileSize - id3Len);
}

/** 从 FFmpeg stderr 文本提取 Duration: HH:MM:SS.xx 时长（纯 String.prototype.match，禁止 RegExp.exec）。 */
export function parseFfmpegDurationStderr(stderr: string): number | null {
  const matched = stderr.match(/Duration:\s*(\d{1,4}):(\d{2}):(\d{2}(?:\.\d+)?)/u);
  if (!matched) return null;
  const hours = Number(matched[1]);
  const minutes = Number(matched[2]);
  const seconds = Number(matched[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return roundSeconds(hours * 3600 + minutes * 60 + seconds);
}

const defaultAudioFfmpegProbeExecutor: AudioFfmpegProbeExecutor = (executablePath, args, options) =>
  new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stderr: "", exitCode: null });
      return;
    }
    const child = spawn(executablePath, args, {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      env: buildSafeChildEnv(process.env),
    });

    const chunks: Buffer[] = [];
    let collected = 0;
    let settled = false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_PROBE_TIMEOUT_MS;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        stderr: chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "",
        exitCode,
      });
    };

    let killing = false;
    const killChild = (): void => {
      if (killing || settled) return;
      killing = true;
      void terminateChildProcessTree(child).finally(() => finish(null));
    };

    const onAbort = (): void => {
      killChild();
    };

    const timer = setTimeout(killChild, timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (collected >= MAX_FFMPEG_STDERR_BYTES) return;
      const take = Math.min(buf.length, MAX_FFMPEG_STDERR_BYTES - collected);
      chunks.push(buf.subarray(0, take));
      collected += take;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });

/**
 * 探测磁盘音频文件：
 * 1. 先按扩展名与文件头做纯 Node 魔数验证与容器时长解析（大文件按需切片读取，不整读入内存）；
 * 2. 若魔数合法但纯 Node 未能解析出时长且允许 FFmpeg 兜底，则经 spawn(..., { shell: false }) 解析 FFmpeg stderr Duration。
 */
export async function probeAudioFile(
  filePath: string,
  options: ProbeAudioFileOptions = {},
): Promise<AudioProbeResult> {
  const format = audioFormatForExtension(filePath);
  if (format === null) return emptyInvalidResult();

  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat || !fileStat.isFile() || fileStat.size <= 0) {
    return emptyInvalidResult();
  }

  let result: AudioProbeResult;
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return emptyInvalidResult();
  }

  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0) {
      return emptyInvalidResult();
    }
    if (fileSize <= FULL_READ_THRESHOLD_BYTES) {
      const fullBuf = Buffer.alloc(fileSize);
      const bytesRead = readSync(fd, fullBuf, 0, fileSize, 0);
      result = probeAudioBuffer(fullBuf.subarray(0, bytesRead), `.${format}`, fileSize);
    } else if (format === "m4a") {
      result = probeM4aLargeFileFd(fd, fileSize);
    } else if (format === "wav") {
      result = probeWavLargeFileFd(fd, fileSize);
    } else if (format === "ogg") {
      const headSize = Math.min(16 * 1024, fileSize);
      const tailSize = Math.min(OGG_TAIL_SAMPLE_BYTES, fileSize);
      const headBuf = Buffer.alloc(headSize);
      const tailBuf = Buffer.alloc(tailSize);
      const headRead = readSync(fd, headBuf, 0, headSize, 0);
      const tailRead = readSync(fd, tailBuf, 0, tailSize, Math.max(0, fileSize - tailSize));
      result = probeOggBuffers(headBuf.subarray(0, headRead), tailBuf.subarray(0, tailRead));
    } else if (format === "mp3" || format === "aac") {
      result = probeMp3OrAacLargeFileFd(fd, fileSize, format);
    } else {
      const sampleSize = Math.min(HEADER_SAMPLE_BYTES, fileSize);
      const sampleBuf = Buffer.alloc(sampleSize);
      const bytesRead = readSync(fd, sampleBuf, 0, sampleSize, 0);
      result = probeAudioBuffer(sampleBuf.subarray(0, bytesRead), `.${format}`, fileSize);
    }
  } catch {
    return emptyInvalidResult();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close failures
    }
  }

  // 安全红线：仅当魔数验证通过且纯 Node 无法确定时长时，才尝试 FFmpeg stderr 兜底。
  if (result.valid && result.durationSeconds === null && options.allowFfmpegFallback !== false) {
    let exePath: string | null = null;
    if (options.ffmpegExecutor !== undefined) {
      exePath = options.ffmpegPath?.trim() || "ffmpeg";
    } else {
      const explicitFfmpeg = options.ffmpegPath?.trim();
      if (!explicitFfmpeg || validateFfmpegExecutablePathSyntax(explicitFfmpeg).ok) {
        const resolved = resolveFfmpegExecutable({ configuredPath: options.ffmpegPath });
        if (resolved.found && resolved.path !== null) {
          exePath = resolved.path;
        }
      }
    }
    if (exePath !== null && !/[\u0000-\u001f\u007f]/u.test(filePath)) {
      const resolvedAudioPath = path.resolve(filePath);
      const executor = options.ffmpegExecutor ?? defaultAudioFfmpegProbeExecutor;
      const run = await executor(exePath, ["-hide_banner", "-nostdin", "-i", resolvedAudioPath], {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? DEFAULT_FFMPEG_PROBE_TIMEOUT_MS,
      });
      const fallbackDur = parseFfmpegDurationStderr(run.stderr);
      if (fallbackDur !== null) {
        return {
          ...result,
          durationSeconds: fallbackDur,
          probeSource: "ffmpeg-fallback",
        };
      }
    }
  }

  return result;
}
