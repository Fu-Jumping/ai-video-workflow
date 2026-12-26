import { randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { assertNoSymlinkInsideRoot, isSameOrInsidePath } from "../fs-utils.js";
import { isBlockedDownloadHost, parseIpv4Octets } from "./host-safety.js";
import type { LibTvFetchLike } from "./types.js";

export { isBlockedDownloadHost };

/**
 * 下载结果：把"没下载"和"下载失败"分开。
 *
 * - saved：真的落盘了；
 * - no-url：节点上没有媒体地址，属于"还没生成完/平台没给产物"，不算失败；
 * - failed：有地址但取不到或写不进本地，记 local-save-failed。
 */
export type LibTvDownloadResult =
  | { status: "saved"; path: string }
  | { status: "no-url" }
  | { status: "failed"; error: string };

export const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;

const HEAD_SNIFF_BYTES = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const WINDOWS_FORBIDDEN_NAME_CHARS = /[<>:"/\\|?*]/gu;
const WINDOWS_RESERVED_BASENAME_PATTERN = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])[ ]*(?:\.|$)/iu;

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".mp4",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".flv",
  ".mp3",
  ".wav",
  ".aac",
  ".flac",
  ".ogg",
  ".m4a",
  ".bin"
]);

const CONTENT_TYPE_TO_EXTENSION: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/x-flv": ".flv",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a"
};

type LibTvDownloadResponse = Awaited<ReturnType<LibTvFetchLike>> & {
  type?: string;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
};

interface StreamWriteState {
  totalBytes: number;
  headChunks: Buffer[];
  headBytes: number;
}

/**
 * 脱敏下载地址用于日志与状态落盘：剥离 query（含签名/token）、hash 及内嵌凭据，仅保留 origin + pathname。
 */
export function redactUrlForLog(rawOrParsed: string | URL): string {
  if (rawOrParsed instanceof URL) {
    return `${rawOrParsed.origin}${rawOrParsed.pathname}`;
  }
  const trimmed = typeof rawOrParsed === "string" ? rawOrParsed.trim() : "";
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return trimmed
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/iu, "$1")
      .replace(/[?#].*$/u, "");
  }
}

export function validateDownloadUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("下载地址不能为空");
  }
  const trimmed = rawUrl.trim();
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error("下载地址包含非法控制字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`下载地址格式非法: ${redactUrlForLog(trimmed)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`下载地址必须使用 https:// 协议: ${parsed.protocol}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("下载地址禁止内嵌账号密码");
  }
  if (isBlockedDownloadHost(parsed.hostname)) {
    throw new Error(`下载地址指向受保护的本机、内网或云元数据主机，已拒绝: ${parsed.hostname}`);
  }
  return parsed;
}

