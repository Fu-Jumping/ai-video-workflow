import { randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import type { LibTvFetchLike } from "./types.js";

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

type LibTvDownloadResponse = Awaited<ReturnType<LibTvFetchLike>> & {
  type?: string;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
};

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT + 100.100.100.200 metadata
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Half(part: string): { groups: number[]; hadIpv4: boolean } | null {
  if (part === "") return { groups: [], hadIpv4: false };
  const pieces = part.split(":");
  const groups: number[] = [];
  let hadIpv4 = false;
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index]!;
    if (piece.includes(".")) {
      if (index !== pieces.length - 1) return null;
      const octets = parseIpv4Octets(piece);
      if (octets === null) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      hadIpv4 = true;
    } else {
      if (!/^[0-9a-f]{1,4}$/iu.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
  }
  return { groups, hadIpv4 };
}

function parseIpv6Groups(rawInner: string): number[] | null {
  if (rawInner.includes("%")) return null;
  const halves = rawInner.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const full = parseIpv6Half(halves[0]!);
    if (full === null || full.groups.length !== 8) return null;
    return full.groups;
  }
  const left = parseIpv6Half(halves[0]!);
  const right = parseIpv6Half(halves[1]!);
  if (left === null || right === null || left.hadIpv4) return null;
  const missing = 8 - (left.groups.length + right.groups.length);
  if (missing < 1) return null;
  return [...left.groups, ...Array<number>(missing).fill(0), ...right.groups];
}

