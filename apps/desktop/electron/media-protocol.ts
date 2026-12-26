// B0-B / U1-01 / U1-02 —— avw-media:// 受控只读媒体协议处理器（四重校验 + 原生 node:fs Range 206 流式服务）：
// ① 已打开项目 + 固定形状 avw-media://project/<relative-posix-path>（无凭据、无端口）+ 仅允许 GET/HEAD；
// ② 原始与解码后 pathname 词法拦截（%00/\0/%2f/%5c/\\/./../盘符冒号/空路径/非 .cranefilm 隐藏敏区）+ path.resolve 兜底；
// ③ realpath() 解析项目根与目标文件（不存在 404），核对常规文件且 relative 严禁逃逸（封死 symlink/junction 逃逸）；
// ④ 媒体扩展名白名单校验（非媒体文件如 .json/.env/.txt/.yaml/.html/.md 一律 403）。
// 默认直接经 node:fs createReadStream + Readable.toWeb 提供完整 200/206/416 与 Accept-Ranges/Content-Range/Content-Length，
// 并对全部响应无条件附加 Cache-Control: no-store 与 X-Content-Type-Options: nosniff。

import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

import { computeProjectMediaScopeToken, extractMediaQueryScopeToken } from "../src/shared/media-scope.js";

export const ALLOWED_MEDIA_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

export const ALLOWED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(ALLOWED_MEDIA_MIME_TYPES));

const FORWARDED_MEDIA_HEADERS = [
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
] as const;

export interface MediaProtocolDeps {
  getProjectRoot: () => string | null;
  getProjectAbortSignal?: () => AbortSignal | undefined;
  allowedOrigins?: readonly string[];
  fetchFile?: (fileUrl: string, init: { method: string; headers: Headers }) => Promise<Response>;
  onBlocked?: (reason: string, details?: unknown) => void;
}

const ALLOWED_OPAQUE_ORIGIN_FETCH_DESTS = new Set(["image", "audio", "video", "track"]);

function buildCorsHeaders(request: Request, allowedOrigins?: readonly string[]): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  if (origin === "null") {
    const fetchDest = request.headers.get("sec-fetch-dest");
    if (fetchDest !== null && ALLOWED_OPAQUE_ORIGIN_FETCH_DESTS.has(fetchDest.trim().toLowerCase())) {
      return {
        "Access-Control-Allow-Origin": "null",
        Vary: "Origin",
      };
    }
    return {};
  }
  if (allowedOrigins?.includes(origin) ?? false) {
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
    };
  }
  return {};
}

function plainResponse(status: number, body: string, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function resolveMediaMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ALLOWED_MEDIA_MIME_TYPES[ext] ?? "application/octet-stream";
}

type ParsedByteRange =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

function parseSingleByteRange(rangeHeader: string | null, fileSize: number): ParsedByteRange {
  if (rangeHeader === null) return { kind: "none" };
  const trimmed = rangeHeader.trim();
  if (trimmed.length === 0 || !/^bytes=/iu.test(trimmed)) {
    return { kind: "none" };
  }
  const spec = trimmed.slice(6).trim();
  // 多区间请求按 RFC 9110 回退 200 整文件返回，避免未实现 multipart/byteranges。
  if (spec.includes(",")) {
    return { kind: "none" };
  }
  const match = spec.match(/^(\d*)-(\d*)$/u);
  if (!match) {
    return { kind: "none" };
  }
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") {
    return { kind: "none" };
  }
  if (fileSize <= 0) {
    return { kind: "unsatisfiable" };
  }
  if (rawStart === "") {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, fileSize - suffixLength);
    return { kind: "range", start, end: fileSize - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { kind: "unsatisfiable" };
  }
  if (rawEnd === "") {
    return { kind: "range", start, end: fileSize - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "range", start, end: Math.min(parsedEnd, fileSize - 1) };
}

function linkAbortSignals(signals: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const activeSignals = signals.filter((item): item is AbortSignal => item !== undefined);
  if (activeSignals.some((item) => item.aborted)) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const cleanups: Array<() => void> = [];
  const onAbort = (): void => {
    cleanup();
    controller.abort();
  };
  const cleanup = (): void => {
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  };
  for (const item of activeSignals) {
    item.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => item.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, cleanup };
}