export function sanitizeMediaFileNameBase(rawName: string | undefined, fallback = "media"): string {
  const base = typeof rawName === "string" ? rawName.trim() : "";
  if (base.length === 0 || base === "." || base === "..") {
    return fallback;
  }
  const cleaned = base
    .replace(CONTROL_CHAR_PATTERN, "_")
    .replace(WINDOWS_FORBIDDEN_NAME_CHARS, "_")
    .replace(/\.{2,}/gu, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "")
    .slice(0, 120)
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    /^_+$/u.test(cleaned) ||
    WINDOWS_RESERVED_BASENAME_PATTERN.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

function extractExplicitMediaExtension(parsedUrl: URL): string {
  let decodedPath = parsedUrl.pathname;
  try {
    decodedPath = decodeURIComponent(parsedUrl.pathname);
  } catch {
    throw new Error("下载地址路径包含无效编码");
  }
  if (CONTROL_CHAR_PATTERN.test(decodedPath) || decodedPath.split("/").some((segment) => segment === "..")) {
    throw new Error("下载地址路径包含非法字符或上级目录跳转");
  }
  const ext = path.posix.extname(decodedPath).toLowerCase();
  if (ext === "") return "";
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的媒体文件扩展名: ${ext}`);
  }
  return ext;
}

export function sanitizeMediaExtension(parsedUrl: URL): string {
  return extractExplicitMediaExtension(parsedUrl) || ".bin";
}

export function isNonMediaContentType(rawContentType: string | null | undefined): boolean {
  const mime = (rawContentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/ecmascript" ||
    mime === "application/x-www-form-urlencoded"
  );
}

/**
 * 识别常见 CDN / OSS 伪装 200 返回的 HTML / XML / JSON 错误页，
 * 同时放行任意合法媒体字节流与测试用合成二进制 stub（如 `[1, 2, 3]`）。
 */
export function looksLikeNonMediaTextPayload(head: Buffer): boolean {
  if (head.byteLength === 0) return false;
  const slice =
    head.byteLength >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf
      ? head.subarray(3)
      : head;
  if (slice.includes(0)) return false;
  const trimmed = slice.toString("utf8").trimStart();
  if (trimmed.length === 0) return false;
  if (/^(?:<!doctype\b|<html\b|<head\b|<body\b|<\?xml\b|<error\b|<title\b|<h1\b)/iu.test(trimmed)) {
    return true;
  }
  if (trimmed.startsWith("{") && /^\{\s*"[^"]+"\s*:/u.test(trimmed)) {
    return true;
  }
  if (trimmed.startsWith("[") && /^\[\s*\{\s*"[^"]+"\s*:/u.test(trimmed)) {
    return true;
  }
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && slice.byteLength <= HEAD_SNIFF_BYTES) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        return true;
      }
    } catch {
      // ignore non-JSON binary payloads
    }
  }
  return false;
}

export function inferExtensionFromHeadAndType(head: Buffer, rawContentType?: string | null): string {
  if (
    head.byteLength >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return ".png";
  }
  if (head.byteLength >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return ".jpg";
  }
  if (head.byteLength >= 6) {
    const gifSig = head.subarray(0, 6).toString("ascii");
    if (gifSig === "GIF87a" || gifSig === "GIF89a") {
      return ".gif";
    }
  }
  if (head.byteLength >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF") {
    const riffType = head.subarray(8, 12).toString("ascii");
    if (riffType === "WEBP") return ".webp";
    if (riffType === "WAVE") return ".wav";
  }
  if (head.byteLength >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
    return ".bmp";
  }
  if (head.byteLength >= 12 && head.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = head.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand === "qt  ") return ".mov";
    if (brand === "avif" || brand === "avis") return ".avif";
    if (brand === "m4a ") return ".m4a";
    return ".mp4";
  }
  if (
    head.byteLength >= 4 &&
    head[0] === 0x1a &&
    head[1] === 0x45 &&
    head[2] === 0xdf &&
    head[3] === 0xa3
  ) {
    return head.toString("latin1").toLowerCase().includes("webm") ? ".webm" : ".mkv";
  }
  if (head.byteLength >= 4 && head.subarray(0, 4).toString("ascii") === "OggS") {
    return ".ogg";
  }
  if (head.byteLength >= 4 && head.subarray(0, 4).toString("ascii") === "fLaC") {
    return ".flac";
  }
  if (
    head.byteLength >= 3 &&
    (head.subarray(0, 3).toString("ascii") === "ID3" ||
      (head[0] === 0xff && (head[1] === 0xfb || head[1] === 0xf3 || head[1] === 0xf2)))
  ) {
    return ".mp3";
  }
  const mime = (rawContentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && CONTENT_TYPE_TO_EXTENSION[mime]) {
    return CONTENT_TYPE_TO_EXTENSION[mime]!;
  }
  return ".bin";
}

function isPathInsideDir(parentDir: string, childPath: string): boolean {
  const normalizedParent = process.platform === "win32" ? path.resolve(parentDir).toLowerCase() : path.resolve(parentDir);
  const normalizedChild = process.platform === "win32" ? path.resolve(childPath).toLowerCase() : path.resolve(childPath);
  const rel = path.relative(normalizedParent, normalizedChild);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 校验媒体下载输出目录位于项目根目录内且中间路径段不含符号链接。
 * 先对 projectRoot 解析 realpath，兼容桌面端 Strategy B Windows 目录联结（Junction）项目根，
 * 同时拒绝项目内部任何一层目录符号链接越界写入。
 */
export async function assertSafeProjectMediaOutputDir(
  projectRoot: string,
  outputDir: string,
  label = "下载输出目录"
): Promise<string> {
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await fs.stat(resolvedRoot).catch(async (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      const lstat = await fs.lstat(resolvedRoot).catch(() => null);
      if (lstat?.isSymbolicLink()) {
        throw new Error(`${label}所在项目根目录是无效符号链接，已拒绝写入：${resolvedRoot}`);
      }
      throw new Error(`${label}所在项目根目录不存在：${resolvedRoot}`);
    }
    throw error;
  });
  if (!rootStat.isDirectory()) {
    throw new Error(`${label}所在项目根目录不是目录：${resolvedRoot}`);
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const resolvedOut = path.resolve(outputDir);
  let targetUnderRealRoot: string;
  if (isSameOrInsidePath(realRoot, resolvedOut)) {
    targetUnderRealRoot = resolvedOut;
  } else if (isSameOrInsidePath(resolvedRoot, resolvedOut)) {
    const rel = path.relative(resolvedRoot, resolvedOut);
    targetUnderRealRoot = rel ? path.join(realRoot, rel) : realRoot;
  } else {
    throw new Error(`${label}超出项目根目录，已拒绝写入：${resolvedOut}`);
  }
  await assertNoSymlinkInsideRoot(realRoot, targetUnderRealRoot, label);
  return targetUnderRealRoot;
}

async function prepareSafeOutputDir(outputDir: string, projectRoot?: string): Promise<string> {
  const safeOutputDir = projectRoot
    ? await assertSafeProjectMediaOutputDir(projectRoot, outputDir)
    : path.resolve(outputDir);
  await fs.ensureDir(safeOutputDir);
  const outLstat = await fs.lstat(safeOutputDir);
  if (outLstat.isSymbolicLink() || !outLstat.isDirectory()) {
    throw new Error("输出路径不是普通目录或为符号链接，已拒绝写入");
  }
  return fs.realpath(safeOutputDir);
}

async function resolveSafeTargetInRealDir(realOut: string, fileName: string): Promise<string> {
  const target = path.resolve(realOut, fileName);
  if (!isPathInsideDir(realOut, target)) {
    throw new Error(`下载目标路径越界出输出目录: ${fileName}`);
  }
  const parentReal = await fs.realpath(path.dirname(target));
  const normRealOut = process.platform === "win32" ? realOut.toLowerCase() : realOut;
  const normParentReal = process.platform === "win32" ? parentReal.toLowerCase() : parentReal;
  if (normParentReal !== normRealOut) {
    throw new Error("输出目录解析后发生越界跳转，已拒绝写入");
  }
  try {
    const existing = await fs.lstat(target);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new Error("目标文件为符号链接或目录，已拒绝覆盖");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return path.join(realOut, fileName);
}

interface PinnedAddress {
  address: string;
  family: 4 | 6;
  isIpLiteral: boolean;
}

async function resolvePinnedPublicAddress(hostname: string): Promise<PinnedAddress> {
  if (parseIpv4Octets(hostname) !== null) {
    return { address: hostname, family: 4, isIpLiteral: true };
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return { address: hostname.slice(1, -1), family: 6, isIpLiteral: true };
  }
  if (hostname.includes(":")) {
    return { address: hostname, family: 6, isIpLiteral: true };
  }
  const records = await lookup(hostname, { all: true });
  if (records.length === 0) {
    throw new Error(`无法解析下载主机: ${hostname}`);
  }
  for (const record of records) {
    if (isBlockedDownloadHost(record.address)) {
      throw new Error(`下载域名解析到受保护的内网或保留地址，已拒绝: ${record.address}`);
    }
  }
  const first = records[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4, isIpLiteral: false };
}

function concatHead(state: StreamWriteState): Buffer {
  if (state.headChunks.length === 0) return Buffer.alloc(0);
  if (state.headChunks.length === 1) return state.headChunks[0]!;
  return Buffer.concat(state.headChunks, state.headBytes);
}

async function writeChunkToHandle(
  handle: FileHandle,
  chunk: Uint8Array,
  state: StreamWriteState,
  maxBytes: number
): Promise<void> {
  if (chunk.byteLength === 0) return;
  const nextTotal = state.totalBytes + chunk.byteLength;
  if (nextTotal > maxBytes) {
    throw new Error(`下载文件流超过大小上限（>${maxBytes} 字节），已中止`);
  }
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (state.headBytes < HEAD_SNIFF_BYTES) {
    const remaining = HEAD_SNIFF_BYTES - state.headBytes;
    const take = Math.min(remaining, buf.byteLength);
    state.headChunks.push(Buffer.from(buf.subarray(0, take)));
    state.headBytes += take;
  }
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = await handle.write(buf, offset, buf.byteLength - offset);
    offset += written.bytesWritten;
  }
  state.totalBytes = nextTotal;
  if (state.headBytes >= 32 && looksLikeNonMediaTextPayload(concatHead(state))) {
    throw new Error("下载内容为非媒体文本（HTML/XML/JSON 错误响应），已拒绝保存");
  }
}

interface StreamDownloadSuccess {
  status: "ok";
  totalBytes: number;
  head: Buffer;
  contentType?: string;
}

type StreamDownloadOutcome = StreamDownloadSuccess | { status: "failed"; error: string };

function downloadWithPinnedHttpsToHandle(
  parsedUrl: URL,
  pinned: PinnedAddress,
  handle: FileHandle,
  maxBytes: number,
  timeoutMs: number
): Promise<StreamDownloadOutcome> {
  const safeUrl = redactUrlForLog(parsedUrl);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeRes: { destroy(error?: Error): void; pause(): void; resume(): void } | undefined;
    let activeReq: ReturnType<typeof https.request> | undefined;
    const state: StreamWriteState = { totalBytes: 0, headChunks: [], headBytes: 0 };
    let writeChain: Promise<void> = Promise.resolve();
    let contentType: string | undefined;

    const finish = (result: StreamDownloadOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      const timeoutErr = new Error(`下载超时（${timeoutMs}ms）: ${safeUrl}`);
      activeRes?.destroy(timeoutErr);
      activeReq?.destroy(timeoutErr);
      finish({ status: "failed", error: timeoutErr.message });
    }, timeoutMs);

    const request = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname.replace(/^\[|\]$/gu, ""),
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        headers: { Host: parsedUrl.host },
        ...(pinned.isIpLiteral ? {} : { servername: parsedUrl.hostname }),
        lookup: (_hostname, options, callback) => {
          if (typeof options === "object" && options !== null && options.all) {
            const addresses: LookupAddress[] = [{ address: pinned.address, family: pinned.family }];
            callback(null, addresses);
            return;
          }
          callback(null, pinned.address, pinned.family);
        }
      },
      (res) => {
        activeRes = res;
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          finish({ status: "failed", error: `下载拒绝自动重定向（HTTP ${statusCode}）` });
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          const detail = [res.statusCode, res.statusMessage].filter((item) => item !== undefined && item !== "").join(" ");
          finish({ status: "failed", error: `下载失败 ${safeUrl}${detail ? ` ${detail}` : ""}` });
          return;
        }
        const rawCt = res.headers["content-type"];
        contentType = Array.isArray(rawCt) ? rawCt[0] : rawCt;
        if (isNonMediaContentType(contentType)) {
          res.destroy();
          finish({ status: "failed", error: `下载返回了非媒体 Content-Type（${contentType}），已拒绝保存` });
          return;
        }
        const rawLen = res.headers["content-length"];
        const lenStr = Array.isArray(rawLen) ? rawLen[0] : rawLen;
        if (typeof lenStr === "string" && /^\d+$/u.test(lenStr.trim())) {
          const declared = Number(lenStr.trim());
          if (Number.isFinite(declared) && declared > maxBytes) {
            res.destroy();
            finish({ status: "failed", error: `下载文件大小超过限制（${declared} > ${maxBytes} 字节）` });
            return;
          }
          if (declared === 0) {
            res.destroy();
            finish({ status: "failed", error: "下载内容为空（0 字节）" });
            return;
          }
        }
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          res.pause();
          writeChain = writeChain
            .then(async () => {
              if (settled) return;
              await writeChunkToHandle(handle, buf, state, maxBytes);
              if (!settled) {
                res.resume();
              }
            })
            .catch((error: unknown) => {
              res.destroy();
              finish({ status: "failed", error: error instanceof Error ? error.message : String(error) });
            });
        });
        res.on("end", () => {
          void writeChain
            .then(() => {
              if (settled) return;
              finish({ status: "ok", totalBytes: state.totalBytes, head: concatHead(state), contentType });
            })
            .catch((error: unknown) => {
              finish({ status: "failed", error: error instanceof Error ? error.message : String(error) });
            });
        });
        res.on("error", (error) => {
          finish({ status: "failed", error: error instanceof Error ? error.message : String(error) });
        });
      }
    );
    activeReq = request;
    request.on("error", (error) => {
      finish({ status: "failed", error: error instanceof Error ? error.message : String(error) });
    });
    request.end();
  });
}

async function streamFetchResponseToHandle(
  response: LibTvDownloadResponse,
  handle: FileHandle,
  maxBytes: number
): Promise<StreamDownloadSuccess> {
  const contentType = response.headers?.get?.("content-type") ?? undefined;
  if (isNonMediaContentType(contentType)) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`下载返回了非媒体 Content-Type（${contentType}），已拒绝保存`);
  }
  const rawLen = response.headers?.get?.("content-length");
  if (typeof rawLen === "string" && /^\d+$/u.test(rawLen.trim())) {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`下载文件大小超过限制（${declared} > ${maxBytes} 字节）`);
    }
    if (declared === 0) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error("下载内容为空（0 字节）");
    }
  }
  const state: StreamWriteState = { totalBytes: 0, headChunks: [], headBytes: 0 };
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeChunkToHandle(handle, value, state, maxBytes);
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock();
    }
    return { status: "ok", totalBytes: state.totalBytes, head: concatHead(state), contentType };
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error(`下载文件大小超过限制（${buffer.byteLength} > ${maxBytes} 字节）`);
  }
  await writeChunkToHandle(handle, buffer, state, maxBytes);
  return { status: "ok", totalBytes: state.totalBytes, head: concatHead(state), contentType };
}

export function nodeOutputUrls(node: { data?: { url?: unknown } }): string[] {
  const raw = node.data?.url;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function firstNodeOutputUrl(node: { data?: { url?: unknown } }): string | undefined {
  return nodeOutputUrls(node)[0];
}

export interface SaveNodeOutputOptions {
  outputDir: string;
  fileNameBase: string;
  /** 可选项目根目录：提供时强制校验 outputDir 位于项目根内且中间路径段不含符号链接（兼容 Windows Junction 项目根）。 */
  projectRoot?: string;
  /** 默认用 DNS 钉扎的 node:https 请求；测试注入假 fetch，避免真实网络访问。 */
  fetchImpl?: LibTvFetchLike;
  /** 最大允许下载字节数（默认 512MB）。 */
  maxBytes?: number;
  /** 下载超时时间（毫秒，默认 5 分钟）。 */
  timeoutMs?: number;
}

/**
 * 把节点产物下载到本地。永远不抛错——调用方按返回的 status 分支处理，
 * 因此下载失败绝不会冒泡成"生成失败"。
 */
export async function saveNodeOutput(
  node: { data?: { url?: unknown } },
  options: SaveNodeOutputOptions
): Promise<LibTvDownloadResult> {
  const urls = nodeOutputUrls(node);
  if (urls.length === 0) return { status: "no-url" };
  const url = urls[0]!;
  let handle: FileHandle | null = null;
  let tempPath: string | null = null;
  try {
    const parsedUrl = validateDownloadUrl(url);
    const safeUrl = redactUrlForLog(parsedUrl);
    const explicitExt = extractExplicitMediaExtension(parsedUrl);
    if (
      typeof options.fileNameBase !== "string" ||
      options.fileNameBase.trim().length === 0 ||
      options.fileNameBase.includes("/") ||
      options.fileNameBase.includes("\\") ||
      options.fileNameBase.includes("..") ||
      CONTROL_CHAR_PATTERN.test(options.fileNameBase)
    ) {
      return { status: "failed", error: "下载文件名基础部分包含非法字符或路径分隔符" };
    }
    const safeBase = sanitizeMediaFileNameBase(options.fileNameBase);
    const realOut = await prepareSafeOutputDir(options.outputDir, options.projectRoot);
    if (explicitExt) {
      // URL 已带扩展名时先检查目标是否被符号链接或目录占位，避免无效下载。
      await resolveSafeTargetInRealDir(realOut, `${safeBase}${explicitExt}`);
    }

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return { status: "failed", error: `无效的下载超时时间 timeoutMs: ${String(options.timeoutMs)}` };
    }

    tempPath = path.join(
      realOut,
      `.${safeBase}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    );
    handle = await open(tempPath, "wx", 0o666);

    let streamed: StreamDownloadSuccess;
    if (!options.fetchImpl) {
      const pinned = await resolvePinnedPublicAddress(parsedUrl.hostname);
      const downloaded = await downloadWithPinnedHttpsToHandle(parsedUrl, pinned, handle, maxBytes, timeoutMs);
      if (downloaded.status === "failed") {
        await handle.close().catch(() => undefined);
        handle = null;
        await rm(tempPath, { force: true }).catch(() => undefined);
        return downloaded;
      }
      streamed = downloaded;
    } else {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`下载超时（${timeoutMs}ms）: ${safeUrl}`);
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      });
      try {
        const fetcher = options.fetchImpl as (
          targetUrl: string,
          init?: RequestInit
        ) => Promise<LibTvDownloadResponse>;
        const fetchCall = Promise.resolve().then(() =>
          fetcher(parsedUrl.toString(), { redirect: "manual", signal: controller.signal })
        );
        fetchCall.catch(() => undefined);
        const response = await Promise.race([fetchCall, timeoutPromise]);
        if ((response.status !== undefined && response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
          await response.body?.cancel?.().catch(() => undefined);
          throw new Error(`下载拒绝自动重定向（HTTP ${response.status ?? "3xx"}）`);
        }
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          const detail = [response.status, response.statusText].filter((item) => item !== undefined && item !== "").join(" ");
          throw new Error(`下载失败 ${safeUrl}${detail ? ` ${detail}` : ""}`);
        }
        const readCall = Promise.resolve().then(() => streamFetchResponseToHandle(response, handle!, maxBytes));
        readCall.catch(() => undefined);
        streamed = await Promise.race([readCall, timeoutPromise]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      }
    }

    if (streamed.totalBytes === 0) {
      throw new Error("下载内容为空（0 字节）");
    }
    if (looksLikeNonMediaTextPayload(streamed.head)) {
      throw new Error("下载内容为非媒体文本（HTML/XML/JSON 错误响应），已拒绝保存");
    }

    await handle.sync();
    await handle.close();
    handle = null;

    const finalExt = explicitExt || inferExtensionFromHeadAndType(streamed.head, streamed.contentType);
    const target = await resolveSafeTargetInRealDir(realOut, `${safeBase}${finalExt}`);

    const retryDelaysMs = [15, 30, 60, 120, 200] as const;
    let attempt = 0;
    while (true) {
      try {
        await rename(tempPath, target);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!isTransient || attempt >= retryDelaysMs.length) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
        attempt += 1;
      }
    }
    tempPath = null;
    return { status: "saved", path: target };
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
      handle = null;
    }
    if (tempPath !== null) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      tempPath = null;
    }
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从远端 URL 直接保存一份（补下载用）。语义与 saveNodeOutput 一致，只是没有节点包装。 */
export async function saveUrlOutput(
  url: string,
  options: SaveNodeOutputOptions
): Promise<LibTvDownloadResult> {
  return saveNodeOutput({ data: { url: [url] } }, options);
}
