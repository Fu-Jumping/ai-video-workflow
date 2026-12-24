// V1 审核屏 —— 本地媒体文件的界面地址（经 avw-media:// 安全协议映射）。

import { getOpenSummary } from "./session-store.js";

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:(?:[\\/]|$)/u;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:/u;
const ENCODED_SEPARATOR_RE = /%2f|%5c|%00/iu;

function normalizePosixSlashes(input: string): string {
  return input.replace(/\\/g, "/");
}

function splitAndValidateRelative(rawRelative: string): string[] | null {
  const trimmed = rawRelative.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (!trimmed) return null;
  if (trimmed.includes("\0") || trimmed.includes("//") || ENCODED_SEPARATOR_RE.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split("/");
  for (const segment of parts) {
    if (!segment || segment === "." || segment === ".." || segment.includes(":")) {
      return null;
    }
    if (segment.startsWith(".") && segment !== ".cranefilm") {
      return null;
    }
  }
  return parts;
}

function resolveRelativeFromAbsolute(normalizedPath: string, projectRootInput?: string | null): string | null {
  const effectiveRoot = (projectRootInput ?? getOpenSummary()?.projectRoot ?? "").trim();
  if (!effectiveRoot || effectiveRoot.includes("\0")) return null;

  const normalizedRoot = normalizePosixSlashes(effectiveRoot).replace(/\/+$/u, "");
  if (!normalizedRoot) return null;

  const isTargetWindows = /^[A-Za-z]:\//u.test(normalizedPath) || /^[A-Za-z]:$/u.test(normalizedPath);
  const isRootWindows = /^[A-Za-z]:\//u.test(normalizedRoot) || /^[A-Za-z]:$/u.test(normalizedRoot);

  if (isTargetWindows !== isRootWindows) {
    return null;
  }

  let relativePart = "";
  if (isRootWindows) {
    const rootLower = normalizedRoot.toLowerCase();
    const targetLower = normalizedPath.toLowerCase();
    const prefix = `${rootLower}/`;
    if (!targetLower.startsWith(prefix)) return null;
    relativePart = normalizedPath.slice(prefix.length);
  } else {
    const prefix = normalizedRoot === "/" ? "/" : `${normalizedRoot}/`;
    if (!normalizedPath.startsWith(prefix)) return null;
    relativePart = normalizedPath.slice(prefix.length);
  }

  if (!relativePart) return null;
  const relSegments = relativePart.split("/");
  if (relSegments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return relativePart;
}

const SAFE_CACHE_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/u;

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hash ^= code & 0xff;
    hash = Math.imul(hash, 0x01000193);
    if (code > 0xff) {
      hash ^= (code >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizeRootForScope(rawRoot: string): string {
  const normalized = normalizePosixSlashes(rawRoot.trim()).replace(/\/+$/u, "");
  if (!normalized || normalized.includes("\0")) return "";
  return WINDOWS_DRIVE_PREFIX_RE.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** 根据项目根路径生成稳定的 9 字符隔离令牌（`p<8位FNV-1a十六进制>`），隔离 Blink MemoryCache 跨项目同名地址。 */
export function projectMediaScopeToken(projectRootInput?: string | null): string {
  const effectiveRoot = projectRootInput ?? getOpenSummary()?.projectRoot ?? "";
  const normalized = normalizeRootForScope(effectiveRoot);
  if (!normalized) return "";
  return `p${fnv1a32Hex(normalized)}`;
}

/**
 * 将项目内绝对路径或项目相对路径转为安全的 `avw-media://project/...` 协议地址。
 *
 * 越界路径、含 `..`/`\0`/隐藏敏区、或无法映射到当前项目根的绝对路径一律返回空字符串 `""`，绝不退回 `file://`。
 * 当存在项目根路径时自动注入项目级 `?v=p<hash8>`（与调用方 `cacheKey` 组合并严格限制 `<= 64` 字符），
 * 防止渲染进程 `MemoryCache` 在跨项目同相对路径切换时复用旧项目已解码图片。
 */
export function mediaFileUrl(
  pathInput: string,
  projectRoot?: string | null,
  options?: { cacheKey?: string | null },
): string {
  if (typeof pathInput !== "string") return "";
  const trimmed = pathInput.trim();
  if (!trimmed || trimmed.includes("\0") || ENCODED_SEPARATOR_RE.test(trimmed)) {
    return "";
  }

  // Reject Windows UNC shares (\\server\share) and non-drive URI schemes (file:, http:, javascript:, data:, etc.)
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return "";
  }
  if (!WINDOWS_DRIVE_PREFIX_RE.test(trimmed) && URI_SCHEME_RE.test(trimmed)) {
    return "";
  }

  const normalized = normalizePosixSlashes(trimmed);
  if (normalized.includes("//")) return "";

  const isAbsolute = normalized.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(normalized);
  const relativePart = isAbsolute
    ? resolveRelativeFromAbsolute(normalized, projectRoot)
    : normalized;

  if (!relativePart) return "";
  const segments = splitAndValidateRelative(relativePart);
  if (!segments) return "";

  const base = `avw-media://project/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
  const scopeToken = projectMediaScopeToken(projectRoot);
  const rawKey = options?.cacheKey?.trim();
  const safeCallerKey =
    rawKey && SAFE_CACHE_KEY_RE.test(rawKey) && !rawKey.includes("..") ? rawKey : "";

  let combinedKey = "";
  if (scopeToken && safeCallerKey) {
    combinedKey = `${scopeToken}_${safeCallerKey}`.slice(0, 64);
  } else if (scopeToken) {
    combinedKey = scopeToken;
  } else if (safeCallerKey) {
    combinedKey = safeCallerKey;
  }

  if (combinedKey && SAFE_CACHE_KEY_RE.test(combinedKey) && !combinedKey.includes("..")) {
    return `${base}?v=${combinedKey}`;
  }
  return base;
}