function createWebStreamForFileHandle(
  handle: FileHandle,
  range: { start: number; end: number } | null,
  signal: AbortSignal,
  onFinished: () => void,
): ReadableStream<Uint8Array> {
  const nodeStream =
    range === null
      ? handle.createReadStream({ autoClose: true })
      : handle.createReadStream({ start: range.start, end: range.end, autoClose: true });
  const onAbort = (): void => {
    nodeStream.destroy();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  nodeStream.once("close", () => {
    signal.removeEventListener("abort", onAbort);
    onFinished();
  });
  if (signal.aborted) {
    nodeStream.destroy();
  }
  try {
    return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  } catch (error: unknown) {
    signal.removeEventListener("abort", onAbort);
    nodeStream.destroy();
    onFinished();
    throw error;
  }
}

function isOutsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel);
}

function hasAllowedExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ALLOWED_MEDIA_EXTENSIONS.has(ext);
}

const ALLOWED_CACHE_BUSTER_QUERY_RE = /^\?v=[A-Za-z0-9._-]{1,64}$/u;

function isAllowedMediaQuery(search: string): boolean {
  if (search === "") return true;
  return ALLOWED_CACHE_BUSTER_QUERY_RE.test(search) && !search.includes("..");
}

function parseLexicalRelativeSegments(rawUrl: string): { segments: string[]; search: string } | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096) return null;
  if (rawUrl.includes("\0") || /%00/iu.test(rawUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "avw-media:" || parsed.hostname.toLowerCase() !== "project") {
    return null;
  }
  if (parsed.port !== "" || parsed.username !== "" || parsed.password !== "" || !isAllowedMediaQuery(parsed.search)) {
    return null;
  }

  // 直接从原始请求串切分 authority 后路径，避免 new URL() 在标准协议下静默折返 .. 或将 \ 转成 /。
  const prefixMatch = rawUrl.match(/^avw-media:\/\/project(\/[^?#]*)(?:[?#].*)?$/iu);
  if (prefixMatch === null) return null;
  const rawAfterAuthority = prefixMatch[1] ?? "";
  if (!rawAfterAuthority.startsWith("/") || rawAfterAuthority.length <= 1) return null;

  const rawRelative = rawAfterAuthority.slice(1);
  if (
    rawRelative.length === 0 ||
    rawRelative.startsWith("/") ||
    rawRelative.endsWith("/") ||
    rawRelative.includes("//") ||
    rawRelative.includes("\\") ||
    rawRelative.includes(":") ||
    /%2f|%5c|%00/iu.test(rawRelative)
  ) {
    return null;
  }

  // 同时校验 URL 规范化后的 pathname（防止 URL 解析器异常差异）。
  const parsedPath = parsed.pathname.slice(1);
  if (
    parsedPath.length === 0 ||
    parsedPath.includes("//") ||
    parsedPath.includes("\\") ||
    parsedPath.includes(":") ||
    /%2f|%5c|%00/iu.test(parsedPath)
  ) {
    return null;
  }

  const rawSegments = rawRelative.split("/");
  const decodedSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment.length === 0) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded.length === 0 ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("\0") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes(":")
    ) {
      return null;
    }
    // 隐藏文件/目录仅放行 .cranefilm 自身（拦截 .git / .ssh / .env* 等敏区）。
    if (decoded.startsWith(".") && decoded !== ".cranefilm") {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return { segments: decodedSegments, search: parsed.search };
}

function normalizeProjectKey(projectRoot: string | null): string | null {
  if (typeof projectRoot !== "string" || projectRoot.trim().length === 0) return null;
  const resolved = path.resolve(projectRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function createAvwMediaHandler(deps: MediaProtocolDeps): (request: Request) => Promise<Response> {
  const customFetchFile = deps.fetchFile;
  let activeProjectKey: string | null = null;
  let internalProjectAbort = new AbortController();

  const syncProjectAbortController = (projectRoot: string | null): AbortSignal => {
    const nextKey = normalizeProjectKey(projectRoot);
    if (nextKey !== activeProjectKey) {
      internalProjectAbort.abort();
      internalProjectAbort = new AbortController();
      activeProjectKey = nextKey;
    }
    return internalProjectAbort.signal;
  };

  return async (request: Request): Promise<Response> => {
    const block = (status: 403 | 404 | 405, reason: string, message: string): Response => {
      deps.onBlocked?.(reason, { method: request.method });
      return plainResponse(status, message);
    };

    // ① 方法校验：仅允许 GET / HEAD，其余返回 405。
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return block(405, "method-not-allowed", "Method Not Allowed");
    }

    // ① 必须存在已打开项目；项目变化时立刻中止前项目的在途流。
    const projectRoot = deps.getProjectRoot();
    const internalAbortSignal = syncProjectAbortController(projectRoot);
    const externalProjectAbortSignal = deps.getProjectAbortSignal?.();
    if (typeof projectRoot !== "string" || projectRoot.trim().length === 0) {
      return block(403, "no-open-project", "Forbidden: no open project");
    }

    // ① + ② URL 形状与词法安全校验。
    const parsedUrl = parseLexicalRelativeSegments(request.url);
    if (parsedUrl === null) {
      return block(403, "invalid-media-url", "Forbidden");
    }
    const { segments, search } = parsedUrl;

    const resolvedRoot = path.resolve(projectRoot);
    const resolvedTarget = path.resolve(resolvedRoot, ...segments);
    if (isOutsideRoot(resolvedRoot, resolvedTarget)) {
      return block(403, "lexical-path-escape", "Forbidden");
    }

    // ④ 扩展名预校验（非媒体后缀直接 403，避免暴露敏感文本/配置文件存在性）。
    const lastSegment = segments[segments.length - 1] ?? "";
    if (!hasAllowedExtension(lastSegment)) {
      return block(403, "disallowed-extension", "Forbidden");
    }

    // ③ 先解析项目物理根并校验 URL 携带的项目隔离令牌（U-137），杜绝跨项目串读或借 404 探针。
    let realRoot: string;
    try {
      realRoot = await realpath(resolvedRoot);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return plainResponse(404, "Not Found");
      }
      return block(403, "realpath-failed", "Forbidden");
    }

    const requestedScopeToken = extractMediaQueryScopeToken(search);
    if (requestedScopeToken !== null) {
      const acceptedScopeTokens = new Set<string>();
      const rawToken = computeProjectMediaScopeToken(projectRoot);
      const realToken = computeProjectMediaScopeToken(realRoot);
      if (rawToken) acceptedScopeTokens.add(rawToken);
      if (realToken) acceptedScopeTokens.add(realToken);
      if (!acceptedScopeTokens.has(requestedScopeToken)) {
        return block(403, "project-scope-mismatch", "Forbidden");
      }
    }

    // ③ 物理路径解析目标文件，彻底封死符号链接/快捷方式逃逸。
    let realTarget: string;
    try {
      realTarget = await realpath(resolvedTarget);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return plainResponse(404, "Not Found");
      }
      return block(403, "realpath-failed", "Forbidden");
    }

    if (isOutsideRoot(realRoot, realTarget)) {
      return block(403, "symlink-escape", "Forbidden");
    }
    const realRelSegments = path.relative(realRoot, realTarget).split(path.sep);
    if (
      realRelSegments.some(
        (segment) =>
          segment.length === 0 ||
          segment === "." ||
          segment === ".." ||
          (segment.startsWith(".") && segment !== ".cranefilm"),
      )
    ) {
      return block(403, "hidden-real-path", "Forbidden");
    }

    if (!hasAllowedExtension(realTarget)) {
      return block(403, "disallowed-real-extension", "Forbidden");
    }

    const { signal: combinedSignal, cleanup: cleanupAbortLink } = linkAbortSignals([
      request.signal,
      internalAbortSignal,
      externalProjectAbortSignal,
    ]);

    const abortedResponse = (): Response =>
      new Response(null, {
        status: 499,
        statusText: "Client Closed Request",
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });

    if (combinedSignal.aborted) {
      cleanupAbortLink();
      return abortedResponse();
    }

    // ③ + U-138：单句柄打开目标文件并用同一 FileHandle 执行 fstat 与流式读取，消除二次路径解析与并发改写长度漂移。
    let fh: FileHandle | null = null;
    let streamOwnsHandle = false;
    try {
      try {
        fh = await open(realTarget, "r");
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "EISDIR") {
          return block(403, "not-regular-file", "Forbidden");
        }
        return plainResponse(404, "Not Found");
      }

      const info = await fh.stat();
      if (!info.isFile()) {
        return block(403, "not-regular-file", "Forbidden");
      }
      const fileSize = info.size;

      if (combinedSignal.aborted) {
        return abortedResponse();
      }

      // 若测试注入自定义 fetchFile，先释放本地句柄再兼容透传，并无条件附带 no-store 与 nosniff。
      if (customFetchFile !== undefined) {
        await fh.close().catch(() => undefined);
        fh = null;
        const forwardedHeaders = new Headers();
        for (const headerName of FORWARDED_MEDIA_HEADERS) {
          const value = request.headers.get(headerName);
          if (value !== null) {
            forwardedHeaders.set(headerName, value);
          }
        }
        try {
          const upstream = await customFetchFile(pathToFileURL(realTarget).toString(), {
            method,
            headers: forwardedHeaders,
          });
          const responseHeaders = new Headers(upstream.headers);
          responseHeaders.set("X-Content-Type-Options", "nosniff");
          responseHeaders.set("Cache-Control", "no-store");
          for (const [k, v] of Object.entries(buildCorsHeaders(request, deps.allowedOrigins))) {
            responseHeaders.set(k, v);
          }
          if (path.extname(realTarget).toLowerCase() === ".bmp") {
            const existingMime = responseHeaders.get("content-type")?.toLowerCase() ?? "";
            if (!existingMime || existingMime === "application/octet-stream") {
              responseHeaders.set("content-type", "image/bmp");
            }
          }
          const isBodyless = method === "HEAD" || upstream.status === 204 || upstream.status === 304;
          if (isBodyless) {
            await upstream.body?.cancel().catch(() => undefined);
          }
          return new Response(isBodyless ? null : upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: responseHeaders,
          });
        } catch {
          return plainResponse(404, "Not Found");
        }
      }

      // 生产默认路径（U1-01 & U1-02 & U-138）：基于同一 FileHandle 流式读取，完整返回 200/206/416、
      // Accept-Ranges / Content-Range / Content-Length / Content-Type 及无条件 Cache-Control: no-store。
      const contentType = resolveMediaMimeType(realTarget);
      const parsedRange = parseSingleByteRange(request.headers.get("range"), fileSize);
      const corsHeaders = buildCorsHeaders(request, deps.allowedOrigins);

      if (parsedRange.kind === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          statusText: "Range Not Satisfiable",
          headers: {
            "Content-Range": `bytes */${fileSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": "0",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            ...corsHeaders,
          },
        });
      }

      if (parsedRange.kind === "range") {
        const { start, end } = parsedRange;
        const chunkLength = end - start + 1;
        const headers = new Headers({
          "Content-Type": contentType,
          "Content-Length": String(chunkLength),
          "Content-Range": `bytes ${start}-${end}/${fileSize}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders,
        });
        let body: ReadableStream<Uint8Array> | null = null;
        if (method !== "HEAD") {
          body = createWebStreamForFileHandle(fh, { start, end }, combinedSignal, cleanupAbortLink);
          streamOwnsHandle = true;
        }
        return new Response(body, {
          status: 206,
          statusText: "Partial Content",
          headers,
        });
      }

      const headers = new Headers({
        "Content-Type": contentType,
        "Content-Length": String(fileSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...corsHeaders,
      });
      let body: ReadableStream<Uint8Array> | null = null;
      if (method !== "HEAD" && fileSize > 0) {
        body = createWebStreamForFileHandle(fh, null, combinedSignal, cleanupAbortLink);
        streamOwnsHandle = true;
      }
      return new Response(body, {
        status: 200,
        statusText: "OK",
        headers,
      });
    } catch {
      return plainResponse(404, "Not Found");
    } finally {
      if (!streamOwnsHandle) {
        cleanupAbortLink();
        if (fh !== null) {
          await fh.close().catch(() => undefined);
        }
      }
    }
  };
}