function isBlockedIpv6(inner: string): boolean {
  const groups = parseIpv6Groups(inner);
  if (groups === null) return true;
  if (groups.every((group) => group === 0)) return true; // :: / ::0
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1
  const isIpv4Mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isIpv4Compatible = groups.slice(0, 6).every((group) => group === 0) && (groups[6] !== 0 || groups[7]! > 1);
  if (isIpv4Mapped || isIpv4Compatible) {
    const octets: [number, number, number, number] = [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff
    ];
    return isBlockedIpv4Octets(octets);
  }
  const isNat64WellKnown = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (isNat64WellKnown) return true; // 64:ff9b::/96 NAT64
  const isNat64LocalUse = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001;
  if (isNat64LocalUse) return true; // 64:ff9b:1::/48 NAT64 local-use
  const isIpv4Translated = groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0;
  if (isIpv4Translated) return true; // ::ffff:0:0:0/96 IPv4-translated
  const isTeredo = groups[0] === 0x2001 && groups[1] === 0x0000;
  if (isTeredo) return true; // 2001:0000::/32 Teredo
  if (groups[0] === 0x2002) return true; // 2002::/16 6to4
  if ((groups[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (incl. fd00:ec2::254)
  if ((groups[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedDownloadHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/u, "");
  if (host.length === 0) return true;
  if (host.startsWith("[") && host.endsWith("]")) {
    return isBlockedIpv6(host.slice(1, -1));
  }
  if (host.includes(":")) {
    return isBlockedIpv6(host);
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata"
  ) {
    return true;
  }
  const octets = parseIpv4Octets(host);
  if (octets !== null) {
    return isBlockedIpv4Octets(octets);
  }
  return false;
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
    throw new Error(`下载地址格式非法: ${trimmed}`);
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

export function sanitizeMediaExtension(parsedUrl: URL): string {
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
  if (ext === "") return ".bin";
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的媒体文件扩展名: ${ext}`);
  }
  return ext;
}

function isPathInsideDir(parentDir: string, childPath: string): boolean {
  const normalizedParent = process.platform === "win32" ? path.resolve(parentDir).toLowerCase() : path.resolve(parentDir);
  const normalizedChild = process.platform === "win32" ? path.resolve(childPath).toLowerCase() : path.resolve(childPath);
  const rel = path.relative(normalizedParent, normalizedChild);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolveSafeTargetPath(outputDir: string, fileName: string): Promise<string> {
  const resolvedOut = path.resolve(outputDir);
  await fs.ensureDir(resolvedOut);
  const outLstat = await fs.lstat(resolvedOut);
  if (!outLstat.isDirectory()) {
    throw new Error("输出路径不是目录");
  }
  const realOut = await fs.realpath(resolvedOut);
  const target = path.resolve(resolvedOut, fileName);
  if (!isPathInsideDir(resolvedOut, target)) {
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

function downloadWithPinnedHttps(
  parsedUrl: URL,
  pinned: PinnedAddress,
  maxBytes: number,
  timeoutMs: number
): Promise<{ status: "ok"; buffer: Buffer } | { status: "failed"; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeRes: { destroy(error?: Error): void } | undefined;
    let activeReq: ReturnType<typeof https.request> | undefined;

    const finish = (result: { status: "ok"; buffer: Buffer } | { status: "failed"; error: string }): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      const timeoutErr = new Error(`下载超时（${timeoutMs}ms）: ${parsedUrl.toString()}`);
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
          finish({ status: "failed", error: `下载失败 ${parsedUrl.toString()}${detail ? ` ${detail}` : ""}` });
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
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            res.destroy();
            finish({ status: "failed", error: `下载文件流超过大小上限（>${maxBytes} 字节），已中止` });
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish({ status: "ok", buffer: Buffer.concat(chunks, total) });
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

async function readResponseBytesBounded(response: LibTvDownloadResponse, maxBytes: number): Promise<Buffer> {
  const rawLen = response.headers?.get?.("content-length");
  if (typeof rawLen === "string" && /^\d+$/u.test(rawLen.trim())) {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`下载文件大小超过限制（${declared} > ${maxBytes} 字节）`);
    }
  }
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`下载文件流超过大小上限（>${maxBytes} 字节），已中止`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error(`下载文件大小超过限制（${buffer.byteLength} > ${maxBytes} 字节）`);
  }
  return buffer;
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
  try {
    const parsedUrl = validateDownloadUrl(url);
    const ext = sanitizeMediaExtension(parsedUrl);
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
    const fileName = `${safeBase}${ext}`;
    const target = await resolveSafeTargetPath(options.outputDir, fileName);

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return { status: "failed", error: `无效的下载超时时间 timeoutMs: ${String(options.timeoutMs)}` };
    }

    let buffer: Buffer;
    if (!options.fetchImpl) {
      const pinned = await resolvePinnedPublicAddress(parsedUrl.hostname);
      const downloaded = await downloadWithPinnedHttps(parsedUrl, pinned, maxBytes, timeoutMs);
      if (downloaded.status === "failed") {
        return downloaded;
      }
      buffer = downloaded.buffer;
    } else {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`下载超时（${timeoutMs}ms）: ${parsedUrl.toString()}`);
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
          return { status: "failed", error: `下载拒绝自动重定向（HTTP ${response.status ?? "3xx"}）` };
        }
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          const detail = [response.status, response.statusText].filter((item) => item !== undefined && item !== "").join(" ");
          return { status: "failed", error: `下载失败 ${url}${detail ? ` ${detail}` : ""}` };
        }
        const readCall = Promise.resolve().then(() => readResponseBytesBounded(response, maxBytes));
        readCall.catch(() => undefined);
        buffer = await Promise.race([readCall, timeoutPromise]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      }
    }
    const temp = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    );
    let handle: FileHandle | null = null;
    try {
      handle = await open(temp, "wx", 0o666);
      let offset = 0;
      while (offset < buffer.length) {
        const written = await handle.write(buffer, offset, buffer.length - offset);
        offset += written.bytesWritten;
      }
      await handle.sync();
      await handle.close();
      handle = null;
      const retryDelaysMs = [15, 30, 60, 120, 200] as const;
      let attempt = 0;
      while (true) {
        try {
          await rename(temp, target);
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
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => undefined);
      }
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return { status: "saved", path: target };
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从远端 URL 直接保存一份（补下载用）。语义与 saveNodeOutput 一致，只是没有节点包装。 */
export async function saveUrlOutput(
  url: string,
  options: { outputDir: string; fileNameBase: string; fetchImpl?: LibTvFetchLike; maxBytes?: number; timeoutMs?: number }
): Promise<LibTvDownloadResult> {
  return saveNodeOutput({ data: { url: [url] } }, options);
}
